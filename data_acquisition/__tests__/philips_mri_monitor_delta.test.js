"use strict";
// Monitor reads by byte position (data_acquisition/monitor_read.js; Codex MRI round 4 P1.1, P2.7; earlier: MRI-1-2
// P2.10, round 3 P2.5). Real files in a temp folder; Redis and the logger are stubbed.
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
let redis_get = async () => ({ line: null, mark: null });
stub("redis/philips_monitoring.js", { getRedisLine: async (...a) => redis_get(...a), updateRedisLine: async () => true });
stub("utils/logger/log.js", [async (type, run_log, fn, tag, note, err) => logs.push({ type, note: JSON.parse(JSON.stringify(note)), err })]);
stub("read/exec-file_last_mod.js", async () => "2026-12-28T00:00:00Z");

const { read_monitor, line_hash, WINDOW } = require("../monitor_read");
const Monitor = require("../Philips_MRI_Monitor");
const { type: { W, E } } = require("../../utils/logger/enums");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmr-mon-"));
const T = "\t";
const L = (hms, v) => `2026-12-09${T}${hms}${T}0${T}${v}`;
const A = (hms) => `2026-12-09${T}${hms}`;
const file = (name, text) => { const p = path.join(dir, name); fs.writeFileSync(p, text); return p; };
const lines = (arr) => arr.join("\n") + "\n";
const body = (r) => r.text.split("\n").filter(Boolean);

// a read, then the cache it leaves (what type_1 stores after the rows are in)
const cache_of = (r) => ({ anchor: r.line.match(/\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}/)[0], line: r.line, mark: { pos: r.pos } });

test("whole read: NULs removed; the line to cache is the last line with a device time, pos just after it", async () => {
  const p = file("whole.dat", lines([L("21:20:00", 1), `2026-12-09${T}21:2\u00001:00${T}0${T}2`, "", "no time"]));
  const r = await read_monitor(p, null);
  assert.strictEqual(r.mode, "whole");
  assert.deepStrictEqual(body(r), [L("21:20:00", 1), L("21:21:00", 2), "no time"]);
  assert.strictEqual(r.line, L("21:21:00", 2));
  const raw = fs.readFileSync(p);
  assert.strictEqual(raw.subarray(0, r.pos).toString().endsWith(`0${T}2\n`), true);
});

test("P2.7: the cached reading appended again with the same time does not hide the readings between", async () => {
  const p = file("rep.dat", lines([L("21:20:00", 0), L("21:21:00", 1)]));
  const first = await read_monitor(p, null);
  fs.appendFileSync(p, lines([L("21:21:00", 2), L("21:21:00", 1), L("21:21:01", 3)]));
  const r = await read_monitor(p, cache_of(first));
  assert.strictEqual(r.mode, "mark");
  assert.deepStrictEqual(body(r), [L("21:21:00", 2), L("21:21:00", 1), L("21:21:01", 3)]);
});

test("a mark at the end: nothing new; CRLF and NULs in the cached line still verify", async () => {
  const p = file("crlf.dat", [L("21:20:00", 1), `2026-12-09${T}21:2\u00001:00${T}0${T}1`].join("\r\n") + "\r\n");
  const first = await read_monitor(p, null);
  assert.strictEqual(first.line, L("21:21:00", 1));
  assert.strictEqual((await read_monitor(p, cache_of(first))).text, "");
  fs.appendFileSync(p, L("21:22:00", 2) + "\r\n");
  const r = await read_monitor(p, cache_of(first));
  assert.strictEqual(r.mode, "mark");
  assert.deepStrictEqual(r.text.split("\r\n").filter(Boolean), [L("21:22:00", 2)]);
});

test("a cached line without its newline yet: completed -> only what follows; grown -> read again whole", async () => {
  const p = file("open.dat", lines([L("21:20:00", 1)]) + L("21:21:00", 2));
  const first = await read_monitor(p, null);
  assert.strictEqual(first.line, L("21:21:00", 2));
  fs.appendFileSync(p, "\n" + L("21:22:00", 3) + "\n");
  assert.deepStrictEqual(body(await read_monitor(p, cache_of(first))), [L("21:22:00", 3)]);
  const q = file("grow.dat", lines([L("21:20:00", 1)]) + L("21:21:00", 2));
  const f2 = await read_monitor(q, null);
  fs.appendFileSync(q, "5\n" + L("21:22:00", 3) + "\n");
  const r = await read_monitor(q, cache_of(f2));
  assert.strictEqual(r.mode, "mark");
  assert.deepStrictEqual(body(r), [L("21:21:00", 25), L("21:22:00", 3)]);
});

test("a mark that no longer holds the line (replaced, truncated, another line): the cached time is matched", async () => {
  const p = file("rot.dat", lines([L("21:20:00", 1), L("21:21:00", 2)]));
  const c = cache_of(await read_monitor(p, null));
  // replaced by a file with the cached time elsewhere: anchor, mark_failed
  file("rot.dat", lines([L("21:21:00", 2), L("21:22:00", 3), L("21:23:00", 4)]));
  let r = await read_monitor(p, c);
  assert.deepStrictEqual([r.mode, r.mark_failed], ["anchor", true]);
  assert.deepStrictEqual(body(r), [L("21:22:00", 3), L("21:23:00", 4)]);
  // truncated below the mark, the time gone: lost (whole file)
  file("rot.dat", lines([L("22:00:00", 9)]));
  r = await read_monitor(p, c);
  assert.deepStrictEqual([r.mode, r.mark_failed], ["lost", true]);
  assert.deepStrictEqual(body(r), [L("22:00:00", 9)]);
  // a mark beyond any line start, or pointing inside another line
  for (const pos of [0, -1, 1.5, 10 ** 12, 7]) {
    file("rot.dat", lines([L("21:20:00", 1), L("21:21:00", 2), L("21:22:00", 3)]));
    r = await read_monitor(p, { ...c, mark: { pos } });
    assert.strictEqual(r.mode, "anchor", String(pos));
  }
});

test("a line longer than the search window before the mark is not taken for the cached line", async () => {
  const long = `2026-12-09${T}21:21:00${T}0${T}` + "9".repeat(WINDOW + 10);
  const p = file("long.dat", lines([L("21:20:00", 1), long]));
  const first = await read_monitor(p, null);
  fs.appendFileSync(p, lines([L("21:22:00", 3)]));
  const r = await read_monitor(p, cache_of(first));
  assert.deepStrictEqual([r.mode, r.mark_failed], ["anchor", true]);
  assert.deepStrictEqual(body(r), [L("21:22:00", 3)]);
});

test("a cached line that is only the tail of a longer line (its start before the window) is not taken for it", async () => {
  const tail = `2026-12-09${T}21:21:00${T}0${T}` + "9".repeat(WINDOW - 1 - 22); // WINDOW - 1 characters
  assert.strictEqual(tail.length, WINDOW - 1);
  const p = file("tail.dat", lines([L("21:20:00", 1), "ZZZ" + tail]));
  const pos = fs.statSync(p).size;
  fs.appendFileSync(p, lines([L("21:22:00", 3)]));
  const r = await read_monitor(p, { anchor: A("21:21:00"), line: tail, mark: { pos } });
  assert.deepStrictEqual([r.mode, r.mark_failed], ["anchor", true]);
});

test("a mark past the end of a truncated file that ends in the cached line (no newline) is refused", async () => {
  const p = file("trunc.dat", lines([L("21:19:00", 0), L("21:20:00", 1), L("21:21:00", 2)]));
  const pos = fs.statSync(p).size;
  file("trunc.dat", `${L("21:20:30", 7)}\n${L("21:21:00", 2)}`); // shorter than pos, ends in the cached text
  const r = await read_monitor(p, { anchor: A("21:21:00"), line: L("21:21:00", 2), mark: { pos } });
  assert.deepStrictEqual([r.mode, r.mark_failed], ["anchor", true]);
});

test("no mark (a value cached before this version): the old reader's boundary, the last line with the time", async () => {
  // the old tail trimmed trailing spaces: an earlier unpadded copy of the line must not be selected (no replay)
  const p = file("legacy.dat", lines([L("21:21:00", 1), L("21:20:00", 0), L("21:21:00", 1) + "  ", L("21:21:00", 2), L("21:22:00", 3)]));
  const r = await read_monitor(p, { anchor: A("21:21:00"), line: L("21:21:00", 1), mark: null });
  assert.deepStrictEqual([r.mode, r.mark_failed], ["anchor", false]);
  assert.deepStrictEqual(body(r), [L("21:22:00", 3)]);
});

// Randomised: appends (repeats of the cached line, equal times, NULs, CRs, a line left open, then closed) between reads that
// each cache their read's last line and position. Every line is read exactly once, in order.
test("randomised appends: every reading read once, in order (300 runs)", async () => {
  let seed = 7;
  const rnd = (n) => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed % n);
  for (let run = 0; run < 300; run++) {
    const p = path.join(dir, `rnd${run}.dat`);
    fs.writeFileSync(p, "");
    const written = [];
    const got = [];
    let cache = null;
    let open = "";
    let t = 0;
    for (let step = 0; step < 6; step++) {
      const n = rnd(4);
      let chunk = open ? "\n" : ""; // the open line is completed unchanged (a grown one: the test above)
      open = "";
      for (let i = 0; i < n; i++) {
        if (rnd(3) === 0 && written.length) { chunk += written[written.length - 1] + "\n"; written.push(written[written.length - 1]); continue; }
        if (rnd(2)) t++;
        const v = `${L(`21:${String(20 + (t % 40)).padStart(2, "0")}:00`, rnd(3))}`;
        chunk += (rnd(5) === 0 ? v.replace(T, "\u0000" + T) : v) + (rnd(6) === 0 ? "\r" : "") + "\n";
        written.push(v);
      }
      if (rnd(5) === 0) { t++; open = L(`21:${String(20 + (t % 40)).padStart(2, "0")}:00`, 7); chunk += open; written.push(open); }
      fs.appendFileSync(p, chunk);
      const r = await read_monitor(p, cache);
      if (cache) assert.strictEqual(r.mode, "mark", `run ${run} step ${step}`);
      got.push(...r.text.split("\n").map((s) => s.replace(/\r$/, "")).filter(Boolean));
      if (r.line !== null) cache = cache_of(r);
    }
    assert.deepStrictEqual(got, written, `run ${run}`);
  }
});

const quiet = async (fn) => {
  const out = [];
  const log = console.log; const err = console.error;
  console.log = (...a) => out.push(a.map(String).join(" ")); console.error = console.log;
  try { await fn(); } finally { console.log = log; console.error = err; }
  return out.join("\n");
};

test("P1.1: a file that vanishes before the read: undefined; nothing of the cached line in the log or console", async () => {
  const MARK = "PROBEWORDzz";
  const m = new Monitor("job", { id: "SME00000" }, "run");
  logs.length = 0;
  const out = await quiet(async () => {
    const got = await m.get_monitor_delta(path.join(dir, "gone.dat"), { anchor: A("21:21:00"), line: `${L("21:21:00", 1)} ${MARK}`, mark: { pos: 30 } });
    assert.strictEqual(got, undefined);
  });
  const e = logs.find((l) => l.type === E);
  assert.ok(e, "an E event");
  assert.match(e.err.stack, /^Error ENOENT in get_monitor_delta\n {4}at /);
  assert.ok(!out.includes(MARK) && !JSON.stringify(logs).includes(MARK) && !e.err.stack.includes(MARK) && !e.err.stack.includes("gone.dat"));
});

test("Monitor: nothing new is null; a lost line reads the whole file with a W note; a failed mark is noted", async () => {
  const m = new Monitor("job", { id: "SME00000" }, "run");
  const p = file("mon.dat", lines([L("21:20:00", 1), L("21:21:00", 2)]));
  const first = await m.get_all_monitor_data(p);
  assert.strictEqual(await m.get_monitor_delta(p, cache_of(first)), null);
  logs.length = 0;
  const lost = await m.get_monitor_delta(p, { anchor: A("20:00:00"), line: L("20:00:00", 0), mark: null });
  assert.deepStrictEqual(body(lost), [L("21:20:00", 1), L("21:21:00", 2)]);
  assert.ok(logs.some((l) => l.type === W && /not found in the file/.test(l.note.message)));
  logs.length = 0;
  const moved = await m.get_monitor_delta(p, { anchor: A("21:20:00"), line: L("21:20:00", 1), mark: { pos: 3 } });
  assert.deepStrictEqual(body(moved), [L("21:21:00", 2)]);
  assert.ok(logs.some((l) => l.type === W && /position does not hold/.test(l.note.message)));
  assert.ok(!JSON.stringify(logs).includes(`${T}0${T}`), "a note carries a device line");
});

test("get_redis_line: the mark is used only when its hash is the cached line's", async () => {
  const m = new Monitor("job", { id: "SME00000" }, "run");
  try {
    redis_get = async () => ({ line: L("21:21:00", 1) + "\r", mark: { pos: 40, h: line_hash(L("21:21:00", 1)) } });
    assert.deepStrictEqual(await m.get_redis_line({ file_name: "m.dat" }, true), { anchor: A("21:21:00"), line: L("21:21:00", 1), mark: { pos: 40 } });
    redis_get = async () => ({ line: L("21:21:00", 1), mark: { pos: 40, h: line_hash(L("21:21:00", 9)) } });
    assert.strictEqual((await m.get_redis_line({ file_name: "m.dat" }, true)).mark, null, "a mark written with another line");
    redis_get = async () => ({ line: L("21:21:00", 1), mark: null });
    assert.strictEqual((await m.get_redis_line({ file_name: "m.dat" }, true)).mark, null);
    redis_get = async () => undefined;
    assert.strictEqual(await m.get_redis_line({ file_name: "m.dat" }, true), undefined);
    redis_get = async () => ({ line: null, mark: null });
    assert.strictEqual(await m.get_redis_line({ file_name: "m.dat" }, true), null);
  } finally { redis_get = async () => ({ line: null, mark: null }); }
});

test("update_redis_monitor_line passes { pos, h } for a position, none without one", async () => {
  const seen = [];
  const id = require.resolve(path.join(root, "redis/philips_monitoring.js"));
  const keep = require.cache[id].exports.updateRedisLine;
  require.cache[id].exports.updateRedisLine = async (...a) => { seen.push(a); return true; };
  try {
    // the class copied updateRedisLine at require: reload it
    delete require.cache[require.resolve("../Philips_MRI_Monitor")];
    const M2 = require("../Philips_MRI_Monitor");
    const m = new M2("job", { id: "SME00000" }, "run");
    assert.strictEqual(await m.update_redis_monitor_line("m.dat", L("21:21:00", 1), 40), true);
    await m.update_redis_monitor_line("m.dat", L("21:21:00", 1));
    assert.deepStrictEqual(seen.map((a) => a[4]), [{ pos: 40, h: line_hash(L("21:21:00", 1)) }, null]);
  } finally { require.cache[id].exports.updateRedisLine = keep; }
});
