"use strict";
// Monitor reads by byte position (data_acquisition/monitor_read.js; Codex MRI round 4 P1.1, P2.7; round 5 P2-1, P2-2,
// P2-4; round 6 P2-2 to P2-5; round 7 P2-1, P2-2, P3-1, P3-3). Real files in a temp folder; the REAL Redis helper over an in-memory client (fake_redis:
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

const { read_monitor, line_hash } = require("../monitor_read");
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
const cache_of = (r) => ({ anchor: r.line.match(/\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}/)[0], line: r.line, mark: { pos: r.pos, start: r.start }, mark_state: "valid" });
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
  // the reset mark {0, 0}: read from the start
  r = await read_monitor(p, { ...c, mark: { pos: 0, start: 0 } });
  assert.deepStrictEqual([r.mode, r.mark_failed, body(r).length], ["mark", false, 3]);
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

test("no mark: from the first complete line at or after the cached time (an open line waits)", async () => {
  const p = file("open_legacy.dat", lines([L("21:20:00", 0), L("21:21:00", 1)]) + L("21:21:00", 2).slice(0, -1));
  const r = await read_monitor(p, legacy_of(L("21:21:00", 1)));
  assert.deepStrictEqual([r.mode, body(r)], ["since", [L("21:21:00", 1)]], "the cached reading once more; the open line waits");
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

test("round 7 P2-2: no mark (the old reader's cache): every reading at or after the cached time, never a line or time match", async () => {
  const run = async (name, arr, cached = L("21:21:00", 1)) => read_monitor(file(name, lines(arr)), legacy_of(cached));
  // rotated: X at T, another copy of A at T, Y: the first equal line was the new A, and X was skipped
  let r = await run("lg1.dat", [L("21:20:00", 0), L("21:21:00", 7), L("21:21:00", 1), L("21:21:01", 3)]);
  assert.deepStrictEqual([r.mode, body(r)], ["since", [L("21:21:00", 7), L("21:21:00", 1), L("21:21:01", 3)]]);
  // only X at T: read, not taken as consumed
  r = await run("lg2.dat", [L("21:21:00", 7)]);
  assert.deepStrictEqual(body(r), [L("21:21:00", 7)]);
  // the old reader cached a provisional 1, completed to 15 at the same time: 15 is read
  r = await run("lg3.dat", [L("21:20:00", 0), L("21:21:00", 15)]);
  assert.deepStrictEqual(body(r), [L("21:21:00", 15)]);
  // everything after the first line at or after the time, even an older one after it
  r = await run("lg4.dat", [L("21:20:00", 0), L("21:22:00", 4), L("21:19:00", 9)]);
  assert.deepStrictEqual(body(r), [L("21:22:00", 4), L("21:19:00", 9)]);
  // nothing at or after the time: nothing to read
  r = await run("lg5.dat", [L("21:19:00", 0), L("21:20:00", 1)]);
  assert.deepStrictEqual([r.mode, r.text], ["since", ""]);
  // the cached line has no device time: the whole file
  r = await run("lg6.dat", [L("21:19:00", 0), L("21:22:00", 1)], "no time here");
  assert.deepStrictEqual([r.mode, body(r).length], ["lost", 2]);
  // the dd-MON-yyyy form: compared within its own kind; another kind counts as after (read)
  r = await run("lg7.dat", ["21-OCT-2024 13:05:00\t0\t1", "21-OCT-2024 13:05:01\t0\t2"], "21-OCT-2024 13:05:01\t0\t2");
  assert.deepStrictEqual(body(r), ["21-OCT-2024 13:05:01\t0\t2"]);
  r = await run("lg8.dat", ["21-OCT-2024 13:05:00\t0\t1", L("21:22:00", 1)], "21-OCT-2024 14:00:00\t0\t2");
  assert.deepStrictEqual(body(r), [L("21:22:00", 1)]);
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
const checkpoint = (f, r) => mon().update_redis_monitor_line(f, r.line, r.pos, r.start, r.expect);

test("round 7 P2-2: the cutover reads from the cached time, writes nothing until the rows are stored, then marks", async () => {
  R = fake_redis();
  const p = file("cut.dat", lines([L("21:20:00", 0), L("21:21:00", 1)]));
  R.store.set(KEY("cut.dat"), L("21:21:00", 1)); // the old reader's value: a line, no mark
  const r = await mon().get_monitor_delta(p, await cache("cut.dat"), "cut.dat");
  assert.deepStrictEqual([r.mode, body(r)], ["since", [L("21:21:00", 1)]]);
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
  assert.deepStrictEqual(body(await mon().get_monitor_delta(p, await cache("cut.dat"), "cut.dat")), [L("21:21:00", 1), L("21:21:00", 2), L("21:21:01", 3)]);
});

test("round 7 P2-1: a failed mark is reset BEFORE anything is parsed, so a zero-row or failed capture cannot revive it", async () => {
  R = fake_redis();
  // B, B, A with A marked in slot three
  const p = file("rv.dat", lines([L("21:21:00", 2), L("21:21:00", 2), L("21:21:00", 1)]));
  const first = await read_monitor(p, null);
  R.store.set(KEY("rv.dat"), first.line);
  R.store.set(`${KEY("rv.dat")}.pos`, JSON.stringify({ pos: first.pos, start: first.start, h: line_hash(first.line) }));
  // truncated to one unparseable header row as wide as a reading
  file("rv.dat", lines(["x".repeat(L("21:21:00", 1).length)]));
  const r = await mon().get_monitor_delta(p, await cache("rv.dat"), "rv.dat");
  assert.deepStrictEqual([r.mode, r.mark_failed], ["lost", true]);
  assert.deepStrictEqual(stored_mark("rv.dat"), { pos: 0, start: 0, h: line_hash(first.line) }, "reset before parsing");
  assert.deepStrictEqual(r.expect, { line: first.line, mark: JSON.stringify({ pos: 0, start: 0, h: line_hash(first.line) }) }, "the checkpoint expects the reset pair");
  // the job parses no row and writes no checkpoint. X, A, Y appended: the old slot-three position would hold the new A
  fs.appendFileSync(p, lines([L("21:21:00", 7), L("21:21:00", 1), L("21:21:01", 3)]));
  const n = await mon().get_monitor_delta(p, await cache("rv.dat"), "rv.dat");
  assert.deepStrictEqual([n.mode, body(n).slice(1)], ["mark", [L("21:21:00", 7), L("21:21:00", 1), L("21:21:01", 3)]]);
});

test("round 7 P2-1: a reset that is not written (failed, or the cache changed) skips the file this run, logged; nothing read", async () => {
  for (const how of ["failed", "changed"]) {
    R = fake_redis();
    const p = file("rs.dat", lines([L("21:21:00", 1), L("21:21:00", 2)]));
    R.store.set(KEY("rs.dat"), L("21:21:00", 1));
    R.store.set(`${KEY("rs.dat")}.pos`, JSON.stringify({ pos: 10 ** 6, start: 10 ** 6 - 30, h: line_hash(L("21:21:00", 1)) }));
    const before = R.store.get(`${KEY("rs.dat")}.pos`);
    const c = await cache("rs.dat");
    if (how === "failed") R.hooks.fail_eval = 1;
    else R.hooks.before_eval = async () => R.store.set(KEY("rs.dat"), L("21:21:00", 9));
    logs.length = 0;
    assert.strictEqual(await mon().get_monitor_delta(p, c, "rs.dat"), false, how);
    assert.strictEqual(R.store.get(`${KEY("rs.dat")}.pos`), before);
    assert.ok(logs.some((l) => l.type === W && /could not be reset/.test(l.note.message) && l.note.result === how));
  }
});

test("Monitor: nothing new is null; no time in an unmarked line reads the whole file, noted; a failed mark is reset, noted", async () => {
  R = fake_redis();
  const m = mon();
  const p = file("mon.dat", lines([L("21:20:00", 1), L("21:21:00", 2)]));
  const first = await m.get_all_monitor_data(p);
  assert.strictEqual(await m.get_monitor_delta(p, cache_of(first), "mon.dat"), null);
  logs.length = 0;
  const lost = await m.get_monitor_delta(p, legacy_of("no time"), "mon.dat");
  assert.deepStrictEqual(body(lost), [L("21:20:00", 1), L("21:21:00", 2)]);
  assert.ok(logs.some((l) => l.type === W && /No usable time/.test(l.note.message)));
  logs.length = 0;
  R.store.set(KEY("mon.dat"), L("21:20:00", 1));
  const moved = await m.get_monitor_delta(p, { ...legacy_of(L("21:20:00", 1)), mark: { pos: 3, start: 0 }, mark_state: "valid" }, "mon.dat");
  assert.deepStrictEqual(body(moved), [L("21:20:00", 1), L("21:21:00", 2)]);
  assert.ok(logs.some((l) => l.type === W && /position does not hold the cached line .*resetting it and reading the whole file/.test(l.note.message)));
  assert.ok(!JSON.stringify(logs).includes(`${T}0${T}`), "a note carries a device line");
  // a whole read (nothing cached) of a file whose only line is still open: null, not an empty read (round 6 P2-1)
  assert.strictEqual(await m.get_monitor_delta(file("open.dat", L("21:21:00", 1)), await cache("open.dat"), "open.dat"), null);
});

test("get_redis_line: one MGET; mark_state valid / none / bad; the reset mark is valid; nothing cached is line null", async () => {
  R = fake_redis();
  const put = (line, mark) => { R.store.clear(); if (line !== null) R.store.set(KEY("m.dat"), line); if (mark !== undefined) R.store.set(`${KEY("m.dat")}.pos`, typeof mark === "string" ? mark : JSON.stringify(mark)); };
  const h1 = line_hash(L("21:21:00", 1));
  put(L("21:21:00", 1) + "\r", { pos: 40, start: 10, h: h1 });
  const g = await cache("m.dat");
  assert.deepStrictEqual(g, { anchor: A("21:21:00"), line: L("21:21:00", 1), mark: { pos: 40, start: 10 }, mark_state: "valid",
    expect: { line: L("21:21:00", 1) + "\r", mark: JSON.stringify({ pos: 40, start: 10, h: h1 }) } });
  put(L("21:21:00", 1), { pos: 0, start: 0, h: h1 });
  assert.deepStrictEqual([(await cache("m.dat")).mark_state, (await cache("m.dat")).mark], ["valid", { pos: 0, start: 0 }]);
  put(L("21:21:00", 1));
  assert.deepStrictEqual([(await cache("m.dat")).mark_state, (await cache("m.dat")).mark, (await cache("m.dat")).expect], ["none", null, { line: L("21:21:00", 1), mark: null }]);
  for (const bad of [{ pos: 40, start: 10, h: line_hash(L("21:21:00", 9)) }, { pos: 40, h: h1 }, { pos: 40, start: 50, h: h1 }, { pos: 40, start: 40, h: h1 },
    { pos: 40, start: 1.5, h: h1 }, { pos: 40, start: -1, h: h1 }, { pos: 0, start: 3, h: h1 }, "{", "null", ""]) {
    put(L("21:21:00", 1), bad);
    assert.deepStrictEqual([(await cache("m.dat")).mark_state, (await cache("m.dat")).mark], ["bad", null], JSON.stringify(bad));
  }
  put(null);
  assert.deepStrictEqual(await cache("m.dat"), { anchor: null, line: null, mark: null, mark_state: null, expect: { line: null, mark: null } });
  // a valid (reset) mark on a line with no device time: the anchor-only form is null, not a throw (round 7 P3-3)
  put("no time here", { pos: 0, start: 0, h: line_hash("no time here") });
  assert.deepStrictEqual([(await cache("m.dat")).anchor, (await cache("m.dat")).mark_state], [null, "valid"]);
  assert.strictEqual(await mon().get_redis_line({ file_name: "m.dat" }), null);
  R.mGet = async () => { throw new Error("down"); };
  assert.strictEqual(await cache("m.dat"), undefined);
  assert.strictEqual(await mon().get_redis_line({ file_name: "m.dat" }), undefined);
  R = fake_redis();
});

test("update_redis_monitor_line: { pos, start, h } with the line, conditional on expect; no valid bytes writes nothing", async () => {
  R = fake_redis();
  R.store.set(KEY("u.dat"), "old");
  const m = mon();
  assert.strictEqual(await m.update_redis_monitor_line("u.dat", L("21:21:00", 1), 40, 10, { line: "old", mark: null }), "ok");
  assert.deepStrictEqual([R.store.get(KEY("u.dat")), stored_mark("u.dat")], [L("21:21:00", 1), { pos: 40, start: 10, h: line_hash(L("21:21:00", 1)) }]);
  assert.strictEqual(await m.update_redis_monitor_line("u.dat", L("21:21:00", 2), 80, 41, { line: "old", mark: null }), "changed");
  assert.strictEqual(await m.update_redis_monitor_line("u.dat", L("21:21:00", 2), null, null, { line: L("21:21:00", 1), mark: R.store.get(`${KEY("u.dat")}.pos`) }), "failed");
  assert.strictEqual(R.store.get(KEY("u.dat")), L("21:21:00", 1));
});
