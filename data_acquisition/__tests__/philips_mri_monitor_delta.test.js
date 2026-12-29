"use strict";
// Monitor reads by byte position (data_acquisition/monitor_read.js; Codex MRI round 4 P1.1, P2.7; round 5 P2-1,
// P2-2, P2-4). Real files in a temp folder; Redis and the logger are stubbed.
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
const marks = []; // set_monitor_mark calls
let redis_get = async () => ({ line: null, mark: null });
stub("redis/philips_monitoring.js", {
  getRedisLine: async (...a) => redis_get(...a),
  updateRedisLine: async () => true,
  set_monitor_mark: async (sme, file, mark) => { marks.push({ file, mark }); return true; },
});
stub("utils/logger/log.js", [async (type, run_log, fn, tag, note, err) => logs.push({ type, note: JSON.parse(JSON.stringify(note)), err })]);
stub("read/exec-file_last_mod.js", async () => "2026-12-28T00:00:00Z");

const { read_monitor, line_hash } = require("../monitor_read");
const Monitor = require("../Philips_MRI_Monitor");
const { type: { W, E } } = require("../../utils/logger/enums");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmr-mon-"));
const T = "\t";
const L = (hms, v) => `2026-12-09${T}${hms}${T}0${T}${v}`;
const A = (hms) => `2026-12-09${T}${hms}`;
const file = (name, text) => { const p = path.join(dir, name); fs.writeFileSync(p, text); return p; };
const lines = (arr) => arr.join("\n") + "\n";
const body = (r) => r.text.split("\n").map((s) => s.replace(/\r$/, "")).filter(Boolean);

// the cache a read leaves (what type_1 stores after the rows are in)
const cache_of = (r) => ({ anchor: r.line.match(/\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}/)[0], line: r.line, mark: { pos: r.pos, start: r.start } });

test("whole read: complete lines only, NULs removed; the line to cache and its bytes [start, pos)", async () => {
  const p = file("whole.dat", lines([L("21:20:00", 1), `2026-12-09${T}21:2\u00001:00${T}0${T}2`, "", "no time"]) + L("21:22:00", 3));
  const r = await read_monitor(p, null);
  assert.strictEqual(r.mode, "whole");
  assert.deepStrictEqual(body(r), [L("21:20:00", 1), L("21:21:00", 2), "no time"], "the open last line waits for its newline");
  assert.strictEqual(r.line, L("21:21:00", 2));
  const raw = fs.readFileSync(p);
  assert.strictEqual(raw.subarray(r.start, r.pos).toString().replace(/\u0000/g, ""), L("21:21:00", 2) + "\n");
});

test("round 4 P2.7: the cached reading appended again with the same time does not hide the readings between", async () => {
  const p = file("rep.dat", lines([L("21:20:00", 0), L("21:21:00", 1)]));
  const first = await read_monitor(p, null);
  fs.appendFileSync(p, lines([L("21:21:00", 2), L("21:21:00", 1), L("21:21:01", 3)]));
  const r = await read_monitor(p, cache_of(first));
  assert.strictEqual(r.mode, "mark");
  assert.deepStrictEqual(body(r), [L("21:21:00", 2), L("21:21:00", 1), L("21:21:01", 3)]);
});

test("round 5 P2-1: a line completed by CR then LF in separate writes, and a value whose digits arrive in two writes, are read once", async () => {
  const p = file("crlf.dat", lines([L("21:20:00", 0)]) + L("21:21:00", 1));
  const r1 = await read_monitor(p, null);
  assert.deepStrictEqual(body(r1), [L("21:20:00", 0)]);
  fs.appendFileSync(p, "\r");
  const r2 = await read_monitor(p, cache_of(r1));
  assert.strictEqual(r2.text, "", "CR alone: still open");
  fs.appendFileSync(p, "\n" + L("21:21:01", 3) + "\r\n");
  const r3 = await read_monitor(p, cache_of(r1));
  assert.deepStrictEqual(body(r3), [L("21:21:00", 1), L("21:21:01", 3)]);
  // 15 written as "1" then "5\n": stored once, as 15
  const q = file("digits.dat", lines([L("21:20:00", 0)]) + L("21:21:00", 1));
  const d1 = await read_monitor(q, null);
  fs.appendFileSync(q, "5\n");
  assert.deepStrictEqual(body(await read_monitor(q, cache_of(d1))), [L("21:21:00", 15)]);
});

test("CRLF, two trailing CRs and NULs in the cached line: the mark still holds (one normalisation)", async () => {
  const p = file("norm.dat", [L("21:20:00", 1), `2026-12-09${T}21:2\u00001:00${T}0${T}1\r`].join("\r\n") + "\r\n");
  const first = await read_monitor(p, null);
  assert.strictEqual(first.line, L("21:21:00", 1) + "\r");
  const c = cache_of(first);
  assert.strictEqual(line_hash(c.line.replace(/\r$/, "")), line_hash(c.line));
  assert.strictEqual((await read_monitor(p, c)).text, "");
  fs.appendFileSync(p, L("21:22:00", 2) + "\r\n");
  const r = await read_monitor(p, { ...c, line: c.line.replace(/\r$/, "") });
  assert.deepStrictEqual([r.mode, body(r)], ["mark", [L("21:22:00", 2)]]);
});

test("a cached line padded past 64 KiB: the mark holds (no fixed look-back), the next same-time value is read", async () => {
  const long = `2026-12-09${T}21:21:00${T}0${T}1` + " ".repeat(70 * 1024) + "x";
  const p = file("long.dat", lines([L("21:20:00", 0), long]));
  const first = await read_monitor(p, null);
  fs.appendFileSync(p, lines([L("21:21:00", 2), L("21:22:00", 3)]));
  const r = await read_monitor(p, cache_of(first));
  assert.deepStrictEqual([r.mode, body(r)], ["mark", [L("21:21:00", 2), L("21:22:00", 3)]]);
});

test("round 5 P2-4: a mark that no longer holds reads after the cached line's own text, else the whole file, never by time", async () => {
  const p = file("rot.dat", lines([L("21:20:00", 0), L("21:21:00", 1)]));
  const c = cache_of(await read_monitor(p, null));
  // replaced: 2 and 3, the cached 1 gone. Matching by time skipped the 2
  file("rot.dat", lines([L("21:21:00", 2), L("21:21:01", 3)]));
  let r = await read_monitor(p, c);
  assert.deepStrictEqual([r.mode, r.mark_failed, body(r)], ["lost", true, [L("21:21:00", 2), L("21:21:01", 3)]]);
  // rewritten with older lines dropped (the cached line moved): read after it
  file("rot.dat", lines([L("21:21:00", 1), L("21:21:00", 2), L("21:22:00", 3)]));
  r = await read_monitor(p, c);
  assert.deepStrictEqual([r.mode, body(r)], ["line", [L("21:21:00", 2), L("21:22:00", 3)]]);
  // the cached line twice: after the FIRST (a re-read at worst, never a skip)
  file("rot.dat", lines([L("21:21:00", 1), L("21:21:00", 2), L("21:21:00", 1), L("21:22:00", 3)]));
  r = await read_monitor(p, c);
  assert.deepStrictEqual(body(r), [L("21:21:00", 2), L("21:21:00", 1), L("21:22:00", 3)]);
  // marks that cannot hold: inside a line, past the end, not a line start, inverted
  file("rot.dat", lines([L("21:20:00", 0), L("21:21:00", 1), L("21:22:00", 3)]));
  for (const mark of [{ pos: 7, start: 0 }, { pos: 10 ** 12, start: 0 }, { pos: c.mark.pos, start: c.mark.start + 1 }, { pos: 3, start: 5 }]) {
    r = await read_monitor(p, { ...c, mark });
    assert.deepStrictEqual([r.mode, body(r)], ["line", [L("21:22:00", 3)]], JSON.stringify(mark));
  }
});

test("a mark whose bytes are the cached text but not a whole line (inside a longer line, or not ending in its newline) is refused", async () => {
  const p = file("inside.dat", lines([L("21:20:00", 0), L("21:21:00", 1)]));
  const c = cache_of(await read_monitor(p, null));
  // the same offsets now hold "ZZ" + the line: [start, pos) begins mid-line
  file("inside.dat", lines([L("21:20:00", 0).slice(0, -2), "ZZ" + L("21:21:00", 1), L("21:22:00", 3)]));
  let r = await read_monitor(p, c);
  assert.deepStrictEqual([r.mode, r.mark_failed], ["lost", true]);
  // rewritten in place with the cached line grown: its newline is no longer at pos - 1
  file("inside.dat", lines([L("21:20:00", 0), L("21:21:00", 1) + "5", L("21:22:00", 3)]));
  r = await read_monitor(p, c);
  assert.deepStrictEqual([r.mode, r.mark_failed], ["lost", true]);
});

test("no mark: the anchor search reads complete lines only (an open line holding the time is not the boundary)", async () => {
  const p = file("open_legacy.dat", lines([L("21:20:00", 0), L("21:21:00", 1)]) + L("21:21:00", 2).slice(0, -1));
  const r = await read_monitor(p, { anchor: A("21:21:00"), line: L("21:21:00", 1), mark: null });
  assert.strictEqual(r.mode, "anchor");
  assert.ok(r.verified, "the complete cached line is the boundary");
  fs.appendFileSync(p, "2\n");
  assert.deepStrictEqual(body(await read_monitor(p, { anchor: A("21:21:00"), line: L("21:21:00", 1), mark: { pos: r.verified.pos, start: r.verified.start } })), [L("21:21:00", 2)]);
});

test("a truncated file that ends in the cached text without its newline: the mark is refused", async () => {
  const p = file("trunc.dat", lines([L("21:19:00", 0), L("21:20:00", 1), L("21:21:00", 2)]));
  const c = cache_of(await read_monitor(p, null));
  file("trunc.dat", `${L("21:20:30", 7)}\n${L("21:21:00", 2)}`);
  const r = await read_monitor(p, c);
  assert.deepStrictEqual([r.mode, r.mark_failed, body(r)], ["lost", true, [L("21:20:30", 7)]]);
});

test("no mark (a value the old reader cached): the old boundary; `verified` only when that line is the cached one", async () => {
  // the old tail trimmed trailing spaces: an earlier unpadded copy of the line is not selected (no replay)
  const p = file("legacy.dat", lines([L("21:21:00", 1), L("21:20:00", 0), L("21:21:00", 1) + "  ", L("21:22:00", 3)]));
  const r = await read_monitor(p, { anchor: A("21:21:00"), line: L("21:21:00", 1), mark: null });
  assert.deepStrictEqual([r.mode, r.mark_failed, body(r)], ["anchor", false, [L("21:22:00", 3)]]);
  const raw = fs.readFileSync(p);
  assert.strictEqual(raw.subarray(r.verified.start, r.verified.pos).toString(), L("21:21:00", 1) + "  \n");
  // the last line with the time is another reading: no verified boundary
  const q = file("legacy2.dat", lines([L("21:21:00", 1), L("21:21:00", 2)]));
  assert.strictEqual((await read_monitor(q, { anchor: A("21:21:00"), line: L("21:21:00", 1), mark: null })).verified, null);
});

// Randomised: appends (repeats of the cached line, equal times, NULs, CRs, lines split across writes: CR and LF apart,
// digits apart) between reads that each cache their read's last line and bytes. Every line is read exactly once.
test("randomised appends with split writes: every reading read once, in order (300 runs)", async () => {
  let seed = 7;
  const rnd = (n) => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed % n);
  for (let run = 0; run < 300; run++) {
    const p = path.join(dir, `rnd${run}.dat`);
    fs.writeFileSync(p, "");
    const written = [];
    const got = [];
    let cache = null;
    let pending = ""; // bytes of a line not yet complete, written in parts
    let t = 0;
    for (let step = 0; step < 8; step++) {
      let chunk = "";
      if (pending) { const cut = rnd(pending.length + 1); chunk += pending.slice(0, cut); pending = pending.slice(cut); }
      if (!pending) {
        for (let i = 0, n = rnd(4); i < n; i++) {
          let v;
          if (rnd(3) === 0 && written.length) v = written[written.length - 1];
          else { if (rnd(2)) t++; v = L(`21:${String(20 + (t % 40)).padStart(2, "0")}:00`, rnd(30)); }
          written.push(v);
          const raw = (rnd(5) === 0 ? v.replace(T, "\u0000" + T) : v) + (rnd(3) === 0 ? "\r\n" : "\n");
          if (i === n - 1 && rnd(3) === 0) { const cut = 1 + rnd(raw.length - 1); chunk += raw.slice(0, cut); pending = raw.slice(cut); }
          else chunk += raw;
        }
      }
      fs.appendFileSync(p, chunk);
      const r = await read_monitor(p, cache);
      if (cache) assert.strictEqual(r.mode, "mark", `run ${run} step ${step}`);
      got.push(...body(r));
      if (r.line !== null) cache = cache_of(r);
    }
    if (pending) { fs.appendFileSync(p, pending); got.push(...body(await read_monitor(p, cache))); }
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

test("round 4 P1.1: a file that vanishes before the read: undefined; nothing of the cached line in the log or console", async () => {
  const MARK = "PROBEWORDzz";
  const m = new Monitor("job", { id: "SME00000" }, "run");
  logs.length = 0;
  const out = await quiet(async () => {
    const got = await m.get_monitor_delta(path.join(dir, "gone.dat"), { anchor: A("21:21:00"), line: `${L("21:21:00", 1)} ${MARK}`, mark: { pos: 30, start: 0 } }, "gone.dat");
    assert.strictEqual(got, undefined);
  });
  const e = logs.find((l) => l.type === E);
  assert.ok(e, "an E event");
  assert.match(e.err.stack, /^Error ENOENT in get_monitor_delta\n {4}at /);
  assert.ok(!out.includes(MARK) && !JSON.stringify(logs).includes(MARK) && !e.err.stack.includes(MARK) && !e.err.stack.includes("gone.dat"));
});

test("round 5 P2-2: an idle cutover stores the verified mark, so a later same-time reading is read", async () => {
  const m = new Monitor("job", { id: "SME00000" }, "run");
  const p = file("idle.dat", lines([L("21:20:00", 0), L("21:21:00", 1)]));
  marks.length = 0;
  const legacy = { anchor: A("21:21:00"), line: L("21:21:00", 1), mark: null };
  assert.strictEqual(await m.get_monitor_delta(p, legacy, "idle.dat"), null, "nothing new");
  assert.strictEqual(marks.length, 1);
  const mk = marks[0].mark;
  assert.strictEqual(mk.h, line_hash(L("21:21:00", 1)));
  fs.appendFileSync(p, lines([L("21:21:00", 2), L("21:21:01", 3)]));
  const r = await m.get_monitor_delta(p, { ...legacy, mark: { pos: mk.pos, start: mk.start } }, "idle.dat");
  assert.deepStrictEqual([r.mode, body(r)], ["mark", [L("21:21:00", 2), L("21:21:01", 3)]]);
  // the last line with the time is not the cached one: no mark stored
  marks.length = 0;
  const q = file("idle2.dat", lines([L("21:21:00", 1), L("21:21:00", 2)]));
  await m.get_monitor_delta(q, legacy, "idle2.dat");
  assert.deepStrictEqual(marks, []);
});

test("Monitor: nothing new is null; a lost line reads the whole file with a W note; a failed mark is noted", async () => {
  const m = new Monitor("job", { id: "SME00000" }, "run");
  const p = file("mon.dat", lines([L("21:20:00", 1), L("21:21:00", 2)]));
  const first = await m.get_all_monitor_data(p);
  assert.strictEqual(await m.get_monitor_delta(p, cache_of(first), "mon.dat"), null);
  logs.length = 0;
  const lost = await m.get_monitor_delta(p, { anchor: A("20:00:00"), line: L("20:00:00", 0), mark: null }, "mon.dat");
  assert.deepStrictEqual(body(lost), [L("21:20:00", 1), L("21:21:00", 2)]);
  assert.ok(logs.some((l) => l.type === W && /not found in the file/.test(l.note.message)));
  logs.length = 0;
  const moved = await m.get_monitor_delta(p, { anchor: A("21:20:00"), line: L("21:20:00", 1), mark: { pos: 3, start: 0 } }, "mon.dat");
  assert.deepStrictEqual(body(moved), [L("21:21:00", 2)]);
  assert.ok(logs.some((l) => l.type === W && /position does not hold/.test(l.note.message)));
  assert.ok(!JSON.stringify(logs).includes(`${T}0${T}`), "a note carries a device line");
});

test("get_redis_line: the mark is used only when its hash is the cached line's and it has both bounds", async () => {
  const m = new Monitor("job", { id: "SME00000" }, "run");
  try {
    redis_get = async () => ({ line: L("21:21:00", 1) + "\r", mark: { pos: 40, start: 10, h: line_hash(L("21:21:00", 1)) } });
    assert.deepStrictEqual(await m.get_redis_line({ file_name: "m.dat" }, true), { anchor: A("21:21:00"), line: L("21:21:00", 1), mark: { pos: 40, start: 10 } });
    redis_get = async () => ({ line: L("21:21:00", 1), mark: { pos: 40, start: 10, h: line_hash(L("21:21:00", 9)) } });
    assert.strictEqual((await m.get_redis_line({ file_name: "m.dat" }, true)).mark, null, "a mark written with another line");
    redis_get = async () => ({ line: L("21:21:00", 1), mark: { pos: 40, h: line_hash(L("21:21:00", 1)) } });
    assert.strictEqual((await m.get_redis_line({ file_name: "m.dat" }, true)).mark, null, "a round-4 mark without its start");
    for (const start of [50, 40, 1.5, -1]) {
      redis_get = async () => ({ line: L("21:21:00", 1), mark: { pos: 40, start, h: line_hash(L("21:21:00", 1)) } });
      assert.strictEqual((await m.get_redis_line({ file_name: "m.dat" }, true)).mark, null, `start ${start}`);
    }
    redis_get = async () => undefined;
    assert.strictEqual(await m.get_redis_line({ file_name: "m.dat" }, true), undefined);
    redis_get = async () => ({ line: null, mark: null });
    assert.strictEqual(await m.get_redis_line({ file_name: "m.dat" }, true), null);
  } finally { redis_get = async () => ({ line: null, mark: null }); }
});

test("update_redis_monitor_line passes { pos, start, h } for a line's bytes, none without them", async () => {
  const seen = [];
  const id = require.resolve(path.join(root, "redis/philips_monitoring.js"));
  const keep = require.cache[id].exports.updateRedisLine;
  require.cache[id].exports.updateRedisLine = async (...a) => { seen.push(a); return true; };
  try {
    delete require.cache[require.resolve("../Philips_MRI_Monitor")];
    const M2 = require("../Philips_MRI_Monitor");
    const m = new M2("job", { id: "SME00000" }, "run");
    assert.strictEqual(await m.update_redis_monitor_line("m.dat", L("21:21:00", 1), 40, 10), true);
    await m.update_redis_monitor_line("m.dat", L("21:21:00", 1));
    assert.deepStrictEqual(seen.map((a) => a[4]), [{ pos: 40, start: 10, h: line_hash(L("21:21:00", 1)) }, null]);
  } finally { require.cache[id].exports.updateRedisLine = keep; }
});
