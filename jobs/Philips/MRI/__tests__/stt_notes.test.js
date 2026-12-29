"use strict";
// PLAN-PHILIPS-MRI-INSIGHTS.md §7; Codex MRI-1-2 P1.2 / P3.1: the STT parser's run-log notes never carry a line or
// its raw groups, its errors never carry their message, and its two inserts are one transaction (an empty optional
// set skipped). The database and the date helper are stubbed; nothing connects anywhere.
const test = require("node:test");
const assert = require("assert");
const path = require("path");

const root = path.join(__dirname, "..", "..", "..", "..");
function stub(rel, exports) {
  const id = require.resolve(path.join(root, rel));
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
const MARK = "SYNTHETIC_PATIENT_MARKER";
const txs = []; // one entry per transaction: the statements in it
let fail_tx = null;
const outside = [];
stub("utils/db/pg-pool.js", {
  any: async (q) => { outside.push(q); return []; }, none: async (q) => { outside.push(q); return []; },
  tx: async (fn) => { if (fail_tx) throw fail_tx; const qs = []; txs.push(qs); return fn({ none: async (q) => { qs.push(q); }, any: async (q) => { qs.push(q); return []; } }); },
});
// a day of 99 = no device time
stub("processing/date_processing/generateDateTimes.js", async (job, sys, table, date) => (/^99-/.test(date) ? null : new Date("2023-07-23T03:06:20Z")));

const stt = require("../stt");
const T = "\t";
const rec = (date, field, msg) => [`${date} 03:06:20.81`, "SYNTH", field, "Status", "1.5", "PASS", msg].join(T);

function system(lines) {
  const events = [];
  return {
    events, job_id: "job", sme: "SME00000", run_log: "run", I: "I", W: "W", E: "E", cal: "cal", det: "det", cat: "cat",
    sysConfigData: { id: "SME00000", time_zone_id: "America/New_York" },
    file_config: { file_name: "STT_MAGNET.txt", pg_tables: ["stt_magnet"] },
    async addLogEvent(type, run_log, fn, tag, note, err) { events.push({ type, note, err_msg: err ? (err.stack ? err.stack : err) : undefined }); },
    async getRedisFileSize() {}, async getCurrentFileSize() {},
    async getFileData() { this.file_data = lines; },
    acked: 0, async updateRedisFileSize() { this.acked++; },
  };
}
const CFG = { parsers: ["stt_magnet"], file_name: "STT_MAGNET.txt" };

test("unmatched and undated lines: notes carry the length, line number and validated fields only", async () => {
  txs.length = 0; fail_tx = null;
  const S = system([`free text ${MARK} here`, rec("99-JUL-2023", "MMU_pressure", `bad date ${MARK}`), rec("23-JUL-2023", "MMU_pressure", `ok ${MARK}`), ""]);
  await stt(CFG, S);
  const logged = JSON.stringify(S.events);
  assert.ok(!logged.includes(MARK), "a note carries the line or its groups");
  const nm = S.events.find((e) => e.note.message === "NO MATCH FOUND").note;
  assert.deepStrictEqual([nm.line_number, nm.line_length], [1, `free text ${MARK} here`.length]);
  const bad = S.events.find((e) => e.note.message === "date_time object null").note;
  assert.deepStrictEqual([bad.line_number, bad.match_group], [2, { host_date: "99-JUL-2023", host_time: "03:06:20.810", header_2: "MMU_pressure" }]);
});

test("both inserts run in one transaction; the size is acknowledged after it", async () => {
  txs.length = 0; outside.length = 0; fail_tx = null;
  const S = system([rec("23-JUL-2023", "MMU_pressure", "a"), rec("23-JUL-2023", "Other_test", "b")]);
  await stt(CFG, S);
  assert.strictEqual(txs.length, 1);
  assert.strictEqual(txs[0].length, 2);
  assert.ok(/stt_magnet/.test(txs[0][0]) && /stt_magnet/.test(txs[0][1]));
  assert.deepStrictEqual([outside.length, S.acked], [0, 1]);
});

test("no derived magnet readings: the empty second insert is skipped, not attempted", async () => {
  txs.length = 0; fail_tx = null;
  const S = system([rec("23-JUL-2023", "Other_test", "b")]);
  await stt(CFG, S);
  assert.ok(!S.events.some((e) => e.type === "E"), "an error");
  assert.deepStrictEqual([txs.length, txs[0].length, S.acked], [1, 1, 1]);
});

test("a failed transaction: nothing acknowledged, and the error reaches the log without its message", async () => {
  txs.length = 0;
  fail_tx = Object.assign(new Error(`invalid input syntax for type numeric: "${MARK}"`), { code: "22P02", query: `INSERT ${MARK}` });
  const S = system([rec("23-JUL-2023", "MMU_pressure", "a")]);
  await stt(CFG, S);
  fail_tx = null;
  const e = S.events.find((x) => x.type === "E");
  assert.match(e.err_msg, /^Error 22P02 in stt_parser\n {4}at /);
  assert.ok(!JSON.stringify(S.events).includes(MARK));
  assert.strictEqual(S.acked, 0);
});

// Codex MRI round 2 P1.4
test("an unreviewed header_2 on an undated line is 'other' in the note, never the field", async () => {
  txs.length = 0; fail_tx = null;
  const S = system([rec("99-JUL-2023", `ZZ${MARK}`, "x")]);
  await stt(CFG, S);
  const bad = S.events.find((e) => e.note.message === "date_time object null").note;
  assert.strictEqual(bad.match_group.header_2, "other");
  assert.ok(!JSON.stringify(S.events).includes(MARK));
});

test("an error message with a newline and an 'at' line: no injected frame reaches the log", async () => {
  txs.length = 0;
  fail_tx = new Error(`boom\n    at ${MARK}\n    at /tmp/${MARK}.js:1:1\n    at fn (/${MARK}:2:2)`);
  const S = system([rec("23-JUL-2023", "MMU_pressure", "a")]);
  await stt(CFG, S);
  fail_tx = null;
  const e = S.events.find((x) => x.type === "E");
  assert.ok(e && !e.err_msg.includes(MARK), "an injected frame was kept");
  assert.match(e.err_msg, /^Error in stt_parser\n {4}at \//);
});

test("a well-shaped fictitious node: frame (Codex MRI round 3 P1.2) does not reach the log; real frames do", async () => {
  txs.length = 0;
  const word = "probeword"; // nine lowercase letters: a valid-looking node: module name
  fail_tx = new Error(`boom\n    at node:${word}:1:2\n    at x (node:${word}/sub:3:4)\n`);
  const S = system([rec("23-JUL-2023", "MMU_pressure", "a")]);
  await stt(CFG, S);
  fail_tx = null;
  const e = S.events.find((x) => x.type === "E");
  assert.ok(e && !e.err_msg.includes(word), "a fabricated node: frame was kept");
  const frames = e.err_msg.split("\n").slice(1);
  assert.ok(frames.length > 0, "no call-site frame");
  const root = require("path").resolve(__dirname, "../../../..") + "/";
  for (const f of frames) assert.match(f, /^ {4}at (node:[a-z_/]+|\/[^():\s]+):\d+:\d+$/);
  assert.ok(frames.some((f) => f.includes(root + "jobs/Philips/MRI/stt.js:")), "the catch site (stt.js) is not among the frames");
});
