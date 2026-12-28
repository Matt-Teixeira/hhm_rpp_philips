"use strict";
// Codex MRI round 2 P1.1 / P2.4: two successive captures through the STT and logcurrent jobs with the REAL range reader
// (data_acquisition/Philips_MRI_Logcurrent.js) and an in-memory Redis. A capture whose delta is one unfinished
// record stores nothing and leaves the cached offset where it was; the next capture reads the whole record.
// A delta of blank lines only is acknowledged with no insert. Database, logger base class and date helper stubbed.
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
const redis = new Map(); // `${sme}.${file}` -> offset string
let stat_calls = 0;
const txs = [];
const outside = [];
class FakeSystem {
  constructor(sysConfigData, file_config, job_id, run_log) {
    Object.assign(this, { sysConfigData, file_config, job_id, run_log, sme: sysConfigData.id, events: [] });
    Object.assign(this, { I: "I", W: "W", E: "E", cal: "cal", det: "det", cat: "cat" });
  }
  async addLogEvent(type, run_log, fn, tag, note) { this.events.push({ type, note }); }
  async getLastModifiedTime() { return new Date("2026-12-28T00:00:00Z"); }
  async push_file_dt_queue() {}
}
stub("data_acquisition/System.js", FakeSystem);
stub("redis/redisHelpers.js", {
  getRedisFileSize: async (sme, file) => (redis.has(`${sme}.${file}`) ? Number(redis.get(`${sme}.${file}`)) : null),
  getCurrentFileSize: async (sme, exec, dir, file) => { stat_calls++; return fs.statSync(path.join(dir, file)).size; },
  setRedisFileSize: async (sme, file, size) => { redis.set(`${sme}.${file}`, String(size)); },
  updateRedisFileSize: async () => { throw new Error("a fresh stat must never be stored"); },
});
stub("read/exec-file_last_mod.js", async () => "2026-12-28T00:00:00Z");
stub("read/exec-line_range.js", async () => null);
stub("utils/db/pg-pool.js", {
  any: async (q) => { outside.push(q); return []; }, none: async (q) => { outside.push(q); return []; },
  tx: async (fn) => { const qs = []; txs.push(qs); return fn({ none: async (q) => { qs.push(q); }, any: async (q) => { qs.push(q); return []; } }); },
});
stub("processing/date_processing/generateDateTimes.js", async () => new Date("2023-07-23T03:06:20Z"));
stub("util/index.js", { build_upsert_str: () => "SELECT 1" });

const LC = require("../../../../data_acquisition/Philips_MRI_Logcurrent");
const stt = require("../stt");
const logcurrent = require("../logcurrent");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmr-stt-"));
const T = "\t";
const rec = (field, msg) => ["23-JUL-2023 03:06:20.81", "SYNTH", field, "Status", "1.5", "PASS", msg].join(T);
const STT_CFG = { file_name: "STT_MAGNET.txt", parsers: ["stt_magnet"], pg_tables: ["stt_magnet"] };
const make = (cfg) => new LC({ id: "SME00000", debian_server_path: dir, time_zone_id: "America/New_York" }, cfg, "job", "run", "x");
const key = (cfg) => `SME00000.${cfg.file_name}`;

test("STT: a delta that is one unfinished record stores nothing and keeps the offset; the next capture reads it whole", async () => {
  const file = path.join(dir, STT_CFG.file_name);
  const first = rec("MMU_pressure", "one") + "\n";
  const second = rec("MMU_helium_level", "two") + "\n";
  fs.writeFileSync(file, first + second.slice(0, 3)); // 3 bytes of the second record, no newline
  redis.set(key(STT_CFG), String(Buffer.byteLength(first)));
  txs.length = 0;

  await stt(STT_CFG, make(STT_CFG));
  assert.deepStrictEqual([txs.length, redis.get(key(STT_CFG))], [0, String(Buffer.byteLength(first))], "capture 1 acknowledged unread bytes");

  fs.appendFileSync(file, second.slice(3)); // the writer finishes the record
  await stt(STT_CFG, make(STT_CFG));
  assert.strictEqual(txs.length, 1);
  assert.ok(/MMU_helium_level|mmu_helium_level/.test(txs[0][0]), "capture 2 read the whole record");
  assert.ok(!/MMU_pressure/.test(txs[0][0]), "the first record was read again");
  assert.strictEqual(redis.get(key(STT_CFG)), String(Buffer.byteLength(first + second)));
});

test("STT: a short file after a rotation with no complete line keeps the old offset", async () => {
  const file = path.join(dir, STT_CFG.file_name);
  fs.writeFileSync(file, "23-JUL"); // smaller than the cached offset: a rotation, no complete line yet
  redis.set(key(STT_CFG), "5000");
  txs.length = 0;
  await stt(STT_CFG, make(STT_CFG));
  assert.deepStrictEqual([txs.length, redis.get(key(STT_CFG))], [0, "5000"]);
});

test("logcurrent: a delta of blank lines only is acknowledged without an insert (was: an empty insert threw every capture)", async () => {
  const cfg = { file_name: "logcurrent.log", parsers: ["mri_logcurrent"], pg_tables: ["philips_mri_logcurrent"] };
  const file = path.join(dir, cfg.file_name);
  fs.writeFileSync(file, "\n\n\r\n");
  redis.delete(key(cfg));
  txs.length = 0; outside.length = 0;
  const S = make(cfg);
  await logcurrent(cfg, S, "2026-12-28T00:00:00Z");
  assert.ok(!S.events.some((e) => e.type === "E"), "an error");
  assert.deepStrictEqual([txs.length, outside.length, redis.get(key(cfg))], [0, 0, "4"]);
  // and a later unfinished line keeps that offset
  fs.appendFileSync(file, "2026-12-28 00:00");
  await logcurrent(cfg, make(cfg), "2026-12-28T00:01:00Z");
  assert.deepStrictEqual([txs.length, redis.get(key(cfg))], [0, "4"]);
});
