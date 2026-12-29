"use strict";
// Codex MRI round 3 P1.1: the REAL redis/philips_monitoring.js helpers and the REAL logger (utils/logger/log.js),
// with a Redis client stub that rejects. No serialised run-log event may carry the cached value, the error message,
// or the command's arguments, and a failed call must not throw a second error.
const test = require("node:test");
const assert = require("assert");
const path = require("path");

const root = path.join(__dirname, "..", "..", "..", "..");
const MARK = "MARKERzz9";
let mode = "reject"; // reject: get / set reject; connect: initRedis rejects; quit: quit rejects too
const quits = [];
const id = require.resolve(path.join(root, "redis/index.js"));
require.cache[id] = { id, filename: id, loaded: true, exports: async () => {
  if (mode === "connect") throw Object.assign(new Error(`connect ECONNREFUSED 192.0.2.10:6379 ${MARK}`), { code: "ECONNREFUSED" });
  const fail = (cmd, args) => { const e = new Error(`ERR ${cmd} ${args.join(" ")}`); e.command = { name: cmd, args }; throw e; };
  return {
    get: async (k) => fail("GET", [k]),
    set: async (k, v) => fail("SET", [k, v]),
    quit: async () => { quits.push(1); if (mode === "quit") throw new Error(`quit ${MARK}`); },
  };
} };

// the logger's module loads the DB pool (for dbInsertLogEvents, not used here): stub the pool only
for (const rel of ["utils/db/pg-pool.js"]) { const p = require.resolve(path.join(root, rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports: {} }; }
const [addLogEvent] = require(path.join(root, "utils/logger/log"));
const H = require(path.join(root, "redis/philips_monitoring"));
const run = () => ({ run_id: "r", log_events: [] });
const LINE = `2026-12-09\t21:21:00\t0\t${MARK}`;
void addLogEvent;

for (const m of ["reject", "quit", "connect"]) {
  test(`${m}: updateRedisLine logs the length only, returns false, no second throw`, async () => {
    mode = m; quits.length = 0;
    const r = run();
    assert.strictEqual(await H.updateRedisLine("SME00000", "f.dat", LINE, r), false);
    const s = JSON.stringify(r.log_events);
    assert.ok(!s.includes(MARK), "the cached line, the message or the arguments reached the log");
    assert.ok(!s.includes("192.0.2.10"));
    assert.strictEqual(r.log_events.length, 1);
    assert.strictEqual(r.log_events[0].note.line_length, LINE.length);
    assert.match(r.log_events[0].err_msg, /^Error( E[A-Z]+)? in updateRedisLine\n {4}at /);
    assert.strictEqual(quits.length, m === "connect" ? 0 : 1);
  });

  test(`${m}: the other three helpers log no value and do not throw`, async () => {
    mode = m;
    const r = run();
    assert.strictEqual(await H.getRedisLine("SME00000", `f${MARK}.dat`.replace(MARK, ""), r), undefined);
    assert.strictEqual(await H.update_redis_last_file("SME00000", "rmmu_x.log", "rmmu_magnet", r), false);
    assert.strictEqual(await H.get_last_cached_file("SME00000", "rmmu_magnet", r), undefined);
    const s = JSON.stringify(r.log_events);
    assert.ok(!s.includes(MARK) && !s.includes("192.0.2.10") && !s.includes("ERR "));
    assert.strictEqual(r.log_events.length, 3);
  });
}

test("a successful write returns true and logs nothing", async () => {
  const keep = require.cache[id].exports;
  const sets = [];
  require.cache[id].exports = async () => ({ set: async (k, v) => { sets.push([k, v]); }, quit: async () => {} });
  try {
    // the helper captured initRedis at require: reload it against the new stub
    delete require.cache[require.resolve(path.join(root, "redis/philips_monitoring"))];
    const H2 = require(path.join(root, "redis/philips_monitoring"));
    const r = run();
    assert.strictEqual(await H2.updateRedisLine("SME00000", "f.dat", LINE, r), true);
    assert.deepStrictEqual(sets, [["SME00000.f.dat", LINE]]);
    assert.deepStrictEqual(r.log_events, []);
  } finally { require.cache[id].exports = keep; }
});
