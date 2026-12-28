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
stub("utils/db/pg-pool.js", { any: async (q) => { queries.push(q); return []; } });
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
    async addLogEvent(type, run_log, fn, tag, note, err) { notes.push({ type, note, err: err && String(err) }); },
    async getRedisFileSize() {}, async getCurrentFileSize() {},
    async getLastModifiedTime() { return new Date("2026-12-01T10:00:00Z"); },
    async getFileData() { this.file_data = LINES; },
    async push_file_dt_queue() {}, async updateRedisFileSize() {},
  };
}

test("no run-log note carries log text; rows are named by time, type and subsystem", async () => {
  queries.length = 0;
  const S = system();
  await logcurrent({ parsers: ["mri_logcurrent"], file_name: "logcurrent.log" }, S, new Date("2026-12-01T10:05:00Z"));
  assert.ok(!S.notes.some((n) => n.type === "E"), JSON.stringify(S.notes.filter((n) => n.type === "E")));
  assert.ok(queries[0].includes(MARK), "the rows themselves are stored unchanged");
  const logged = JSON.stringify(S.notes);
  assert.ok(!logged.includes(MARK), "a note carries log text");
  assert.ok(!logged.includes("*** --- ***"), "the NO MATCH note carries the line");

  const by = (m) => S.notes.find((n) => n.note && n.note.message === m).note;
  assert.deepStrictEqual([by("NO MATCH FOUND").line_number, by("NO MATCH FOUND").line_length], [2, 11]);
  assert.deepStrictEqual(by("datetime object null").line_number, 3);
  assert.deepStrictEqual(by("datetime object null").match_group,
    { host_date: "2026-13-01", host_time: "10:00:00.02", row_type: "MR", event_type: "W", subsystem: "RECON" });
  const ok = by("Successful Insert");
  assert.deepStrictEqual(ok.first_row, { host_date: "2026-12-01", host_time: "10:00:00.01", row_type: "MR", event_type: "E", subsystem: "ACQ" });
  assert.deepStrictEqual(ok.last_row, { host_date: "2026-12-01", host_time: "10:00:00.03", row_type: "MR", event_type: "I", subsystem: "ACQ" });
  assert.strictEqual(ok.number_of_rows, 3);
});

test("row_ref passes null through", () => {
  assert.strictEqual(logcurrent.row_ref(undefined), undefined);
  assert.strictEqual(logcurrent.row_ref(null), null);
});
