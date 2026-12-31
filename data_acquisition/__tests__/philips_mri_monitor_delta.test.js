"use strict";
// Monitor reads by byte position (data_acquisition/monitor_read.js; Codex MRI round 4 P1.1, P2.7; round 5 P2-1, P2-2,
// P2-4; round 6 P2-2 to P2-5; round 7 P2-1, P2-2, P3-1, P3-3; round 8 P2-1, P2-2, P3-1; round 9 P2-1, P2-2). Real files in a temp folder; the REAL Redis helper over an in-memory client (fake_redis:
// MGET and the checkpoint EVAL), the logger stubbed.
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
const fake_redis = require("../../jobs/Philips/MRI/__tests__/fake_redis");
let R = fake_redis();
stub("redis/index.js", async () => R);
const logs = [];
stub("utils/logger/log.js", [async (type, run_log, fn, tag, note, err) => logs.push({ type, note: JSON.parse(JSON.stringify(note)), err })]);
stub("read/exec-file_last_mod.js", async () => "2026-12-28T00:00:00Z");

const { read_monitor, line_hash, prefix_hash } = require("../monitor_read");
const Monitor = require("../Philips_MRI_Monitor");
const { type: { W, E } } = require("../../utils/logger/enums");
const KEY = (f) => `SME00000.${f}`;
const stored_mark = (f) => JSON.parse(R.store.get(`${KEY(f)}.pos`));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmr-mon-"));
const T = "\t";
const L = (hms, v) => `2026-12-09${T}${hms}${T}0${T}${v}`;
const A = (hms) => `2026-12-09${T}${hms}`;
const file = (name, text) => { const p = path.join(dir, name); fs.writeFileSync(p, text); return p; };
const lines = (arr) => arr.join("\n") + "\n";
const body = (r) => r.text.split("\n").map((s) => s.replace(/\r$/, "")).filter(Boolean);

// the cache a read leaves (what type_1 stores after the rows are in)
const cache_of = (r) => ({ anchor: r.line.match(/\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}/)[0], line: r.line, mark: { pos: r.pos, start: r.start, p: r.prefix }, mark_state: "valid" });
const legacy_of = (line) => ({ anchor: (line.match(/\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}/) || [null])[0], line, mark: null, mark_state: "none", expect: { line, mark: null } });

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

test("round 6 P2-2: a mark that no longer holds reads the whole file (a replay), never after a copy of the line or by time", async () => {
  const p = file("rot.dat", lines([L("21:20:00", 0), L("21:21:00", 1)]));
  const c = cache_of(await read_monitor(p, null));
  // replaced: 2 and 3, the cached 1 gone. Matching by time skipped the 2
  file("rot.dat", lines([L("21:21:00", 2), L("21:21:01", 3)]));
  let r = await read_monitor(p, c);
  assert.deepStrictEqual([r.mode, r.mark_failed, body(r)], ["lost", true, [L("21:21:00", 2), L("21:21:01", 3)]]);
  // replaced with X, then the cached line, then B (Codex round 6; X is wider, so the mark's bytes differ): reading after
  // the cached text skipped X
  file("rot.dat", lines([L("21:21:00", 77), L("21:21:00", 1), L("21:21:01", 3)]));
  r = await read_monitor(p, c);
  assert.deepStrictEqual([r.mode, body(r)], ["lost", [L("21:21:00", 77), L("21:21:00", 1), L("21:21:01", 3)]]);
  // marks that cannot hold: inside a line, past the end, not a line start, inverted
  file("rot.dat", lines([L("21:20:00", 0), L("21:21:00", 1), L("21:22:00", 3)]));
  for (const mark of [{ pos: 7, start: 0 }, { pos: 10 ** 12, start: 0 }, { pos: c.mark.pos, start: c.mark.start + 1 }, { pos: 3, start: 5 }]) {
    r = await read_monitor(p, { ...c, mark });
    assert.deepStrictEqual([r.mode, r.mark_failed, body(r).length], ["lost", true, 3], JSON.stringify(mark));
  }
  // a mark stored but unusable (unparseable, or written with another line): the same
  r = await read_monitor(p, { ...c, mark: null, mark_state: "bad" });
  assert.deepStrictEqual([r.mode, r.mark_failed, body(r).length], ["lost", true, 3]);
  // a mark without its prefix hash, or with another file's: refused
  for (const pfx of [undefined, "", prefix_hash(Buffer.from("other"))]) {
    r = await read_monitor(p, { ...c, mark: { ...c.mark, p: pfx } });
    assert.deepStrictEqual([r.mode, r.mark_failed], ["lost", true], String(pfx));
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

test("no mark: from the first complete line dated on or after the cached day (an open line waits)", async () => {
  const p = file("open_legacy.dat", lines([`2026-12-08${T}23:59:00${T}0${T}9`, L("21:20:00", 0), L("21:21:00", 1)]) + L("21:21:00", 2).slice(0, -1));
  const r = await read_monitor(p, legacy_of(L("21:21:00", 1)));
  assert.deepStrictEqual([r.mode, body(r)], ["since", [L("21:20:00", 0), L("21:21:00", 1)]], "the whole cached day once more; the open line waits");
  fs.appendFileSync(p, "2\n");
  assert.deepStrictEqual(body(await read_monitor(p, cache_of(r))), [L("21:21:00", 2)]);
});

test("a truncated file that ends in the cached text without its newline: the mark is refused", async () => {
  const p = file("trunc.dat", lines([L("21:19:00", 0), L("21:20:00", 1), L("21:21:00", 2)]));
  const c = cache_of(await read_monitor(p, null));
  file("trunc.dat", `${L("21:20:30", 7)}\n${L("21:21:00", 2)}`);
  const r = await read_monitor(p, c);
  assert.deepStrictEqual([r.mode, r.mark_failed, body(r)], ["lost", true, [L("21:20:30", 7)]]);
});

test("round 7 P2-2 / round 8 P2-1: no mark (the old reader's cache): every reading dated on or after the cached day", async () => {
  const run = async (name, arr, cached = L("21:21:00", 1)) => read_monitor(file(name, lines(arr)), legacy_of(cached));
  const D8 = (v) => `2026-12-08${T}21:00:00${T}0${T}${v}`;
  // rotated: X at T, another copy of A at T, Y: all read
  let r = await run("lg1.dat", [D8(0), L("21:21:00", 7), L("21:21:00", 1), L("21:21:01", 3)]);
  assert.deepStrictEqual([r.mode, body(r)], ["since", [L("21:21:00", 7), L("21:21:00", 1), L("21:21:01", 3)]]);
  // an EARLIER time on the cached day: read (the day, not the time, is the boundary)
  r = await run("lg2.dat", [D8(0), L("20:00:00", 7)]);
  assert.deepStrictEqual(body(r), [L("20:00:00", 7)]);
  // the old reader cached a provisional 1, completed to 15 at the same time: 15 is read
  r = await run("lg3.dat", [D8(0), L("21:21:00", 15)]);
  assert.deepStrictEqual(body(r), [L("21:21:00", 15)]);
  // everything after the first line on or after the day, even an older one after it
  r = await run("lg4.dat", [D8(0), L("21:22:00", 4), D8(9)]);
  assert.deepStrictEqual(body(r), [L("21:22:00", 4), D8(9)]);
  // nothing on or after the day: nothing to read
  r = await run("lg5.dat", [D8(0), D8(1)]);
  assert.deepStrictEqual([r.mode, r.text], ["since", ""]);
  // the cached line has no date: the whole file
  r = await run("lg6.dat", [D8(0), L("21:22:00", 1)], "no time here");
  assert.deepStrictEqual([r.mode, body(r).length], ["lost", 2]);
  // HELIUM_LEVEL (date, then the VALUE): 80 cached on 10 Dec; after rotation 79 the same day, 78 the next: both read
  r = await run("he1.dat", ["09-Dec-2026 81", "10-Dec-2026 79", "11-Dec-2026 78"], "10-Dec-2026 80");
  assert.deepStrictEqual(body(r), ["10-Dec-2026 79", "11-Dec-2026 78"]);
  // month spelled in another case, or as a number: the same date
  r = await run("he2.dat", ["09-DEC-2026 81", "10-dec-2026 79", "11-12-2026 78"], "10-DEC-2026 80");
  assert.deepStrictEqual(body(r), ["10-dec-2026 79", "11-12-2026 78"]);
  r = await run("he2n.dat", ["09-12-2026 81", "10-12-2026 79"], "10-Dec-2026 80");
  assert.deepStrictEqual(body(r), ["10-12-2026 79"], "a numeric month before the cached day is not read");
  r = await run("he2u.dat", ["09-DEC-2026 81", "10-DEC-2026 79"], "10-dec-2026 80");
  assert.deepStrictEqual([body(r), r.line], [["10-DEC-2026 79"], "10-DEC-2026 79"], "an upper-case month is a line to cache");
  // a date-shaped token that cannot be read: read from there
  r = await run("he3.dat", ["09-Dec-2026 81", "10-Xyz-2026 79", "08-Dec-2026 1"], "10-Dec-2026 80");
  assert.deepStrictEqual(body(r), ["10-Xyz-2026 79", "08-Dec-2026 1"]);
  // the cached line's own date cannot be read: the whole file
  r = await run("he3c.dat", ["09-Dec-2026 81", "10-Dec-2026 79"], "10-Xyz-2026 80");
  assert.deepStrictEqual([r.mode, body(r)], ["lost", ["09-Dec-2026 81", "10-Dec-2026 79"]]);
  // ISO and day-first in one file: compared as dates
  r = await run("he4.dat", ["09-Dec-2026 81", L("21:00:00", 5), `2026-12-10${T}00:00:01${T}0${T}6`], "10-Dec-2026 80");
  assert.deepStrictEqual(body(r), [`2026-12-10${T}00:00:01${T}0${T}6`], "2026-12-09 is before 10-Dec-2026; 2026-12-10 is not");
});

// Codex MRI round 9: the cached line's date, and each file line's, must be a calendar date and the only date in the line
test("round 9 P2-1 / P2-2: an impossible or ambiguous date is unknown: a cached one reads the whole file, a file line's starts the read", async () => {
  const run = async (name, arr, cached) => read_monitor(file(name, lines(arr)), legacy_of(cached));
  const D = (d, v) => `${d}${T}21:00:00${T}0${T}${v}`;
  // P2-1: an impossible cached date (month 13, 32 December): the whole file
  for (const bad of ["2026-13-01", "2026-12-32", "2026-02-29"]) {
    const r = await run("iv1.dat", [D("2026-12-29", 7), D("2027-01-01", 8)], D(bad, 1));
    assert.deepStrictEqual([r.mode, body(r)], ["lost", [D("2026-12-29", 7), D("2027-01-01", 8)]], bad);
  }
  for (const bad of ["10-JanX-2026 80", "31-Nov-2026 80", "10-13-2026 80", "00-Dec-2026 80"]) {
    const r = await run("iv2.dat", ["09-Dec-2026 81", "10-Dec-2026 79"], bad);
    assert.deepStrictEqual([r.mode, body(r).length], ["lost", 2], bad);
  }
  // a leap day is a date
  let r = await run("iv3.dat", ["28-Feb-2028 1", "29-Feb-2028 2", "01-Mar-2028 3"], "29-Feb-2028 9");
  assert.deepStrictEqual([r.mode, body(r)], ["since", ["29-Feb-2028 2", "01-Mar-2028 3"]]);
  // a full month name, any case, is a month
  r = await run("iv4.dat", ["09-December-2026 81", "10-DECEMBER-2026 79"], "10-Dec-2026 80");
  assert.deepStrictEqual(body(r), ["10-DECEMBER-2026 79"]);
  // P2-1: an impossible file date ("JanX", Codex's input) starts the read before a valid later one
  r = await run("iv5.dat", ["09-Dec-2026 81", "10-JanX-2026 79", "11-Dec-2026 78"], "10-Dec-2026 80");
  assert.deepStrictEqual(body(r), ["10-JanX-2026 79", "11-Dec-2026 78"]);
  // P2-2: a second, different date after the value (Codex's input): unknown, so read from there
  r = await run("am1.dat", ["09-Dec-2026 81", "10-Dec-2026 79 2025-01-01", "11-Dec-2026 78"], "10-Dec-2026 80");
  assert.deepStrictEqual(body(r), ["10-Dec-2026 79 2025-01-01", "11-Dec-2026 78"]);
  // P2-2: the cached line carries a second date: the whole file
  r = await run("am2.dat", ["09-Dec-2026 81", "10-Dec-2026 79", "11-Dec-2026 78"], "10-Dec-2026 80 2026-12-11");
  assert.deepStrictEqual([r.mode, body(r).length], ["lost", 3]);
  // the same date twice is that date
  r = await run("am3.dat", ["09-Dec-2026 81 2026-12-09", "10-Dec-2026 79 2026-12-10"], "10-Dec-2026 80 2026-12-10");
  assert.deepStrictEqual([r.mode, body(r)], ["since", ["10-Dec-2026 79 2026-12-10"]]);
  // a numeric-month file has a line to cache (round 9, noted: it was read again on every run)
  r = await run("nm.dat", ["09-12-2026 81", "10-12-2026 79"], "10-12-2026 80");
  assert.deepStrictEqual([body(r), r.line], [["10-12-2026 79"], "10-12-2026 79"]);
  // round 10 P2-2: overlapping dates (shared digits) are both read; when they differ the line's date is unknown
  r = await run("ov1.dat", [D("2026-12-09", 1), D("01-01-2026-12-10", 7), D("2026-12-11", 8)], D("2026-12-10", 1));
  assert.deepStrictEqual(body(r), [D("01-01-2026-12-10", 7), D("2026-12-11", 8)]);
  r = await run("ov2.dat", [D("2026-12-10", 7), D("2026-12-31", 8)], D("31-12-2026-12-10", 1));
  assert.deepStrictEqual([r.mode, body(r).length], ["lost", 2]);
  r = await run("ov3.dat", ["09-Dec-2026 81", "2026-12-1110-Dec-2026 79", "11-Dec-2026 78"], "10-Dec-2026 80"); // helium: an ISO date ending in the day digits
  assert.deepStrictEqual(body(r), ["2026-12-1110-Dec-2026 79", "11-Dec-2026 78"]);
  const { date_key } = require("../monitor_read");
  assert.deepStrictEqual([date_key("01-01-2026-12-10 x"), date_key("31-12-2026-12-10"), date_key("10-Dec-2026-12-10 1")], [{ unknown: true }, { unknown: true }, { k: [2026, 12, 10] }]);
  assert.deepStrictEqual([date_key("no date"), date_key("2026-12-09 x"), date_key("10-dec-2026 x")], [null, { k: [2026, 12, 9] }, { k: [2026, 12, 10] }]);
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

const mon = () => new Monitor("job", { id: "SME00000" }, "run");
// the cache as the job reads it (real helper, in-memory Redis)
const cache = (f) => mon().get_redis_line({ file_name: f }, true);
// what type_1 does after the rows are stored
const checkpoint = (f, r) => mon().update_redis_monitor_line(f, r.line, r.pos, r.start, r.expect, r.prefix);
// a stored mark for read r (the pair a checkpoint would write)
const put_mark = (f, r) => { R.store.set(KEY(f), r.line); R.store.set(`${KEY(f)}.pos`, JSON.stringify({ pos: r.pos, start: r.start, h: line_hash(r.line), p: r.prefix })); };

test("round 7 P2-2: the cutover reads from the cached day, writes nothing until the rows are stored, then marks", async () => {
  R = fake_redis();
  const p = file("cut.dat", lines([`2026-12-08${T}21:00:00${T}0${T}9`, L("21:20:00", 0), L("21:21:00", 1)]));
  R.store.set(KEY("cut.dat"), L("21:21:00", 1)); // the old reader's value: a line, no mark
  const r = await mon().get_monitor_delta(p, await cache("cut.dat"), "cut.dat");
  assert.deepStrictEqual([r.mode, body(r)], ["since", [L("21:20:00", 0), L("21:21:00", 1)]]);
  assert.ok(!R.store.has(`${KEY("cut.dat")}.pos`), "nothing written by the read");
  assert.strictEqual(await checkpoint("cut.dat", r), "ok");
  fs.appendFileSync(p, lines([L("21:21:00", 2), L("21:21:01", 3)]));
  const n = await mon().get_monitor_delta(p, await cache("cut.dat"), "cut.dat");
  assert.deepStrictEqual([n.mode, body(n)], ["mark", [L("21:21:00", 2), L("21:21:01", 3)]]);
  // a checkpoint that fails: the next read is the same cutover read again (duplicates), nothing skipped
  R = fake_redis();
  R.store.set(KEY("cut.dat"), L("21:21:00", 1));
  R.hooks.fail_eval = 1;
  const f1 = await mon().get_monitor_delta(p, await cache("cut.dat"), "cut.dat");
  assert.strictEqual(await checkpoint("cut.dat", f1), "failed");
  assert.deepStrictEqual(body(await mon().get_monitor_delta(p, await cache("cut.dat"), "cut.dat")), [L("21:20:00", 0), L("21:21:00", 1), L("21:21:00", 2), L("21:21:01", 3)]);
});

// Codex round 7 P2-1 / round 8 P2-2: B, B, A with A marked in slot three, then the file truncated or replaced, and no
// checkpoint written (zero rows, a failed insert, a failed write: nothing is written on the failed read). Equal-width
// rows regrow so that the old position again holds a copy of A: the prefix hash refuses it.
test("round 8 P2-2: a mark proven wrong never holds again, even with no write in between (the prefix hash)", async () => {
  for (const shrink of ["header", "B", "empty"]) {
    R = fake_redis();
    const p = file("rv.dat", lines([L("21:21:00", 2), L("21:21:00", 2), L("21:21:00", 1)]));
    put_mark("rv.dat", await read_monitor(p, null));
    const kept = R.store.get(`${KEY("rv.dat")}.pos`);
    file("rv.dat", shrink === "empty" ? "" : lines([shrink === "B" ? L("21:21:00", 2) : "x".repeat(L("21:21:00", 1).length)]));
    const r = await mon().get_monitor_delta(p, await cache("rv.dat"), "rv.dat");
    if (r) assert.deepStrictEqual([r.mode, r.mark_failed], ["lost", true], shrink);
    assert.strictEqual(R.store.get(`${KEY("rv.dat")}.pos`), kept, "the read writes nothing");
    // regrown: the old slot-three position holds the new A, and the cached line is A
    fs.appendFileSync(p, lines([L("21:21:00", 7), L("21:21:00", 1), L("21:21:01", 3)]));
    const n = await mon().get_monitor_delta(p, await cache("rv.dat"), "rv.dat");
    assert.deepStrictEqual([n.mode, body(n).slice(-3)], ["lost", [L("21:21:00", 7), L("21:21:00", 1), L("21:21:01", 3)]], shrink);
  }
  // the same bytes as before up to the mark (an append): the mark holds
  R = fake_redis();
  const q = file("ap.dat", lines([L("21:21:00", 2), L("21:21:00", 1)]));
  put_mark("ap.dat", await read_monitor(q, null));
  fs.appendFileSync(q, lines([L("21:21:01", 3)]));
  const a = await mon().get_monitor_delta(q, await cache("ap.dat"), "ap.dat");
  assert.deepStrictEqual([a.mode, body(a)], ["mark", [L("21:21:01", 3)]]);
  // an in-place rewrite before the mark that keeps the cached line's bytes where they were: refused too
  file("ap.dat", lines([L("21:21:00", 8), L("21:21:00", 1), L("21:21:01", 3)]));
  const w = await mon().get_monitor_delta(q, await cache("ap.dat"), "ap.dat");
  assert.deepStrictEqual([w.mode, body(w).length], ["lost", 3]);
});

test("the prefix hash carries across reads: a checkpoint from a marked read holds on the next one", async () => {
  R = fake_redis();
  const p = file("chain.dat", lines([L("21:21:00", 1)]));
  const r1 = await read_monitor(p, null);
  put_mark("chain.dat", r1);
  for (let i = 2; i < 6; i++) {
    fs.appendFileSync(p, lines([L(`21:21:0${i}`, i)]));
    const r = await mon().get_monitor_delta(p, await cache("chain.dat"), "chain.dat");
    assert.deepStrictEqual([r.mode, body(r)], ["mark", [L(`21:21:0${i}`, i)]]);
    assert.strictEqual(r.prefix, prefix_hash(fs.readFileSync(p).subarray(0, r.pos)));
    assert.strictEqual(await checkpoint("chain.dat", r), "ok");
  }
});

test("Monitor: nothing new is null; no date in an unmarked line reads the whole file, noted; a failed mark reads it whole, noted", async () => {
  R = fake_redis();
  const m = mon();
  const p = file("mon.dat", lines([L("21:20:00", 1), L("21:21:00", 2)]));
  const first = await m.get_all_monitor_data(p);
  assert.strictEqual(await m.get_monitor_delta(p, cache_of(first), "mon.dat"), null);
  logs.length = 0;
  const lost = await m.get_monitor_delta(p, legacy_of("no time"), "mon.dat");
  assert.deepStrictEqual(body(lost), [L("21:20:00", 1), L("21:21:00", 2)]);
  assert.ok(logs.some((l) => l.type === W && /No usable date/.test(l.note.message)));
  logs.length = 0;
  R.store.set(KEY("mon.dat"), L("21:20:00", 1));
  const moved = await m.get_monitor_delta(p, { ...legacy_of(L("21:20:00", 1)), mark: { pos: 3, start: 0, p: "x" }, mark_state: "valid" }, "mon.dat");
  assert.deepStrictEqual(body(moved), [L("21:20:00", 1), L("21:21:00", 2)]);
  assert.ok(logs.some((l) => l.type === W && /position does not hold .*reading the whole file/.test(l.note.message)));
  assert.ok(!JSON.stringify(logs).includes(`${T}0${T}`), "a note carries a device line");
  // a whole read (nothing cached) of a file whose only line is still open: null, not an empty read (round 6 P2-1)
  assert.strictEqual(await m.get_monitor_delta(file("open.dat", L("21:21:00", 1)), await cache("open.dat"), "open.dat"), null);
});

test("get_redis_line: one MGET of raw bytes; mark_state valid / none / bad; nothing cached is line null", async () => {
  R = fake_redis();
  const put = (line, mark) => { R.store.clear(); if (line !== null) R.store.set(KEY("m.dat"), line); if (mark !== undefined) R.store.set(`${KEY("m.dat")}.pos`, typeof mark === "string" || Buffer.isBuffer(mark) ? mark : JSON.stringify(mark)); };
  const h1 = line_hash(L("21:21:00", 1));
  const B = (x) => Buffer.from(x);
  put(L("21:21:00", 1) + "\r", { pos: 40, start: 10, h: h1, p: "pp" });
  const g = await cache("m.dat");
  assert.deepStrictEqual(g, { anchor: A("21:21:00"), line: L("21:21:00", 1), mark: { pos: 40, start: 10, p: "pp" }, mark_state: "valid",
    expect: { line: B(L("21:21:00", 1) + "\r"), mark: B(JSON.stringify({ pos: 40, start: 10, h: h1, p: "pp" })) } });
  put(L("21:21:00", 1));
  assert.deepStrictEqual([(await cache("m.dat")).mark_state, (await cache("m.dat")).mark, (await cache("m.dat")).expect], ["none", null, { line: B(L("21:21:00", 1)), mark: null }]);
  for (const bad of [{ pos: 40, start: 10, h: line_hash(L("21:21:00", 9)), p: "pp" }, { pos: 40, start: 10, h: h1 }, { pos: 40, start: 10, h: h1, p: "" },
    { pos: 40, h: h1, p: "pp" }, { pos: 40, start: 50, h: h1, p: "pp" }, { pos: 40, start: 40, h: h1, p: "pp" }, { pos: 0, start: 0, h: h1, p: "pp" },
    { pos: 40, start: 1.5, h: h1, p: "pp" }, { pos: 40, start: -1, h: h1, p: "pp" }, "{", "null", "", Buffer.from([0xff])]) {
    put(L("21:21:00", 1), bad);
    assert.deepStrictEqual([(await cache("m.dat")).mark_state, (await cache("m.dat")).mark], ["bad", null], JSON.stringify(bad));
  }
  put(null);
  assert.deepStrictEqual(await cache("m.dat"), { anchor: null, line: null, mark: null, mark_state: null, expect: { line: null, mark: null } });
  // a valid mark on a line with no device time: the anchor-only form is null, not a throw (round 7 P3-3)
  put("no time here", { pos: 13, start: 0, h: line_hash("no time here"), p: "pp" });
  assert.deepStrictEqual([(await cache("m.dat")).anchor, (await cache("m.dat")).mark_state], [null, "valid"]);
  assert.strictEqual(await mon().get_redis_line({ file_name: "m.dat" }), null);
  R.mGet = async () => { throw new Error("down"); };
  assert.strictEqual(await cache("m.dat"), undefined);
  assert.strictEqual(await mon().get_redis_line({ file_name: "m.dat" }), undefined);
  R = fake_redis();
});

test("round 8 P3-1: a mark that is not UTF-8 is replaced by the next checkpoint (the raw bytes are what is compared)", async () => {
  R = fake_redis();
  const p = file("ff.dat", lines([L("21:21:00", 1)]));
  R.store.set(KEY("ff.dat"), L("21:21:00", 1));
  R.store.set(`${KEY("ff.dat")}.pos`, Buffer.from([0xff]));
  const r = await mon().get_monitor_delta(p, await cache("ff.dat"), "ff.dat");
  assert.deepStrictEqual([r.mode, r.mark_failed], ["lost", true]);
  assert.strictEqual(await checkpoint("ff.dat", r), "ok");
  assert.strictEqual(stored_mark("ff.dat").p, r.prefix);
});

test("update_redis_monitor_line: { pos, start, h, p } with the line, conditional on expect; no valid bytes or prefix writes nothing", async () => {
  R = fake_redis();
  R.store.set(KEY("u.dat"), "old");
  const m = mon();
  assert.strictEqual(await m.update_redis_monitor_line("u.dat", L("21:21:00", 1), 40, 10, { line: "old", mark: null }, "pp"), "ok");
  assert.deepStrictEqual([R.store.get(KEY("u.dat")), stored_mark("u.dat")], [L("21:21:00", 1), { pos: 40, start: 10, h: line_hash(L("21:21:00", 1)), p: "pp" }]);
  assert.strictEqual(await m.update_redis_monitor_line("u.dat", L("21:21:00", 2), 80, 41, { line: "old", mark: null }, "pp"), "changed");
  const now = { line: L("21:21:00", 1), mark: R.store.get(`${KEY("u.dat")}.pos`) };
  assert.strictEqual(await m.update_redis_monitor_line("u.dat", L("21:21:00", 2), null, null, now, "pp"), "failed");
  assert.strictEqual(await m.update_redis_monitor_line("u.dat", L("21:21:00", 2), 80, 41, now, null), "failed");
  assert.strictEqual(R.store.get(KEY("u.dat")), L("21:21:00", 1));
});

// 2026-12-31, prod: every night the device rewrites each monitor file without its oldest day (a 6-line header, then a
// rolling window of readings), so the prefix hash failed daily and the whole file was replayed (~1.1 M duplicate
// readings a day). The mark now also carries its tail (the last 16 complete lines up to pos); a rewritten file
// resumes after the tail's first copy.
const HEADER = ["System Reference Number  : 00000", "Hospital name            : TEST", "SW Release               : 0.0", "Filename                 : X", "Date                     : 30-Dec-2026", "------------------------------"];
const D = (day, i) => `2026-12-${String(day).padStart(2, "0")}${T}${String(10 + (i % 14)).padStart(2, "0")}:00:${String(i % 60).padStart(2, "0")}${T}0${T}${day * 100 + i}`;
const day_lines = (day, n) => Array.from({ length: n }, (_, i) => D(day, i));
const ckpt = (f, r) => mon().update_redis_monitor_line(f, r.line, r.pos, r.start, r.expect, r.prefix, r.tail);
async function first_read(name, text) {
  R = fake_redis();
  const p = file(name, text);
  const r = await mon().get_monitor_delta(p, await cache(name), name);
  r.expect = (await cache(name)).expect;
  assert.strictEqual(await ckpt(name, r), "ok");
  return p;
}

test("trimmed nightly: the oldest day dropped (header kept or changed): the read resumes after the last read lines", async () => {
  for (const header of [HEADER, [...HEADER.slice(0, 4), "Date                     : 31-Dec-2026", HEADER[5]]]) {
    const p = await first_read("trim.dat", lines([...HEADER, ...day_lines(28, 30), ...day_lines(29, 30), ...day_lines(30, 30)]));
    const m = stored_mark("trim.dat");
    assert.ok(/^[0-9a-f]{32}$/.test(m.w) && m.wn > 0, "the mark carries its tail");
    file("trim.dat", lines([...header, ...day_lines(29, 30), ...day_lines(30, 30), ...day_lines(31, 5)]));
    logs.length = 0;
    const r = await mon().get_monitor_delta(p, await cache("trim.dat"), "trim.dat");
    assert.deepStrictEqual([r.mode, r.mark_failed, body(r)], ["moved", false, day_lines(31, 5)]);
    assert.ok(logs.some((l) => /File rewritten/.test(l.note.message || "")) && !logs.some((l) => l.type === W));
    r.expect = (await cache("trim.dat")).expect;
    assert.strictEqual(await ckpt("trim.dat", r), "ok");
    fs.appendFileSync(p, lines(day_lines(31, 7).slice(5)));
    const n = await mon().get_monitor_delta(p, await cache("trim.dat"), "trim.dat");
    assert.deepStrictEqual([n.mode, body(n)], ["mark", day_lines(31, 7).slice(5)], "the replaced mark holds again");
  }
});

test("trimmed nightly: no new lines yet, then appended: nothing skipped, nothing re-read", async () => {
  const p = await first_read("trim2.dat", lines([...HEADER, ...day_lines(28, 20), ...day_lines(29, 20)]));
  file("trim2.dat", lines([...HEADER, ...day_lines(29, 20)]));
  assert.strictEqual(await mon().get_monitor_delta(p, await cache("trim2.dat"), "trim2.dat"), null, "the moved read has nothing new");
  fs.appendFileSync(p, lines(day_lines(30, 3)));
  const r = await mon().get_monitor_delta(p, await cache("trim2.dat"), "trim2.dat");
  assert.deepStrictEqual([r.mode, body(r)], ["moved", day_lines(30, 3)]);
});

test("trimmed into the tail, a tail line changed, or a mark without a tail: the whole file (duplicates, never a skip)", async () => {
  // only 10 of the 16 tail lines left
  let p = await first_read("t3.dat", lines([...HEADER, ...day_lines(28, 30)]));
  file("t3.dat", lines([...HEADER, ...day_lines(28, 30).slice(20), ...day_lines(29, 2)]));
  let r = await mon().get_monitor_delta(p, await cache("t3.dat"), "t3.dat");
  assert.deepStrictEqual([r.mode, r.mark_failed, body(r).length], ["lost", true, HEADER.length + 12]);
  // a reading inside the tail rewritten (same length)
  p = await first_read("t4.dat", lines([...HEADER, ...day_lines(28, 30)]));
  const changed = day_lines(28, 30); changed[25] = changed[25].slice(0, -1) + (changed[25].endsWith("9") ? "8" : "9");
  file("t4.dat", lines([...HEADER, ...changed, ...day_lines(29, 2)]));
  r = await mon().get_monitor_delta(p, await cache("t4.dat"), "t4.dat");
  assert.deepStrictEqual([r.mode, body(r).length], ["lost", HEADER.length + 32]);
  // a mark written before the tail existed
  p = await first_read("t5.dat", lines([...HEADER, ...day_lines(28, 30)]));
  const old = stored_mark("t5.dat"); delete old.w; delete old.wn;
  R.store.set(`${KEY("t5.dat")}.pos`, JSON.stringify(old));
  file("t5.dat", lines([...HEADER, ...day_lines(28, 30).slice(1), ...day_lines(29, 2)]));
  r = await mon().get_monitor_delta(p, await cache("t5.dat"), "t5.dat");
  assert.deepStrictEqual([r.mode, body(r).length], ["lost", HEADER.length + 31]);
});

test("the tail twice in the file: the read starts after the FIRST copy (re-reads, never skips)", async () => {
  const block = day_lines(28, 20);
  const p = await first_read("t6.dat", lines([...HEADER, ...block]));
  file("t6.dat", lines([...HEADER.slice(1), ...block, ...day_lines(29, 3), ...block, ...day_lines(29, 4).slice(3)]));
  const r = await mon().get_monitor_delta(p, await cache("t6.dat"), "t6.dat");
  assert.deepStrictEqual([r.mode, body(r)], ["moved", [...day_lines(29, 3), ...block, day_lines(29, 4)[3]]]);
});

test("tail_of: the last 16 lines, from the file start in a short file; 64 KiB cap; a line longer than the cap alone", () => {
  const { tail_of, find_tail, prefix_hash: ph } = require("../monitor_read");
  const buf = Buffer.from(lines(day_lines(28, 40)));
  const last_start = buf.lastIndexOf(0x0a, buf.length - 2) + 1;
  const t = tail_of(buf, last_start, buf.length);
  assert.strictEqual(buf.subarray(buf.length - t.wn).toString(), lines(day_lines(28, 40).slice(24)));
  assert.strictEqual(t.w, ph(buf.subarray(buf.length - t.wn)));
  assert.strictEqual(find_tail(buf, day_lines(28, 40)[39], t.w, t.wn), buf.length);
  const short = Buffer.from(lines(day_lines(28, 5)));
  assert.strictEqual(tail_of(short, short.lastIndexOf(0x0a, short.length - 2) + 1, short.length).wn, short.length, "fewer than 16 lines: from the start of the file");
  const wide = Buffer.from(lines(Array.from({ length: 20 }, (_, i) => `${D(28, i)}${T}${"x".repeat(5000)}`)));
  const tw = tail_of(wide, wide.lastIndexOf(0x0a, wide.length - 2) + 1, wide.length);
  assert.ok(tw.wn <= 64 * 1024 && wide[wide.length - tw.wn - 1] === 0x0a, "capped at 64 KiB, on a line start");
  const huge = Buffer.from(lines([D(28, 1), `${D(28, 2)}${T}${"y".repeat(70000)}`]));
  assert.strictEqual(tail_of(huge, huge.indexOf(0x0a) + 1, huge.length).wn, huge.length - huge.indexOf(0x0a) - 1, "one line longer than the cap: that line");
  // tail review P3-1 (Codex's inputs): lines that fit the 64 KiB exactly are included
  const fit = Buffer.concat([Buffer.from("a\n"), Buffer.from("b".repeat(65509) + "\n"), Buffer.from("c".repeat(25) + "\n")]);
  assert.strictEqual(tail_of(fit, 65512, 65538).wn, 65536);
  const sixteen = Buffer.concat([Buffer.from("a\n"), ...Array.from({ length: 16 }, (_, i) => Buffer.from(String(i % 10).repeat(4095) + "\n"))]);
  const ts = tail_of(sixteen, sixteen.length - 4096, sixteen.length);
  assert.strictEqual(ts.wn, 16 * 4096, "16 lines, not 15");
});

// tail review P2-1: a trim between the check and the read of the new bytes could put an unread row into the next
// tail. The reader now reads the file once; a file that shrinks during that read is read again, then left for the
// next run if it shrinks again.
test("tail review P2-1: a file rewritten during the read: one consistent copy is used; shrinking twice: nothing read", async () => {
  const fsp = require("fs").promises;
  const orig = fsp.open;
  const D0 = `2026-12-27${T}21:00:00${T}0${T}1`;
  const R = (i) => `2026-12-28${T}21:00:${String(i).padStart(2, "0")}${T}0${T}${100 + i}`;
  const Rs = (a, b) => Array.from({ length: b - a + 1 }, (_, k) => R(a + k));
  for (const times of [1, 2]) {
    const p = await first_read("race.dat", lines([...HEADER, D0, ...Rs(1, 16)]));
    fs.appendFileSync(p, lines(Rs(17, 18)));
    let stats = 0;
    fsp.open = async (...a) => {
      const fh = await orig(...a);
      const st = fh.stat.bind(fh);
      fh.stat = async () => {
        stats++;
        // after each whole read (stat 2, 4): the device removes D0 in place, on the same open file
        if (stats % 2 === 0 && stats / 2 <= times) {
          const cur = fs.readFileSync(p).toString();
          fs.writeFileSync(p, cur.replace(D0 + "\n", "").replace(R(1) + "\n", times === 2 && stats === 4 ? "" : R(1) + "\n"));
        }
        return st();
      };
      return fh;
    };
    let r;
    try { r = await mon().get_monitor_delta(p, await cache("race.dat"), "race.dat"); } finally { fsp.open = orig; }
    if (times === 1) {
      assert.deepStrictEqual([r.mode, body(r)], ["moved", Rs(17, 18)], "the second, consistent copy: R17 and R18 read");
      r.expect = (await cache("race.dat")).expect;
      assert.strictEqual(await ckpt("race.dat", r), "ok");
      fs.appendFileSync(p, lines([R(19)]));
      const n = await mon().get_monitor_delta(p, await cache("race.dat"), "race.dat");
      assert.deepStrictEqual([n.mode, body(n)], ["mark", [R(19)]]);
    } else {
      assert.strictEqual(r, null, "shrinking during both reads: nothing read this run");
      fs.appendFileSync(p, lines([R(19)]));
      const n = await mon().get_monitor_delta(p, await cache("race.dat"), "race.dat");
      // the second rewrite also removed R1, part of the old tail: the whole file, R17 on included (nothing skipped)
      assert.deepStrictEqual([n.mode, body(n).slice(-3)], ["lost", [...Rs(17, 18), R(19)]], "the next run reads R17 on");
    }
  }
});

test("tail review P3-2 / P3-3: one rule for a tail (covers the line, within the file, 64 KiB unless the line alone); the wrapper refuses a partial tail", async () => {
  const { tail_ok } = require("../monitor_read");
  const W32 = "f".repeat(32);
  const ok = (pos, start, wn) => tail_ok({ pos, start, w: W32, wn });
  assert.deepStrictEqual([ok(25, 0, 25), ok(25, 0, 24), ok(100, 76, 100), ok(100, 76, 101), ok(65537, 65513, 65537), ok(70000, 0, 70000), ok(70100, 100, 70000), ok(70100, 100, 65536)],
    [true, false, true, false, false, true, true, false]);
  // a stored mark whose tail is shorter than its line: the tail is dropped, so a failed prefix replays (Codex's input)
  R = fake_redis();
  const p = file("short_tail.dat", lines(["2026-12-28\t21:00:00\t0\t9", L("21:21:00", 1), L("21:21:01", 2)]));
  R.store.set(KEY("short_tail.dat"), L("21:21:00", 1));
  R.store.set(`${KEY("short_tail.dat")}.pos`, JSON.stringify({ pos: 25, start: 0, h: line_hash(L("21:21:00", 1)), p: "x".repeat(32), w: W32, wn: 24 }));
  const c = await cache("short_tail.dat");
  assert.strictEqual(c.mark.w, undefined, "the malformed tail is not kept");
  const r = await mon().get_monitor_delta(p, c, "short_tail.dat");
  assert.deepStrictEqual([r.mode, body(r).length], ["lost", 3]);
  // the wrapper: no tail is fine; a partial or malformed one writes nothing
  R = fake_redis();
  const m = mon();
  for (const bad of [{ w: W32 }, { wn: 24 }, { w: "xyz", wn: 24 }, { w: W32, wn: 5 }, {}]) {
    assert.strictEqual(await m.update_redis_monitor_line("w.dat", L("21:21:00", 1), 24, 0, { line: null, mark: null }, "pp", bad), "failed", JSON.stringify(bad));
  }
  assert.strictEqual(R.store.size, 0);
  assert.strictEqual(await m.update_redis_monitor_line("w.dat", L("21:21:00", 1), 24, 0, { line: null, mark: null }, "pp", null), "ok");
});
