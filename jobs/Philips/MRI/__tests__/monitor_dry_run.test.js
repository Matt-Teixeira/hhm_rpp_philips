"use strict";
// Codex MRI round 6 P1-1: DRY_RUN=1 through the REAL job (reader, parser, JSON insert, aggregation, Redis helper),
// the pool and the Redis client wrapped by util/dry_run.js as install() and redis/index.js wrap them. The WHOLE trace
// file (Postgres and Redis records) must not hold a reading's text. Runs in a temp folder (./dry_run_output).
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
const sent = [];
const pool = { any: async (q) => { sent.push(q); return []; }, none: async (q) => { sent.push(q); }, result: async (q) => { sent.push(q); return { rowCount: 1 }; } };
stub("utils/db/pg-pool.js", pool);
const fake_redis = require("./fake_redis");
const R = fake_redis();
stub("redis/redisHelpers.js", { push_file_dt_queue: async () => {} });
stub("read/exec-file_last_mod.js", async () => "2026-12-28T00:00:00Z");

test("DRY_RUN: a monitor capture leaves no reading text anywhere in the trace; nothing is written", async () => {
  const keep = { cwd: process.cwd(), dry: process.env.DRY_RUN, pgo: process.env.PGOPTIONS };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmr-dryjob-"));
  try {
    process.env.DRY_RUN = "1";
    const { guardPg, guardRedis } = require(path.join(root, "util/dry_run"));
    guardPg(pool);
    stub("redis/index.js", async () => guardRedis(R));
    const Monitor = require("../../../../data_acquisition/Philips_MRI_Monitor");
    const type_1 = require("../monitoring/type_1");
    fs.mkdirSync(path.join(dir, "monitoring"));
    const FILE = { file_name: "monitor_Spikes_ScanName.dat", parsers: ["monitor_Spikes_ScanName"] };
    fs.writeFileSync(path.join(dir, "monitoring", FILE.file_name), `2026-12-09\t21:00:00\t${MARK} scan\n`);
    const TEMP = { file_name: "monitor_System_TempTechRoom.dat", parsers: ["monitor_System_TempTechRoom"] };
    fs.writeFileSync(path.join(dir, "monitoring", TEMP.file_name), "2026-12-09\t21:00:00\t21.5\n");
    const config = [{ file_name: FILE.file_name, column_name: "scan_name", agg: "max" }, { file_name: TEMP.file_name, column_name: "tech_room_temp_value", agg: "max" }];
    const run_log = { run_id: "r", log_events: [] };
    const m = new Monitor("job", { id: "SME00000", debian_server_path: dir, monitoring_config: config, time_zone_id: "UTC" }, run_log);
    process.chdir(dir);
    const log = console.log; console.log = () => {};
    try { await type_1(m, [FILE, TEMP]); } finally { console.log = log; }
    const out = path.join(dir, "dry_run_output");
    const trace = fs.readdirSync(out).map((f) => fs.readFileSync(path.join(out, f), "utf8")).join("");
    assert.match(trace, /INSERT mag\.philips_mri_json/, "the JSON insert was recorded");
    assert.match(trace, /-- \[redis\] EVAL /, "the checkpoint was recorded");
    assert.ok(!trace.includes(MARK), trace);
    assert.ok(!JSON.stringify(run_log.log_events).includes(MARK));
    assert.ok(sent.every((q) => /^\s*SELECT/i.test(q)), "only reads reached the pool");
    assert.deepStrictEqual([...R.store.keys()], [], "nothing reached Redis");
  } finally {
    process.chdir(keep.cwd);
    if (keep.dry === undefined) delete process.env.DRY_RUN; else process.env.DRY_RUN = keep.dry;
    if (keep.pgo === undefined) delete process.env.PGOPTIONS; else process.env.PGOPTIONS = keep.pgo;
  }
});
