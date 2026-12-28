"use strict";
// PLAN-PHILIPS-MRI-INSIGHTS.md §7 (MRI-1b): the RMMU short / long / magnet parsers take one file at a time.
// A file's records only (no carry-over), records without a device time dropped and counted, an empty file
// passed, an unparseable file passed, a failed insert stops the loop with the cache on the last stored file.
// The database, the date helper and the System object are stubbed; nothing connects anywhere.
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
const inserts = [];
let fail_on = null; // a file name whose insert throws
let current_file = null;
stub("utils/db/pg-pool.js", { any: async (q) => { if (current_file === fail_on) throw new Error("insert failed"); inserts.push({ file: current_file, rows: (q.match(/\),\(/g) || []).length + 1 }); return []; } });
// month 13 = a garbled record: no device time
stub("processing/date_processing/generateDateTimes.js", async (job, sys, table, date) => (/-13-/.test(date) ? null : new Date(`${date.replace(/-(\d)(?=-|$)/g, "-0$1")}T00:00:00Z`)));

const magnet = require("../rmmu_magnet");
const long = require("../rmmu_long_cryogenic");

const HEADER = "System ref:1234\nHospital name:SYNTHETIC\nSerial magnet:MAG0\nSerial meu:MEU0\n";
const mrec = (n, mo = 12) => `${n},2026,${mo},0${(n % 9) + 1},10,11,12,13,05,1,FLD_ON\n`;
const lrec = (n, mo = 12) => `${n},2026,${mo},0${(n % 9) + 1},10,11,12,13,1,2,3,4,5,6,7,8,9,10,N,N,N,N,N,11,12\n`;

function system(dir, kind, files) {
  const logs = [], cache = [];
  return {
    logs, cache, job_id: "job", sme: "SME00000", run_log: "run", I: "I", W: "W", E: "E", cal: "cal", det: "det", cat: "cat",
    sysConfigData: { id: "SME00000", debian_server_path: dir, time_zone_id: "America/New_York" },
    file_config: { parsers: kind === "magnet" ? ["rmmu_magnet_re", "rmmu_meta_data"] : ["rmmu_long_re", "rmmu_meta_data"], pg_tables: ["t"] },
    directory_path: dir, files_in_dir: files.slice(), last_file_in_dir: null,
    async addLogEvent(type, run_log, fn, tag, note) { logs.push({ type, message: note && note.message, file: note && note.file }); },
    async get_directory_files() {}, async get_last_file_parsed() {},
    update_files_to_process() { this.last_file_in_dir = this.files_in_dir[this.files_in_dir.length - 1]; },
    async cache_last_file_name(file) { cache.push(file); },
  };
}
function files(spec) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmr-rmmu-"));
  for (const [name, body] of spec) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}
// run the parser with current_file tracking (the stubbed db needs the file being inserted)
async function run(fn, S) {
  const orig = S.addLogEvent.bind(S);
  const read = fs.promises.readFile;
  fs.promises.readFile = async (p, ...a) => { current_file = path.basename(String(p)); return read(p, ...a); };
  try { await fn(S); } finally { fs.promises.readFile = read; current_file = null; }
  return orig;
}

test("magnet: per-file rows only; garbled records dropped; a file with only garbled records passed; cache per file", async () => {
  inserts.length = 0; fail_on = null;
  const dir = files([["f1.txt", HEADER + mrec(1) + mrec(2)], ["f2.txt", HEADER + mrec(3, 13) + mrec(4, 13)], ["f3.txt", HEADER + mrec(5) + mrec(6, 13)]]);
  const S = system(dir, "magnet", ["f1.txt", "f2.txt", "f3.txt"]);
  await run(magnet, S);
  assert.deepStrictEqual(inserts, [{ file: "f1.txt", rows: 2 }, { file: "f3.txt", rows: 1 }], "no carry-over between files");
  assert.deepStrictEqual(S.cache, ["f1.txt", "f2.txt", "f3.txt"]);
  assert.ok(!S.logs.some((l) => l.type === "E"));
  assert.ok(S.logs.some((l) => l.message === "No records to insert"));
});

test("long: a file with no record matches no longer stops the job; later files are read", async () => {
  inserts.length = 0; fail_on = null;
  const dir = files([["l1.txt", HEADER + "garbage only\n"], ["l2.txt", HEADER + lrec(1) + lrec(2) + lrec(3)]]);
  const S = system(dir, "long", ["l1.txt", "l2.txt"]);
  await run(long, S);
  assert.deepStrictEqual(inserts, [{ file: "l2.txt", rows: 3 }]);
  assert.deepStrictEqual(S.cache, ["l1.txt", "l2.txt"]);
});

test("an unparseable file (records, no header) is logged and passed", async () => {
  inserts.length = 0; fail_on = null;
  const dir = files([["m1.txt", mrec(1)], ["m2.txt", HEADER + mrec(2)]]);
  const S = system(dir, "magnet", ["m1.txt", "m2.txt"]);
  await run(magnet, S);
  assert.deepStrictEqual(inserts, [{ file: "m2.txt", rows: 1 }]);
  assert.deepStrictEqual(S.cache, ["m1.txt", "m2.txt"]);
  assert.ok(S.logs.some((l) => l.type === "W" && l.message === "File could not be parsed; passed" && l.file === "m1.txt"));
});

test("a failed insert stops the loop; the cache stays on the last stored file, so the next capture retries it", async () => {
  inserts.length = 0; fail_on = "g2.txt";
  const dir = files([["g1.txt", HEADER + mrec(1)], ["g2.txt", HEADER + mrec(2)], ["g3.txt", HEADER + mrec(3)]]);
  const S = system(dir, "magnet", ["g1.txt", "g2.txt", "g3.txt"]);
  await run(magnet, S);
  assert.deepStrictEqual(inserts, [{ file: "g1.txt", rows: 1 }]);
  assert.deepStrictEqual(S.cache, ["g1.txt"]);
  assert.ok(S.logs.some((l) => l.type === "E" && l.message === "File not stored; the next capture retries it" && l.file === "g2.txt"));
  fail_on = null;
});
