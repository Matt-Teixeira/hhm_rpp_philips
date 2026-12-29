"use strict";
// Codex MRI round 6 P2-1 and P2-6, through the REAL job: Monitor, reader, parser, JSON insert, display aggregation
// (initialUpdate / maxValue), the aggregate helpers, the logger and redis/philips_monitoring.js. Only the pg pool (an
// in-memory recorder), the Redis client (fake_redis) and the file-date queue are stubbed.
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
const VALUE = "98.7654"; // a reading's value: it may reach the database, never the console or the run log
const pg = { writes: [], fail_agg: false };
stub("utils/db/pg-pool.js", {
  any: async () => [], // no aggregate yet (initialUpdate), no dates
  none: async (q, values) => {
    if (pg.fail_agg && /INSERT INTO mag\.philips_mri_monitoring_data_agg/.test(q)) {
      const e = new Error(`duplicate key value violates unique constraint ${MARK}`);
      e.code = "23505";
      e.query = `${q} ${JSON.stringify(values)} ${MARK}`;
      throw e;
    }
    pg.writes.push({ q, values });
  },
});
const fake_redis = require("./fake_redis");
const R = fake_redis();
stub("redis/index.js", async () => R);
stub("redis/redisHelpers.js", { push_file_dt_queue: async () => {} });
stub("read/exec-file_last_mod.js", async () => "2026-12-28T00:00:00Z");

const Monitor = require("../../../../data_acquisition/Philips_MRI_Monitor");
const type_1 = require("../monitoring/type_1");

const T = "\t";
const TEMP = { file_name: "monitor_System_TempTechRoom.dat", parsers: ["monitor_System_TempTechRoom"] };
const HUM = { file_name: "monitor_System_HumTechRoom.dat", parsers: ["monitor_System_HumTechRoom"] };
const CONFIG = [
  { file_name: TEMP.file_name, column_name: "tech_room_temp_value", agg: "max" },
  { file_name: HUM.file_name, column_name: "tech_room_humidity_value", agg: "max" },
];
function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pmr-agg-"));
  fs.mkdirSync(path.join(base, "monitoring"));
  const run_log = { run_id: "r", log_events: [] };
  const m = new Monitor("job", { id: "SME00000", debian_server_path: base, monitoring_config: CONFIG, time_zone_id: "UTC" }, run_log);
  return { f: (file) => path.join(base, "monitoring", file.file_name), m, run_log };
}
async function capture(m, files) {
  const out = [];
  const log = console.log; const err = console.error;
  console.log = (...a) => out.push(a.map((x) => (x && x.stack) || String(x)).join(" ")); console.error = console.log;
  try { await type_1(m, files); } finally { console.log = log; console.error = err; }
  return out.join("\n");
}
const json_inserts = () => pg.writes.filter((w) => /INSERT INTO mag\.philips_mri_json/.test(w.q)).map((w) => w.values[2]);

test("P2-6: an aggregate INSERT that fails: no value in the console or the log, no checkpoint, the JSON row not marked processed", async () => {
  pg.writes.length = 0; pg.fail_agg = true; R.store.clear();
  const { f, m, run_log } = setup();
  fs.writeFileSync(f(TEMP), `2026-12-09${T}21:00:00${T}${VALUE}\n`);
  const out = await capture(m, [TEMP]);
  const logged = JSON.stringify(run_log.log_events);
  assert.strictEqual(json_inserts().length, 1, "the JSON row was inserted");
  assert.ok(/insertData/.test(logged), "the aggregate failure is logged");
  for (const s of [MARK, VALUE]) {
    assert.ok(!out.includes(s), `console: ${s}`);
    assert.ok(!logged.includes(s), `run log: ${s}`);
  }
  assert.deepStrictEqual([...R.store.keys()], [], "no checkpoint");
  assert.ok(!pg.writes.some((w) => /process_success = true/.test(w.q)), "the JSON row is not marked processed");
  // the next capture reads the same reading again
  pg.fail_agg = false;
  await capture(m, [TEMP]);
  assert.strictEqual(json_inserts().length, 2);
  assert.ok(R.store.has(`SME00000.${TEMP.file_name}.pos`));
  assert.ok(pg.writes.some((w) => /process_success = true/.test(w.q)));
});

test("P2-1: a file waiting for its first LF does not make other files replay", async () => {
  pg.writes.length = 0; pg.fail_agg = false; R.store.clear();
  const { f, m } = setup();
  fs.writeFileSync(f(TEMP), `2026-12-09${T}21:00:00${T}21.5`); // parseable, no LF yet
  fs.writeFileSync(f(HUM), `2026-12-09${T}21:00:00${T}40\n`);
  await capture(m, [TEMP, HUM]);
  await capture(m, [TEMP, HUM]);
  fs.appendFileSync(f(TEMP), "\n");
  await capture(m, [TEMP, HUM]);
  const rows = json_inserts().flatMap((j) => Object.entries(j).flatMap(([k, v]) => v.map((r) => `${k}@${r.host_time}`)));
  assert.deepStrictEqual(rows, ["monitor_System_HumTechRoom@21:00:00", "monitor_System_TempTechRoom@21:00:00"]);
});

test("P2-1: a file whose complete lines parse to no row is left out (an empty array failed the aggregation for every file)", async () => {
  pg.writes.length = 0; pg.fail_agg = false; R.store.clear();
  const { f, m } = setup();
  fs.writeFileSync(f(TEMP), "no reading here\n");
  fs.writeFileSync(f(HUM), `2026-12-09${T}21:00:00${T}40\n`);
  await capture(m, [TEMP, HUM]);
  await capture(m, [TEMP, HUM]);
  const rows = json_inserts().flatMap((j) => Object.entries(j).flatMap(([k, v]) => v.map((r) => `${k}@${r.host_time}`)));
  assert.deepStrictEqual(rows, ["monitor_System_HumTechRoom@21:00:00"]);
  assert.ok(json_inserts().every((j) => !(TEMP.file_name.split(".")[0] in j)));
});

test("P2-5: a checkpoint that is not written is reported by the job (W), and the next capture re-reads", async () => {
  pg.writes.length = 0; pg.fail_agg = false; R.store.clear();
  const { f, m, run_log } = setup();
  fs.writeFileSync(f(TEMP), `2026-12-09${T}21:00:00${T}21.5\n`);
  R.hooks.fail_eval = 1;
  await capture(m, [TEMP]);
  assert.ok(run_log.log_events.some((e) => e.type === "WARN" && e.note && /Monitor checkpoint not written/.test(e.note.message) && e.note.result === "failed"));
  await capture(m, [TEMP]);
  assert.strictEqual(json_inserts().length, 2, "the reading is read again (a duplicate, not a loss)");
});
