"use strict";
// Monitor reads by byte position (data_acquisition/monitor_read.js; Codex MRI round 4 P1.1, P2.7; round 5 P2-1, P2-2,
// P2-4; round 6 P2-2 to P2-5). Real files in a temp folder; the REAL Redis helper over an in-memory client (fake_redis:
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
const legacy_of = (line) => ({ anchor: line.match(/\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}/)[0], line, mark: null, mark_state: "none" });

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

test("no mark: the boundary is a complete line (an open line holding the cached text or time is not one)", async () => {
  const p = file("open_legacy.dat", lines([L("21:20:00", 0), L("21:21:00", 1)]) + L("21:21:00", 2).slice(0, -1));
  const r = await read_monitor(p, legacy_of(L("21:21:00", 1)));
  assert.deepStrictEqual([r.mode, r.text], ["line", ""]);
  assert.strictEqual(r.verified.line, L("21:21:00", 1));
  fs.appendFileSync(p, "2\n");
  assert.deepStrictEqual(body(await read_monitor(p, { ...legacy_of(L("21:21:00", 1)), mark: { pos: r.verified.pos, start: r.verified.start }, mark_state: "valid" })), [L("21:21:00", 2)]);
  // the cached text absent: the last COMPLETE line holding the time
  const q = file("open_legacy2.dat", lines([L("21:20:00", 0), L("21:21:00", 5)]) + L("21:21:00", 2).slice(0, -1));
  const a = await read_monitor(q, legacy_of(L("21:21:00", 1)));
  assert.deepStrictEqual([a.mode, a.verified.line, a.text], ["anchor", L("21:21:00", 5), ""]);
});

test("a truncated file that ends in the cached text without its newline: the mark is refused", async () => {
  const p = file("trunc.dat", lines([L("21:19:00", 0), L("21:20:00", 1), L("21:21:00", 2)]));
  const c = cache_of(await read_monitor(p, null));
  file("trunc.dat", `${L("21:20:30", 7)}\n${L("21:21:00", 2)}`);
  const r = await read_monitor(p, c);
  assert.deepStrictEqual([r.mode, r.mark_failed, body(r)], ["lost", true, [L("21:20:30", 7)]]);
});

test("round 6 P2-4: no mark (the old reader's cache): after the FIRST equal line, else the last line holding the time", async () => {
  // the cached line equal (spaces trimmed) twice: after the first; a re-read at worst
  const p = file("legacy.dat", lines([L("21:21:00", 1), L("21:20:00", 0), L("21:21:00", 1) + "  ", L("21:22:00", 3)]));
  const r = await read_monitor(p, legacy_of(L("21:21:00", 1)));
  assert.deepStrictEqual([r.mode, r.mark_failed, body(r)], ["line", false, [L("21:20:00", 0), L("21:21:00", 1) + "  ", L("21:22:00", 3)]]);
  assert.strictEqual(fs.readFileSync(p).subarray(r.verified.start, r.verified.pos).toString(), L("21:21:00", 1) + "\n");
  // A then B at the same time (Codex round 6): the last time match is B; the cached A is found, so B is read
  const q = file("legacy2.dat", lines([L("21:21:00", 1), L("21:21:00", 2)]));
  const b = await read_monitor(q, legacy_of(L("21:21:00", 1)));
  assert.deepStrictEqual([b.mode, body(b), b.verified.line], ["line", [L("21:21:00", 2)], L("21:21:00", 1)]);
  // the cached line not in the file: the old reader's boundary, verified as THAT line (stored, so the time is used once)
  const t = file("legacy3.dat", lines([L("21:21:00", 2), L("21:21:00", 3), L("21:22:00", 4)]));
  const c = await read_monitor(t, legacy_of(L("21:21:00", 1)));
  assert.deepStrictEqual([c.mode, body(c), c.verified.line], ["anchor", [L("21:22:00", 4)], L("21:21:00", 3)]);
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

test("round 5 P2-2 / round 6 P2-4: an idle cutover stores the boundary (conditionally), so the next same-time reading is read", async () => {
  R = fake_redis();
  const p = file("idle.dat", lines([L("21:20:00", 0), L("21:21:00", 1)]));
  R.store.set(KEY("idle.dat"), L("21:21:00", 1)); // the old reader's value: a line, no mark
  assert.strictEqual(await mon().get_monitor_delta(p, await cache("idle.dat"), "idle.dat"), null, "nothing new");
  assert.strictEqual(stored_mark("idle.dat").h, line_hash(L("21:21:00", 1)));
  fs.appendFileSync(p, lines([L("21:21:00", 2), L("21:21:01", 3)]));
  const r = await mon().get_monitor_delta(p, await cache("idle.dat"), "idle.dat");
  assert.deepStrictEqual([r.mode, body(r)], ["mark", [L("21:21:00", 2), L("21:21:01", 3)]]);
  // the boundary is not the cached line (the line is gone; the time is matched): that line and its mark are stored
  const q = file("idle2.dat", lines([L("21:21:00", 2), L("21:21:00", 3)]));
  R.store.set(KEY("idle2.dat"), L("21:21:00", 1));
  assert.strictEqual(await mon().get_monitor_delta(q, await cache("idle2.dat"), "idle2.dat"), null);
  assert.deepStrictEqual([R.store.get(KEY("idle2.dat")), stored_mark("idle2.dat").h], [L("21:21:00", 3), line_hash(L("21:21:00", 3))]);
  fs.appendFileSync(q, lines([L("21:21:00", 4), L("21:21:01", 5)]));
  assert.deepStrictEqual(body(await mon().get_monitor_delta(q, await cache("idle2.dat"), "idle2.dat")), [L("21:21:00", 4), L("21:21:01", 5)]);
});

test("round 6 P2-4: a failed idle checkpoint is not taken as one; the next read still finds the cached line, nothing skipped", async () => {
  R = fake_redis();
  const p = file("idlefail.dat", lines([L("21:21:00", 1)]));
  R.store.set(KEY("idlefail.dat"), L("21:21:00", 1));
  R.hooks.fail_eval = 1;
  logs.length = 0;
  assert.strictEqual(await mon().get_monitor_delta(p, await cache("idlefail.dat"), "idlefail.dat"), null);
  assert.ok(!R.store.has(`${KEY("idlefail.dat")}.pos`));
  assert.ok(logs.some((l) => l.type === W && /Idle checkpoint not written/.test(l.note.message) && l.note.result === "failed"));
  fs.appendFileSync(p, lines([L("21:21:00", 7), L("21:21:01", 8)]));
  const r = await mon().get_monitor_delta(p, await cache("idlefail.dat"), "idlefail.dat");
  assert.deepStrictEqual([r.mode, body(r)], ["line", [L("21:21:00", 7), L("21:21:01", 8)]]);
});

test("round 6 P2-3: a late idle writer does not replace a newer checkpoint", async () => {
  R = fake_redis();
  const p = file("late.dat", lines([L("21:21:00", 1)]));
  R.store.set(KEY("late.dat"), L("21:21:00", 1));
  const seen = await cache("late.dat"); // the idle capture reads A, then pauses before its write
  fs.appendFileSync(p, lines([L("21:21:00", 2)]));
  const B = await read_monitor(p, seen); // another capture stores B and its mark first
  R.hooks.before_eval = async () => {
    R.store.set(KEY("late.dat"), B.line);
    R.store.set(`${KEY("late.dat")}.pos`, JSON.stringify({ pos: B.pos, start: B.start, h: line_hash(B.line) }));
  };
  // the paused capture resumes with the file as it saw it (A at the end): its boundary write must not land
  const p_idle = file("late_seen.dat", lines([L("21:21:00", 1)]));
  assert.strictEqual(await mon().get_monitor_delta(p_idle, seen, "late.dat"), null);
  assert.deepStrictEqual(stored_mark("late.dat"), { pos: B.pos, start: B.start, h: line_hash(B.line) });
  fs.appendFileSync(p, lines([L("21:21:00", 3), L("21:21:01", 4)]));
  const r = await mon().get_monitor_delta(p, await cache("late.dat"), "late.dat");
  assert.deepStrictEqual([r.mode, body(r)], ["mark", [L("21:21:00", 3), L("21:21:01", 4)]]);
});

test("round 6 P2-2: a failed mark on a file with nothing to read stores the reset mark: it cannot become usable again", async () => {
  R = fake_redis();
  // three equal-width rows; the third (A) cached with its mark
  const p = file("tr.dat", lines([L("21:21:00", 1), L("21:21:00", 2), L("21:21:00", 3)]));
  const first = await read_monitor(p, null);
  R.store.set(KEY("tr.dat"), first.line);
  R.store.set(`${KEY("tr.dat")}.pos`, JSON.stringify({ pos: first.pos, start: first.start, h: line_hash(first.line) }));
  file("tr.dat", ""); // truncated: the mark is past the end
  assert.strictEqual(await mon().get_monitor_delta(p, await cache("tr.dat"), "tr.dat"), null);
  assert.deepStrictEqual(stored_mark("tr.dat"), { pos: 0, start: 0, h: line_hash(first.line) });
  // rows of the same width again: the old position would hold the second A and skip X
  fs.appendFileSync(p, lines([L("21:21:00", 7), L("21:21:00", 3), L("21:21:01", 5)]));
  const r = await mon().get_monitor_delta(p, await cache("tr.dat"), "tr.dat");
  assert.deepStrictEqual([r.mode, body(r)], ["mark", [L("21:21:00", 7), L("21:21:00", 3), L("21:21:01", 5)]]);
});

test("Monitor: nothing new is null; a lost line reads the whole file with a W note; a failed mark reads it whole, noted", async () => {
  R = fake_redis();
  const m = mon();
  const p = file("mon.dat", lines([L("21:20:00", 1), L("21:21:00", 2)]));
  const first = await m.get_all_monitor_data(p);
  assert.strictEqual(await m.get_monitor_delta(p, cache_of(first), "mon.dat"), null);
  logs.length = 0;
  const lost = await m.get_monitor_delta(p, legacy_of(L("20:00:00", 0)), "mon.dat");
  assert.deepStrictEqual(body(lost), [L("21:20:00", 1), L("21:21:00", 2)]);
  assert.ok(logs.some((l) => l.type === W && /not found in the file/.test(l.note.message)));
  logs.length = 0;
  const moved = await m.get_monitor_delta(p, { ...legacy_of(L("21:20:00", 1)), mark: { pos: 3, start: 0 }, mark_state: "valid" }, "mon.dat");
  assert.deepStrictEqual(body(moved), [L("21:20:00", 1), L("21:21:00", 2)]);
  assert.ok(logs.some((l) => l.type === W && /position does not hold the cached line .*reading the whole file/.test(l.note.message)));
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
  assert.deepStrictEqual([(await cache("m.dat")).mark_state, (await cache("m.dat")).mark], ["none", null]);
  for (const bad of [{ pos: 40, start: 10, h: line_hash(L("21:21:00", 9)) }, { pos: 40, h: h1 }, { pos: 40, start: 50, h: h1 }, { pos: 40, start: 40, h: h1 },
    { pos: 40, start: 1.5, h: h1 }, { pos: 40, start: -1, h: h1 }, { pos: 0, start: 3, h: h1 }, "{", "null"]) {
    put(L("21:21:00", 1), bad);
    assert.deepStrictEqual([(await cache("m.dat")).mark_state, (await cache("m.dat")).mark], ["bad", null], JSON.stringify(bad));
  }
  put(null);
  assert.deepStrictEqual(await cache("m.dat"), { anchor: null, line: null, mark: null, mark_state: null, expect: { line: "", mark: "" } });
  put("no time here", { pos: 13, start: 0, h: line_hash("no time here") });
  assert.deepStrictEqual([(await cache("m.dat")).anchor, (await cache("m.dat")).mark_state], [null, "valid"]);
  R.mGet = async () => { throw new Error("down"); };
  assert.strictEqual(await cache("m.dat"), undefined);
  assert.strictEqual(await mon().get_redis_line({ file_name: "m.dat" }), undefined);
  R = fake_redis();
});

test("update_redis_monitor_line: { pos, start, h } with the line, conditional on expect; no valid bytes writes nothing", async () => {
  R = fake_redis();
  R.store.set(KEY("u.dat"), "old");
  const m = mon();
  assert.strictEqual(await m.update_redis_monitor_line("u.dat", L("21:21:00", 1), 40, 10, { line: "old", mark: "" }), "ok");
  assert.deepStrictEqual([R.store.get(KEY("u.dat")), stored_mark("u.dat")], [L("21:21:00", 1), { pos: 40, start: 10, h: line_hash(L("21:21:00", 1)) }]);
  assert.strictEqual(await m.update_redis_monitor_line("u.dat", L("21:21:00", 2), 80, 41, { line: "old", mark: "" }), "changed");
  assert.strictEqual(await m.update_redis_monitor_line("u.dat", L("21:21:00", 2), null, null, { line: L("21:21:00", 1), mark: R.store.get(`${KEY("u.dat")}.pos`) }), "failed");
  assert.strictEqual(R.store.get(KEY("u.dat")), L("21:21:00", 1));
});
