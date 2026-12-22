"use strict";
// Philips MRI logcurrent cursor handling (data_acquisition/Philips_MRI_Logcurrent.js getFileData):
// - no cursor (Redis key absent): for logcurrent.log, seed it at the measured size with SET NX, read
//   nothing, WARN once; for STT_MAGNET.txt (same class, RMMU stt_magnet step) read the whole file as before;
// - cursor 0, or a file smaller than its cursor (rotated): read the whole file, and ONLY that (the old
//   code also ran the delta read, which replaced it with the last |delta| bytes);
// - cursor behind the size: read the delta;
// - Redis read failed (undefined): never seed, read nothing.
// Redis, tail, the DB and the logger are in-memory stubs; the log file is a synthetic temp file.
const test = require("node:test");
const assert = require("assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "../..");
const at = (rel) => require.resolve(path.join(ROOT, rel));
const stub = (rel, exports) => { require.cache[at(rel)] = { id: at(rel), filename: at(rel), loaded: true, exports }; };

const state = {};
const reset = (o = {}) => Object.assign(state, {
  prev: null, size: 0, seedReply: true, seedThrows: false,
  seeds: [], tails: [], sizeUpdates: [], inserts: [], logs: [], ...o
});
reset();

stub("redis/redisHelpers.js", {
  getRedisFileSize: async () => state.prev,
  getCurrentFileSize: async () => state.size,
  updateRedisFileSize: async (sme) => { state.sizeUpdates.push(sme); },
  seedRedisFileSize: async (sme, file, size) => {
    if (state.seedThrows) throw new Error("redis down (test)");
    state.seeds.push({ sme, file, size });
    return state.seedReply;
  },
  push_file_dt_queue: async () => {}
});
stub("read/exec-tail.js", async (_p, delta, file) => {
  state.tails.push(delta);
  const buf = fs.readFileSync(file);
  return buf.subarray(Math.max(0, buf.length - Math.abs(delta)));
});
stub("read/exec-file_last_mod.js", async () => "2026-12-22 18:00:00");
stub("util/isFileModified.js", { getLastModifiedTime: async () => new Date("2026-12-22T18:00:00Z") });
stub("utils/db/pg-pool.js", { any: async (q) => { state.inserts.push(String(q)); return []; } });
stub("processing/date_processing/generateDateTimes.js", async () => "2026-12-22T18:00:00.000Z");
stub("utils/logger/log.js", [async (type, _run, func, _tag, note, error) => {
  state.logs.push({ type, func, message: note && note.message, error: error && String(error) });
}]);

const LOGCURRENT = require(path.join(ROOT, "data_acquisition/Philips_MRI_Logcurrent.js"));
const phil_mri_logcurrent = require(path.join(ROOT, "jobs/Philips/MRI/logcurrent.js"));

const LINES = ["first line of the new file", "second line", "third line"];
function system(prop = "logcurrent") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mri-logcurrent-"));
  fs.writeFileSync(path.join(dir, "logcurrent.log"), LINES.join("\n") + "\n");
  process.env.DATA_STORE_DEV = path.dirname(dir);
  const sme = path.basename(dir);
  const file_config = { file_name: "logcurrent.log", dir_name: "logcurrent", parsers: ["no_such_parser"], pg_tables: ["log.philips_mri_logcurrent"] };
  return new LOGCURRENT({ id: sme, debian_server_path: dir, time_zone_id: "America/New_York" }, file_config, "job", { log_events: [] }, prop);
}
async function prepare(o, prop) {
  reset(o);
  const s = system(prop);
  await s.getRedisFileSize();
  await s.getCurrentFileSize();
  await s.getFileData();
  return s;
}
const lines = async (fd) => { const out = []; for await (const l of fd) out.push(l); return out; };
const byType = (t) => state.logs.filter((l) => l.type === t);

test("no cursor: seeded at the measured size with SET NX, nothing read, one WARN", async () => {
  const s = await prepare({ prev: null, size: 250_000_000 });
  assert.deepStrictEqual(state.seeds, [{ sme: s.sme, file: "logcurrent.log", size: 250_000_000 }]);
  assert.strictEqual(s.file_data, null);
  assert.deepStrictEqual(state.tails, []);
  const warns = byType("WARN").filter((l) => l.func === "PHILIPS_MRI_LOGCURRENT: seedCursor");
  assert.strictEqual(warns.length, 1);
  assert.match(warns[0].message, /seeded at the current size \(250000000 bytes\)/);
  assert.deepStrictEqual(byType("ERROR"), []);
});

test("no cursor, but one appeared before the seed (NX not set): left as is, INFO, nothing read", async () => {
  const s = await prepare({ prev: null, size: 5000, seedReply: false });
  assert.strictEqual(s.file_data, null);
  assert.deepStrictEqual(byType("WARN").filter((l) => l.func.endsWith("seedCursor")), []);
  assert.strictEqual(state.logs.filter((l) => l.type === "INFO" && l.func.endsWith("seedCursor")).length, 1);
});

test("no cursor and the seed fails: ERROR, nothing read", async () => {
  const s = await prepare({ prev: null, size: 5000, seedThrows: true });
  assert.strictEqual(s.file_data, null);
  assert.strictEqual(byType("ERROR").filter((l) => l.func.endsWith("seedCursor")).length, 1);
});

test("Redis read failed (undefined): never seeded, nothing read", async () => {
  const s = await prepare({ prev: undefined, size: 5000 });
  assert.deepStrictEqual(state.seeds, []);
  assert.deepStrictEqual(state.tails, []);
  assert.ok(!s.file_data);
});

test("STT_MAGNET.txt (the RMMU families' stt_magnet step) never seeds: no cursor still reads the whole file", async () => {
  const s = await prepare({ prev: null, size: 100 }, "stt_magnet");
  assert.deepStrictEqual(state.seeds, []);
  assert.deepStrictEqual(state.tails, []);
  assert.deepStrictEqual(await lines(s.file_data), LINES);
});

test("STT_MAGNET.txt rotated: the whole new file, no tail read (the rotation fix covers both users)", async () => {
  const s = await prepare({ prev: 31_207_153, size: 6_422_528 }, "stt_magnet");
  assert.deepStrictEqual(state.tails, []);
  assert.deepStrictEqual(await lines(s.file_data), LINES);
});

test("cursor 0: the whole file is read", async () => {
  const s = await prepare({ prev: 0, size: 100 });
  assert.deepStrictEqual(state.seeds, []);
  assert.deepStrictEqual(state.tails, []);
  assert.deepStrictEqual(await lines(s.file_data), LINES);
});

test("rotated (file smaller than its cursor): the whole new file, and no tail read replacing it", async () => {
  const s = await prepare({ prev: 22_860_310, size: 14_758_963 });
  assert.deepStrictEqual(state.tails, [], "the delta read must not run on a negative delta");
  assert.deepStrictEqual(await lines(s.file_data), LINES, "starts at the first line of the new file");
});

test("cursor behind the size: only the delta is read", async () => {
  const s = await prepare({ prev: 10, size: 40 });
  assert.deepStrictEqual(state.tails, [30]);
  assert.ok(Array.isArray(s.file_data));
  assert.deepStrictEqual(state.seeds, []);
});

test("job: with no cursor, a run seeds and stops: no insert, no cursor update, no offline_hhm_conn upsert", async () => {
  reset({ prev: null, size: 245_000_000 });
  const s = system();
  await phil_mri_logcurrent(s.file_config, s, "2026-12-22T18:00:00.000Z");
  assert.strictEqual(state.seeds.length, 1);
  assert.deepStrictEqual(state.inserts, []);
  assert.deepStrictEqual(state.sizeUpdates, []);
  assert.deepStrictEqual(byType("ERROR"), []);
});
