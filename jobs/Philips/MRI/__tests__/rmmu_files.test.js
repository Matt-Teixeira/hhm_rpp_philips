"use strict";
// PLAN-PHILIPS-MRI-INSIGHTS.md §7 (MRI-1b) and Codex MRI-1-2 P1.1 / P2.12 / P3.2: the RMMU short / long / magnet
// parsers (rmmu_files.js). Only confirmed bad input is passed (empty, no record match, every record undated); any
// operational failure (read, date helper, mapping, insert, cache write) stops the loop with the cache on the last
// stored file. Notes are fresh objects with no header values or error text.
// The database, the mapper wrapper, the date helper and the System object are stubbed; nothing connects anywhere.
const test = require("node:test");
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const root = path.join(__dirname, "..", "..", "..", "..");
function stub(rel, exports) {
  const id = require.resolve(path.join(root, rel));
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
const MARK = "SYNTHETIC_MARKER_VALUE";
const inserts = [];
const fail = { insert: null, read: null, map: null, date: null, cache: null, grow: null, empty: null, swap: null };
// file names whose step fails. grow: appended to while read. empty: truncated to 0 bytes before the read, mtime kept
// (Codex MRI round 3 P2.4). swap: replaced by another file of the same size and mtime before the read (a new inode).
let current_file = null;
stub("utils/db/pg-pool.js", { any: async (q) => {
  if (current_file === fail.insert) throw Object.assign(new Error(`invalid input syntax for type integer: "${MARK}"`), { code: "22P02" });
  inserts.push({ file: current_file, rows: (q.match(/\),\(/g) || []).length + 1, query: q }); return [];
} });
const realMap = require(path.join(root, "persist/map-data-to-schema.js"));
stub("persist/map-data-to-schema.js", (rows, schema) => { if (current_file === fail.map) throw new Error(`map ${MARK}`); return realMap(rows, schema); });
// month 13 = a garbled record: no device time
stub("processing/date_processing/generateDateTimes.js", async (job, sys, table, date) => {
  if (current_file === fail.date) throw new Error(`date ${MARK}`);
  return /-13-/.test(date) ? null : new Date(`${date.replace(/-(\d)(?=-|$)/g, "-0$1")}T00:00:00Z`);
});

const { files_after, MAX_FILES_PER_CAPTURE } = require("../rmmu_files");
const magnet = require("../rmmu_magnet");
const long = require("../rmmu_long_cryogenic");
const short = require("../rmmu_short_cryogenic");

const HEADER = `System ref:1234\nHospital name:${MARK}_SITE\nSerial magnet:${MARK}_MAG\nSerial meu:${MARK}_MEU\n`;
const mrec = (n, mo = 12) => `${n},2026,${mo},0${(n % 9) + 1},10,11,12,13,05,1,FLD_ON\n`;
const lrec = (n, mo = 12) => `${n},2026,${mo},0${(n % 9) + 1},10,11,12,13,1,2,3,4,5,6,7,8,9,10,N,N,N,N,N,11,12\n`;
const srec = (n, mo = 12) => `${n},2026,${mo},0${(n % 9) + 1},10,11,12,13,2,3,4,5,6,7,8,9,10,N,N,N,N,N,11,12\n`;

// The logger keeps REFERENCES (as utils/logger/log.js does until it serialises); tests read the notes afterwards.
function system(dir, kind, files, cached = null) {
  const events = [], cache = [];
  const parsers = { magnet: ["rmmu_magnet_re", "rmmu_meta_data"], long: ["rmmu_long_re", "rmmu_meta_data"], short: ["rmmu_short_re", "rmmu_meta_data"] }[kind];
  return {
    events, cache, job_id: "job", sme: "SME00000", run_log: "run", I: "I", W: "W", E: "E", cal: "cal", det: "det", cat: "cat",
    sysConfigData: { id: "SME00000", debian_server_path: dir, time_zone_id: "America/New_York" },
    file_config: { parsers, pg_tables: ["t"] },
    directory_path: dir, files_in_dir: files.slice(), last_file_parsed: undefined,
    async addLogEvent(type, run_log, fn, tag, note, err) { events.push({ type, note, err }); },
    async get_directory_files() {}, async get_last_file_parsed() { this.last_file_parsed = cached; },
    async cache_last_file_name(file) { if (file === fail.cache) return false; cache.push(file); return true; },
  };
}
const notes = (S) => S.events.map((e) => e.note);
const serialised = (S) => JSON.stringify(S.events.map((e) => ({ type: e.type, note: e.note, err_msg: e.err && (e.err.stack ? e.err.stack : e.err) })));
// Files settled an hour ago (SETTLE_MS); `fresh` names keep their just-written time.
function files(spec, fresh = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmr-rmmu-"));
  const old = new Date(Date.now() - 3600e3);
  for (const [name, body] of spec) {
    fs.writeFileSync(path.join(dir, name), body);
    if (!fresh.includes(name)) fs.utimesSync(path.join(dir, name), old, old);
  }
  return dir;
}
async function run(fn, S) {
  const read = fs.promises.readFile;
  fs.promises.readFile = async (p, ...a) => {
    current_file = path.basename(String(p));
    if (current_file === fail.read) throw Object.assign(new Error(`EIO: i/o error, read ${MARK}`), { code: "EIO" });
    if (current_file === fail.empty || current_file === fail.swap) {
      const st = fs.statSync(String(p));
      if (current_file === fail.empty) fs.truncateSync(String(p), 0);
      else { const t = String(p) + ".new"; fs.writeFileSync(t, Buffer.alloc(st.size, 0x20)); fs.renameSync(t, String(p)); }
      fs.utimesSync(String(p), st.atime, st.mtime);
    }
    const out = await read(p, ...a);
    if (current_file === fail.grow) fs.appendFileSync(String(p), mrec(9));
    return out;
  };
  try { await fn(S); } finally { fs.promises.readFile = read; current_file = null; }
}
const reset = () => { inserts.length = 0; for (const k of Object.keys(fail)) fail[k] = null; };

test("magnet: per-file rows; undated records dropped and counted; an all-undated file is rejected; cache per file", async () => {
  reset();
  const dir = files([["f1.txt", HEADER + mrec(1) + mrec(2)], ["f2.txt", HEADER + mrec(3, 13) + mrec(4, 13)], ["f3.txt", HEADER + mrec(5) + mrec(6, 13)]]);
  const S = system(dir, "magnet", ["f1.txt", "f2.txt", "f3.txt"]);
  await run(magnet, S);
  assert.deepStrictEqual(inserts.map(({ file, rows }) => ({ file, rows })), [{ file: "f1.txt", rows: 2 }, { file: "f3.txt", rows: 1 }], "no carry-over between files");
  assert.deepStrictEqual(S.cache, ["f1.txt", "f2.txt", "f3.txt"]);
  assert.ok(!S.events.some((e) => e.type === "E"));
  const rej = notes(S).find((n) => n.reason === "all_undated");
  assert.deepStrictEqual([rej.file, rej.lines, rej.matched, rej.undated], ["f2.txt", 6, 2, 2]);
  assert.ok(notes(S).some((n) => n.file === "f3.txt" && n.message === "Records without a device time dropped" && n.undated === 1));
});

test("long: a non-empty file with no record match is rejected (reason no_records); later files are read", async () => {
  reset();
  const dir = files([["l1.txt", HEADER + "garbage only\n"], ["l2.txt", HEADER + lrec(1) + lrec(2) + lrec(3)]]);
  const S = system(dir, "long", ["l1.txt", "l2.txt"]);
  await run(long, S);
  assert.deepStrictEqual(inserts.map((x) => x.file), ["l2.txt"]);
  assert.deepStrictEqual(S.cache, ["l1.txt", "l2.txt"]);
  const rej = notes(S).find((n) => n.reason === "no_records");
  assert.deepStrictEqual([rej.file, rej.matched, S.events.find((e) => e.note === rej).type], ["l1.txt", 0, "W"]);
});

test("short: a file without a header is stored with NULL header fields, not passed", async () => {
  reset();
  const dir = files([["s1.txt", srec(1) + srec(2)], ["s2.txt", HEADER + srec(3)]]);
  const S = system(dir, "short", ["s1.txt", "s2.txt"]);
  await run(short, S);
  assert.deepStrictEqual(inserts.map(({ file, rows }) => ({ file, rows })), [{ file: "s1.txt", rows: 2 }, { file: "s2.txt", rows: 1 }]);
  assert.ok(!inserts[0].query.includes(MARK) && inserts[1].query.includes(`${MARK}_SITE`));
  assert.strictEqual(notes(S).find((n) => n.file === "s1.txt" && n.message === "Successful Insert").header, false);
  assert.deepStrictEqual(S.cache, ["s1.txt", "s2.txt"]);
});

test("a settled empty file is rejected (W note, reason empty) and counted", async () => {
  reset();
  const dir = files([["e1.txt", "\n\n"], ["e2.txt", HEADER + mrec(1)]]);
  const S = system(dir, "magnet", ["e1.txt", "e2.txt"]);
  await run(magnet, S);
  assert.deepStrictEqual(S.cache, ["e1.txt", "e2.txt"]);
  const rej = S.events.find((e) => e.note.reason === "empty");
  assert.deepStrictEqual([rej.type, rej.note.file], ["W", "e1.txt"]);
  const done = notes(S).find((n) => n.message === "Capture done");
  assert.deepStrictEqual([done.stored, done.rejected, done.empty], [1, 1, 1]);
});

// Codex MRI round 2 P1.2
test("an invalid time zone: nothing read, nothing rejected, the cache does not move; an E note", async () => {
  reset();
  const dir = files([["a.txt", HEADER + mrec(1)], ["b.txt", HEADER + mrec(2)]]);
  const S = system(dir, "magnet", ["a.txt", "b.txt"]);
  S.sysConfigData.time_zone_id = "Not/A_Zone";
  await run(magnet, S);
  assert.deepStrictEqual([inserts.length, S.cache.length], [0, 0]);
  assert.ok(S.events.some((e) => e.type === "E" && /time zone/.test(e.note.message)));
  assert.ok(!notes(S).some((n) => n.reason));
});

test("an invalid zone's E event carries a fixed, sanitised error, and the real logger stores it (Codex MRI round 3 P3.1)", async () => {
  reset();
  const dir = files([["a.txt", HEADER + mrec(1)]]);
  const S = system(dir, "magnet", ["a.txt"]);
  S.sysConfigData.time_zone_id = "Not/A_Zone";
  const [addLogEvent] = require(path.join(root, "utils/logger/log"));
  const run_log = { run_id: "r", log_events: [] };
  Object.assign(S, require(path.join(root, "utils/logger/enums")).type); // the real I / W / E values
  S.addLogEvent = (type, rl, fn, tag, note, err) => addLogEvent(type, run_log, fn, tag, note, err);
  await run(magnet, S);
  const e = run_log.log_events.find((x) => x.type === require(path.join(root, "utils/logger/enums")).type.E);
  assert.ok(e && /time zone/.test(e.note.message), "the zone event was lost");
  assert.match(e.err_msg, /^Error in phil_mri_rmmu_magnet zone\n {4}at \//);
  assert.ok(!run_log.log_events.some((x) => x.note.message === "RMMU capture failed"));
  // the logger itself: a null err on an E event is stored as null, not a TypeError
  const rl2 = { run_id: "r", log_events: [] };
  await addLogEvent(require(path.join(root, "utils/logger/enums")).type.E, rl2, "f", "cat", {}, null);
  assert.strictEqual(rl2.log_events[0].err_msg, null);
});

for (const [how, msg] of [["empty", "truncated to 0 bytes, mtime kept"], ["swap", "replaced by a same-size, same-mtime file"]]) {
  test(`a file ${msg} between the first stat and the read waits; the cache does not move (Codex MRI round 3 P2.4)`, async () => {
    reset();
    const dir = files([["a.txt", HEADER + mrec(1)], ["b.txt", HEADER + mrec(2)]]);
    const S = system(dir, "magnet", ["a.txt", "b.txt"]);
    fail[how] = "b.txt";
    await run(magnet, S);
    assert.deepStrictEqual([inserts.map((x) => x.file), S.cache], [["a.txt"], ["a.txt"]]);
    assert.ok(notes(S).some((n) => n.file === "b.txt" && /changed while read/.test(n.message)));
    assert.ok(!notes(S).some((n) => n.reason), "the replaced file was rejected (and the cache moved past it)");
  });
}

test("a file changed in the last SETTLE_MS waits, and so do later names; earlier files are stored", async () => {
  reset();
  const dir = files([["a.txt", HEADER + mrec(1)], ["b.txt", ""], ["c.txt", HEADER + mrec(3)]], ["b.txt"]);
  const S = system(dir, "magnet", ["a.txt", "b.txt", "c.txt"]);
  await run(magnet, S);
  assert.deepStrictEqual([inserts.map((x) => x.file), S.cache], [["a.txt"], ["a.txt"]]);
  assert.ok(!notes(S).some((n) => n.reason), "the unfinished empty file was rejected");
  assert.strictEqual(notes(S).find((n) => n.message === "Capture done").waiting, 2);
});

test("a file that changes while it is read waits for the next capture (nothing stored from it)", async () => {
  reset();
  const dir = files([["a.txt", HEADER + mrec(1)], ["b.txt", HEADER + mrec(2)]]);
  const S = system(dir, "magnet", ["a.txt", "b.txt"]);
  fail.grow = "b.txt";
  await run(magnet, S);
  assert.deepStrictEqual([inserts.map((x) => x.file), S.cache], [["a.txt"], ["a.txt"]]);
  assert.ok(notes(S).some((n) => n.file === "b.txt" && /changed while read/.test(n.message)));
});

for (const [step, kind] of [["insert", "magnet"], ["read", "magnet"], ["map", "long"], ["date", "short"], ["cache", "magnet"]]) {
  test(`operational failure (${step}) stops the loop; the cache stays on the last stored file; no error text in the log`, async () => {
    reset();
    const rec = { magnet: mrec, long: lrec, short: srec }[kind];
    const dir = files([["a.txt", HEADER + rec(1)], ["b.txt", HEADER + rec(2)], ["c.txt", ""], ["d.txt", HEADER + rec(4)]]);
    const S = system(dir, kind, ["a.txt", "b.txt", "c.txt", "d.txt"]);
    fail[step] = "b.txt";
    await run({ magnet, long, short }[kind], S);
    assert.deepStrictEqual(inserts.map((x) => x.file), step === "cache" ? ["a.txt", "b.txt"] : ["a.txt"]);
    assert.deepStrictEqual(S.cache, ["a.txt"], "the cache never moves past b");
    const e = S.events.find((x) => x.type === "E");
    assert.deepStrictEqual([e.note.file, e.note.message], ["b.txt", "File not stored; the next capture retries it"]);
    assert.ok(!serialised(S).includes(MARK), "an error message or header value reached the run log");
    assert.match(e.err.stack, new RegExp(`^\\w+( [0-9A-Z]{5}| E[A-Z]+)? in phil_mri_rmmu_${kind} ${step}`));
  });
}

test("notes are fresh objects: with a reference-keeping logger each success note names its own file; no header values", async () => {
  reset();
  const dir = files([["a.txt", HEADER + mrec(1)], ["b.txt", HEADER + mrec(2) + mrec(3)], ["c.txt", ""], ["d.txt", HEADER + mrec(4)]]);
  const S = system(dir, "magnet", ["a.txt", "b.txt", "c.txt", "d.txt"]);
  await run(magnet, S);
  const ok = notes(S).filter((n) => n.message === "Successful Insert");
  assert.deepStrictEqual(ok.map((n) => [n.file, n.number_of_rows]), [["a.txt", 1], ["b.txt", 2], ["d.txt", 1]]);
  assert.deepStrictEqual(Object.keys(ok[1].first_row), ["lineno", "year", "mo", "dy", "hr", "mn", "ss", "hs"]);
  assert.strictEqual(new Set(S.events.map((e) => e.note)).size, S.events.length, "a note object is reused");
  assert.ok(!serialised(S).includes(MARK), "a header value reached the run log");
});

test("the cached file is gone: only later names are read (not the whole folder), with a W note", async () => {
  reset();
  assert.deepStrictEqual(files_after(["c", "a", "d"], "b"), { files: ["c", "d"], anchor_missing: true });
  assert.deepStrictEqual(files_after(["c", "a", "b"], "b"), { files: ["c"], anchor_missing: false });
  assert.deepStrictEqual(files_after(["c", "a"], null), { files: ["a", "c"], anchor_missing: false });
  const dir = files([["a.txt", HEADER + mrec(1)], ["c.txt", HEADER + mrec(3)]]);
  const S = system(dir, "magnet", ["a.txt", "c.txt"], "b.txt");
  await run(magnet, S);
  assert.deepStrictEqual(inserts.map((x) => x.file), ["c.txt"]);
  assert.ok(S.events.some((e) => e.type === "W" && /cached file not found/.test(e.note.message)));
});

test("at most MAX_FILES_PER_CAPTURE files a capture; the rest waits for the next", async () => {
  reset();
  const spec = Array.from({ length: MAX_FILES_PER_CAPTURE + 2 }, (_, i) => [`f${String(i).padStart(3, "0")}.txt`, HEADER + mrec(1)]);
  const dir = files(spec);
  const S = system(dir, "magnet", spec.map((x) => x[0]));
  await run(magnet, S);
  assert.strictEqual(inserts.length, MAX_FILES_PER_CAPTURE);
  assert.strictEqual(S.cache[S.cache.length - 1], spec[MAX_FILES_PER_CAPTURE - 1][0]);
  assert.ok(notes(S).some((n) => n.files_waiting === 2));
});

test("a failed cache read (undefined) reads nothing rather than replaying the folder", async () => {
  reset();
  const dir = files([["a.txt", HEADER + mrec(1)]]);
  const S = system(dir, "magnet", ["a.txt"]);
  S.get_last_file_parsed = async function () { this.last_file_parsed = undefined; }; // the helper logged a Redis error
  await run(magnet, S);
  assert.deepStrictEqual(inserts, []);
  assert.ok(S.events.some((e) => e.type === "E" && /could not be read/.test(e.note.message)));
});
