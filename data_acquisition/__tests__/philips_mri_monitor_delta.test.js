"use strict";
// Codex MRI-1-2 P2.10: read/sh/get_monitor_delta.sh and its callers. The real script runs (bash) on synthetic
// files in a temp folder; Redis and the logger are stubbed.
const test = require("node:test");
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const root = path.join(__dirname, "..", "..");
function stub(rel, exports) {
  const id = require.resolve(path.join(root, rel));
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
const logs = [];
let redis_get = async () => null;
stub("redis/philips_monitoring.js", { getRedisLine: async (...a) => redis_get(...a), updateRedisLine: async () => {} });
stub("utils/logger/log.js", [async (type, run_log, fn, tag, note) => logs.push({ type, note: JSON.parse(JSON.stringify(note)) })]);
stub("read/exec-file_last_mod.js", async () => "2026-12-28T00:00:00Z");

const SCRIPT = path.join(root, "read/sh/get_monitor_delta.sh");
const exec_monitor_delta = require("../../read/exec-monitor_delta");
const Monitor = require("../Philips_MRI_Monitor");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmr-mon-"));
const T = "\t";
const L = (hms, v) => `2026-12-09${T}${hms}${T}0${T}${v}`;
const write = (name, lines) => { const p = path.join(dir, name); fs.writeFileSync(p, lines.join("\n") + "\n"); return p; };
const delta = (anchor, file) => exec_monitor_delta("job", SCRIPT, [anchor, file]);

test("a NUL inside the anchor's line in the file: the cleaned anchor still matches", async () => {
  const f = write("nul.dat", [L("21:20:00", 1), `2026-12-09${T}21:2\u00001:00${T}0${T}2`, L("21:22:00", 3)]);
  assert.deepStrictEqual(await delta(`2026-12-09${T}21:21:00`, f), { found: true, data: L("21:22:00", 3) + "\n" });
});

test("a timestamp that also appears earlier: only the lines after its LAST occurrence", async () => {
  const f = write("rep.dat", [L("21:20:00", 1), L("21:21:00", 2), L("21:20:00", 3), L("21:22:00", 4)]);
  assert.deepStrictEqual(await delta(`2026-12-09${T}21:20:00`, f), { found: true, data: L("21:22:00", 4) + "\n" });
});

test("the anchor is the last line: found, nothing new", async () => {
  const f = write("end.dat", [L("21:20:00", 1), L("21:21:00", 2)]);
  assert.deepStrictEqual(await delta(`2026-12-09${T}21:21:00`, f), { found: true, data: "" });
});

test("the anchor is not in the file: not found (was: the same as nothing new); no historical second search", async () => {
  const f = write("rot.dat", [L("21:20:00", 1), `2023-04-29${T}02:10:48${T}0${T}9`, L("21:21:00", 2)]);
  assert.deepStrictEqual(await delta(`2026-12-01${T}00:00:00`, f), { found: false });
});

test("an unreadable file throws: never taken for 'nothing new'", async () => {
  await assert.rejects(delta(`2026-12-01${T}00:00:00`, path.join(dir, "missing.dat")));
});

test("Monitor: a missing anchor reads the whole file (NULs removed) with a W note; a read failure is undefined", async () => {
  const m = new Monitor("job", { id: "SME00000" }, "run");
  m.exec_monitor_delta_path = SCRIPT;
  const f = write("whole.dat", [L("21:20:00", 1), `2026-12-09${T}21:2\u00001:00${T}0${T}2`]);
  logs.length = 0;
  const log = console.log; console.log = () => {};
  try {
    const got = await m.get_monitor_delta(f, `2026-12-01${T}00:00:00`);
    assert.strictEqual(got, [L("21:20:00", 1), L("21:21:00", 2)].join("\n") + "\n");
    assert.ok(logs.some((l) => l.type === require("../../utils/logger/enums").type.W && /not found in the file/.test(l.note.message)));
    assert.strictEqual(await m.get_monitor_delta(path.join(dir, "missing.dat"), `2026-12-01${T}00:00:00`), undefined);
    assert.strictEqual(await m.get_monitor_delta(f, `2026-12-09${T}21:21:00`), null, "found at the end: nothing new");
  } finally { console.log = log; }
});

// Codex MRI round 3 P2.5: the cached LINE is matched, not only its timestamp
const delta3 = (anchor, file, full) => exec_monitor_delta("job", SCRIPT, [anchor, file, full]);

test("a reading appended with the cached timestamp but another value is kept (whole-line match)", async () => {
  const f = write("same_t.dat", [L("21:20:00", 0), L("21:21:00", 1), L("21:21:00", 2), L("21:21:01", 3)]);
  assert.deepStrictEqual(await delta3(`2026-12-09${T}21:21:00`, f, L("21:21:00", 1)),
    { found: true, data: [L("21:21:00", 2), L("21:21:01", 3)].join("\n") + "\n" });
  // the old timestamp-only lookup lost the reading of 2
  assert.deepStrictEqual(await delta(`2026-12-09${T}21:21:00`, f), { found: true, data: L("21:21:01", 3) + "\n" });
});

test("whole-line match ignores a trailing CR and NULs in the file", async () => {
  const p = path.join(dir, "crlf.dat");
  fs.writeFileSync(p, [L("21:20:00", 1), `2026-12-09${T}21:2\u00001:00${T}0${T}1`, L("21:21:00", 2), L("21:22:00", 3)].join("\r\n") + "\r\n");
  const got = await delta3(`2026-12-09${T}21:21:00`, p, L("21:21:00", 1));
  assert.strictEqual(got.found, true);
  assert.deepStrictEqual(got.data.split("\r\n").filter(Boolean), [L("21:21:00", 2), L("21:22:00", 3)]);
});

test("a cached line not in the file (an older version's value) falls back to the timestamp; neither: not found", async () => {
  const f = write("old.dat", [L("21:20:00", 1), L("21:21:00", 2), L("21:22:00", 3)]);
  assert.deepStrictEqual(await delta3(`2026-12-09${T}21:21:00`, f, `${L("21:21:00", 2)} trailing`), { found: true, data: L("21:22:00", 3) + "\n" });
  assert.deepStrictEqual(await delta3(`2026-12-01${T}00:00:00`, f, L("23:00:00", 9)), { found: false });
});

test("a backslash in the cached line is compared as it is (values go through the environment, not awk -v)", async () => {
  const odd = `2026-12-09${T}21:21:00${T}0${T}a\\tb`;
  const f = write("bs.dat", [L("21:20:00", 1), odd, `2026-12-09${T}21:21:00${T}0${T}a${T}b`, L("21:22:00", 3)]);
  assert.deepStrictEqual(await delta3(`2026-12-09${T}21:21:00`, f, odd),
    { found: true, data: [`2026-12-09${T}21:21:00${T}0${T}a${T}b`, L("21:22:00", 3)].join("\n") + "\n" });
});

test("Monitor: get_redis_line(file, true) -> { anchor, line }; the delta passes the line; a failed cache read is undefined", async () => {
  const m = new Monitor("job", { id: "SME00000" }, "run");
  m.exec_monitor_delta_path = SCRIPT;
  const f = write("m3.dat", [L("21:21:00", 1), L("21:21:00", 2)]);
  try {
    redis_get = async () => L("21:21:00", 1) + "\r";
    const c = await m.get_redis_line({ file_name: "m3.dat" }, true);
    assert.deepStrictEqual(c, { anchor: `2026-12-09${T}21:21:00`, line: L("21:21:00", 1) });
    assert.strictEqual(await m.get_monitor_delta(f, c.anchor, c.line), L("21:21:00", 2) + "\n");
    redis_get = async () => undefined;
    assert.strictEqual(await m.get_redis_line({ file_name: "m3.dat" }, true), undefined);
  } finally { redis_get = async () => null; }
});
