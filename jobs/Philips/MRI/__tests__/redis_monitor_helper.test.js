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
    del: async (k) => fail("DEL", [k]),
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
    // the RMMU file name is the cached value (Codex MRI round 4 P3.1)
    assert.strictEqual(await H.update_redis_last_file("SME00000", `rmmu_${MARK}.log`, "rmmu_magnet", r), false);
    assert.strictEqual(await H.get_last_cached_file("SME00000", "rmmu_magnet", r), undefined);
    const s = JSON.stringify(r.log_events);
    assert.ok(!s.includes(MARK) && !s.includes("192.0.2.10") && !s.includes("ERR "));
    assert.strictEqual(r.log_events.length, 3);
  });
}

// the helper captured initRedis at require: reload it against another stub client
function with_client(client, fn) {
  const keep = require.cache[id].exports;
  require.cache[id].exports = async () => client;
  delete require.cache[require.resolve(path.join(root, "redis/philips_monitoring"))];
  const H2 = require(path.join(root, "redis/philips_monitoring"));
  return Promise.resolve(fn(H2)).finally(() => { require.cache[id].exports = keep; });
}

test("a successful write deletes the old mark, writes the line, then the mark; true, nothing logged", async () => {
  const ops = [];
  const client = { del: async (k) => { ops.push(["del", k]); }, set: async (k, v) => { ops.push(["set", k, v]); }, quit: async () => {} };
  await with_client(client, async (H2) => {
    const r = run();
    assert.strictEqual(await H2.updateRedisLine("SME00000", "f.dat", LINE, r), true);
    assert.strictEqual(await H2.updateRedisLine("SME00000", "f.dat", LINE, r, { pos: 120, h: "abcd" }), true);
    assert.deepStrictEqual(ops, [
      ["del", "SME00000.f.dat.pos"], ["set", "SME00000.f.dat", LINE],
      ["del", "SME00000.f.dat.pos"], ["set", "SME00000.f.dat", LINE], ["set", "SME00000.f.dat.pos", '{"pos":120,"h":"abcd"}'],
    ]);
    assert.deepStrictEqual(r.log_events, []);
  });
});

test("a failed mark write: the line stays written (true), the event names the mark step and no value", async () => {
  const ops = [];
  const client = {
    del: async (k) => { ops.push(["del", k]); },
    set: async (k, v) => { if (k.endsWith(".pos")) throw new Error(`ERR SET ${k} ${v} ${MARK}`); ops.push(["set", k]); },
    quit: async () => {},
  };
  await with_client(client, async (H2) => {
    const r = run();
    assert.strictEqual(await H2.updateRedisLine("SME00000", "f.dat", LINE, r, { pos: 120, h: "abcd" }), true);
    assert.deepStrictEqual(ops, [["del", "SME00000.f.dat.pos"], ["set", "SME00000.f.dat"]]);
    assert.strictEqual(r.log_events.length, 1);
    assert.strictEqual(r.log_events[0].note.step, "mark");
    assert.ok(!JSON.stringify(r.log_events).includes(MARK));
  });
});

test("getRedisLine with_mark: { line, mark }; an unparsable or ill-typed mark is null; no line: no mark read", async () => {
  const store = {};
  const gets = [];
  const client = { get: async (k) => { gets.push(k); return k in store ? store[k] : null; }, quit: async () => {} };
  await with_client(client, async (H2) => {
    const r = run();
    store["SME00000.f.dat"] = LINE;
    store["SME00000.f.dat.pos"] = '{"pos":120,"h":"abcd"}';
    assert.deepStrictEqual(await H2.getRedisLine("SME00000", "f.dat", r, true), { line: LINE, mark: { pos: 120, h: "abcd" } });
    for (const bad of ["{", '{"pos":"120","h":"abcd"}', '{"pos":1.5,"h":"x"}', '{"pos":3}', "null", "7"]) {
      store["SME00000.f.dat.pos"] = bad;
      assert.deepStrictEqual(await H2.getRedisLine("SME00000", "f.dat", r, true), { line: LINE, mark: null }, bad);
    }
    assert.strictEqual(await H2.getRedisLine("SME00000", "f.dat", r), LINE, "without with_mark: the line, as before");
    gets.length = 0;
    assert.deepStrictEqual(await H2.getRedisLine("SME00000", "g.dat", r, true), { line: null, mark: null });
    assert.deepStrictEqual(gets, ["SME00000.g.dat"]);
  });
});
