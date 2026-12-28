"use strict";
// PLAN-PHILIPS-MRI-INSIGHTS.md §7 (MRI-1b): logcurrent run-log notes (util.app_run_logs.verbose_log) never carry
// log text. The message can hold patient data; a note names a row by time, type and subsystem only.
// The database and the date helper are stubbed; nothing connects anywhere.
const test = require("node:test");
const assert = require("assert");
const path = require("path");

const root = path.join(__dirname, "..", "..", "..", "..");
function stub(rel, exports) {
  const id = require.resolve(path.join(root, rel));
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
const queries = [];
let fail_tx = null; // an error the insert transaction throws
const run_q = async (q) => { queries.push(q); return []; };
stub("utils/db/pg-pool.js", { any: run_q, none: run_q,
  tx: async (fn) => { if (fail_tx) throw fail_tx; return fn({ none: run_q, any: run_q }); } });
// month 13 = no device time
stub("processing/date_processing/generateDateTimes.js", async (job, sys, table, date) =>
  /-13-/.test(date) ? null : new Date(`${date}T00:00:00Z`));

const logcurrent = require("../logcurrent");

const MARK = "SYNTHETIC_PATIENT_MARKER";
const LINES = [
  `2026-12-01 10:00:00.01 MR E ACQ 12 34 Exam of ${MARK} started`,
  "*** --- ***", // matches nothing: NO MATCH
  `2026-13-01 10:00:00.02 MR W RECON 12 34 Recon of ${MARK}`, // no device time
  `2026-12-01 10:00:00.03 MR I ACQ 12 34 Last line ${MARK}`,
  ""
];

function system() {
  const notes = [];
  return {
    notes, job_id: "job", sme: "SME00000", run_log: "run", I: "I", W: "W", E: "E", cal: "cal", det: "det", cat: "cat",
    sysConfigData: { id: "SME00000", time_zone_id: "America/New_York" },
    file_config: { file_name: "logcurrent.log", pg_tables: ["philips_mri_logcurrent"] },
    complete_file_path: "/nonexistent", delta: 10, file_data: null,
    // as utils/logger/log.js: keeps the note and err.stack (or err) for serialisation
    async addLogEvent(type, run_log, fn, tag, note, err) { notes.push({ type, note, err_msg: err ? (err.stack ? err.stack : err) : undefined }); },
    async getRedisFileSize() {}, async getCurrentFileSize() {},
    async getLastModifiedTime() { return new Date("2026-12-01T10:00:00Z"); },
    lines: LINES,
    async getFileData() { this.file_data = this.lines; },
    async push_file_dt_queue() {}, async updateRedisFileSize() {},
  };
}

test("no run-log note carries log text; rows are named by time, type and an allow-listed subsystem (else other)", async () => {
  queries.length = 0;
  const S = system();
  await logcurrent({ parsers: ["mri_logcurrent"], file_name: "logcurrent.log" }, S, new Date("2026-12-01T10:05:00Z"));
  assert.ok(!S.notes.some((n) => n.type === "E"), "an error");
  assert.ok(queries[0].includes(MARK), "the rows themselves are stored unchanged");
  const logged = JSON.stringify(S.notes);
  assert.ok(!logged.includes(MARK), "a note carries log text");
  assert.ok(!logged.includes("*** --- ***"), "the NO MATCH note carries the line");

  const by = (m) => S.notes.find((n) => n.note && n.note.message === m).note;
  assert.deepStrictEqual([by("NO MATCH FOUND").line_number, by("NO MATCH FOUND").line_length], [2, 11]);
  assert.deepStrictEqual(by("datetime object null").line_number, 3);
  assert.deepStrictEqual(by("datetime object null").match_group,
    { host_date: "2026-13-01", host_time: "10:00:00.02", row_type: "MR", event_type: "W", subsystem: "recon" });
  const ok = by("Successful Insert");
  assert.deepStrictEqual(ok.first_row, { host_date: "2026-12-01", host_time: "10:00:00.01", row_type: "MR", event_type: "E", subsystem: "other" });
  assert.deepStrictEqual(ok.last_row, { host_date: "2026-12-01", host_time: "10:00:00.03", row_type: "MR", event_type: "I", subsystem: "other" });
  assert.strictEqual(ok.number_of_rows, 3);
});

test("Codex P1.2: a malformed row cannot put text in a note through the free subsystem capture", async () => {
  queries.length = 0; fail_tx = null;
  const S = system();
  // one-token subsystem, '--' in place of the codes, a punctuation-delimited marker, four word tokens: the lazy
  // subsystem capture runs on to the first two word tokens and swallows the marker
  S.lines = [`2026-12-01 10:00:00.04 D I ACQ -- -- ;${MARK}; alpha beta gamma delta`, ""];
  await logcurrent({ parsers: ["mri_logcurrent"], file_name: "logcurrent.log" }, S, new Date("2026-12-01T10:05:00Z"));
  assert.ok(queries[0].includes(MARK), "the stored row keeps what the parser captured");
  const ok = S.notes.find((n) => n.note && n.note.message === "Successful Insert").note;
  assert.deepStrictEqual(ok.first_row, { host_date: "2026-12-01", host_time: "10:00:00.04", row_type: "D", event_type: "I", subsystem: "other" });
  assert.ok(!JSON.stringify(S.notes).includes(MARK));
});

test("an insert error whose message quotes a value reaches the run log without its message", async () => {
  queries.length = 0;
  fail_tx = Object.assign(new Error(`value too long for type character varying(10): "${MARK}"`), { code: "22001", detail: MARK, query: `INSERT ${MARK}` });
  const S = system();
  await logcurrent({ parsers: ["mri_logcurrent"], file_name: "logcurrent.log" }, S, new Date("2026-12-01T10:05:00Z"));
  fail_tx = null;
  const e = S.notes.find((n) => n.type === "E");
  assert.ok(e, "the failure is logged");
  assert.match(e.err_msg, /^Error 22001 in phil_mri_logcurrent\n {4}at /);
  assert.ok(!JSON.stringify(S.notes).includes(MARK));
});

test("row_ref passes null through", () => {
  assert.strictEqual(logcurrent.row_ref(undefined), undefined);
  assert.strictEqual(logcurrent.row_ref(null), null);
});
