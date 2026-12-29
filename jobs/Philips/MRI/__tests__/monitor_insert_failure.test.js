"use strict";
// Codex MRI round 5 P1-1: the monitor JSON insert fails with a database error that carries the formatted query (as
// pg-promise attaches it), the query holding a cached reading. The REAL reader, parser, insert helper and logger run;
// only the pool and Redis are stubbed. Nothing of the reading reaches the console or the run log, and the job stops
// before aggregation and before the cache moves.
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
const MARK = "PROBEWORDzz";
stub("utils/db/pg-pool.js", { none: async (q, values) => {
  const e = new Error(`value too long for type character varying: "${MARK}"`);
  e.code = "22001";
  e.query = `INSERT INTO mag.philips_mri_json(...) VALUES(${JSON.stringify(values)})`;
  throw e;
} });
const cache_writes = [];
stub("redis/philips_monitoring.js", {
  getRedisLine: async () => ({ line: null, mark: null }),
  updateRedisLine: async (...a) => { cache_writes.push(a); return true; },
  set_monitor_mark: async (...a) => { cache_writes.push(a); return true; },
});
stub("redis/redisHelpers.js", { push_file_dt_queue: async () => {} });
let aggregated = 0;
stub("jobs/Philips/MRI/insert_display_data.js", async () => { aggregated++; return true; });
stub("util/phil_mri_monitor_helpers.js", { update_jsonb_state: async () => {} });

const Monitor = require("../../../../data_acquisition/Philips_MRI_Monitor");
const type_1 = require("../monitoring/type_1");

test("a failed insert: no reading in the console or the log, no aggregation, no cache write", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pmr-ins-"));
  fs.mkdirSync(path.join(base, "monitoring"));
  const FILE = { file_name: "monitor_Spikes_ScanName.dat", parsers: ["monitor_Spikes_ScanName"] };
  fs.writeFileSync(path.join(base, "monitoring", FILE.file_name), `2026-12-09\t21:00:00\t${MARK}\r\n2026-12-09\t21:00:01\t${MARK}2\r\n`);
  const run_log = { run_id: "r", log_events: [] };
  const m = new Monitor("job", { id: "SME00000", debian_server_path: base, monitoring_config: [] }, run_log);
  const out = [];
  const log = console.log; const err = console.error;
  console.log = (...a) => out.push(a.map((x) => (x && x.stack) || String(x)).join(" ")); console.error = console.log;
  try { await type_1(m, [FILE]); } finally { console.log = log; console.error = err; }
  const logged = JSON.stringify(run_log.log_events);
  assert.ok(run_log.log_events.some((e) => e.note && e.note.sme === "SME00000"), "the run log was written");
  assert.ok(/insertJsonB/.test(logged), "the insert failure is logged");
  assert.ok(!out.join("\n").includes(MARK), "console");
  assert.ok(!logged.includes(MARK), "run log");
  assert.deepStrictEqual([aggregated, cache_writes.length], [0, 0]);
});
