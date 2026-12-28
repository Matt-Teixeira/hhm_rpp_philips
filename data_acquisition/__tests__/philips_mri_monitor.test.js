"use strict";
// Q10 (PLAN-PHILIPS-MRI-INSIGHTS.md): device-written NUL bytes must not reach run-log notes or the
// cached Redis line. Redis, the logger and the tail helper are stubbed: nothing is read or written.
const test = require("node:test");
const assert = require("assert");
const path = require("path");

const root = path.join(__dirname, "..", "..");
const calls = { logs: [], redis_set: [] };
let redis_value = null;
let tail_value = null;

function stub(rel, exports) {
  const id = require.resolve(path.join(root, rel));
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
stub("redis/philips_monitoring.js", {
  getRedisLine: async () => redis_value,
  updateRedisLine: async (sme, file, line) => calls.redis_set.push({ sme, file, line }),
});
stub("utils/logger/log.js", [async (type, run_log, fn, tag, note) => calls.logs.push(JSON.parse(JSON.stringify(note)))]);
stub("read/exec-tail-last-line.js", async () => tail_value);

const Monitor = require("../Philips_MRI_Monitor");
const { strip_nul } = Monitor;

const NUL = "\u0000";
const LINE = "2026-12-09\t21:22:27\t0\t00000\t 4.2";
const has_nul = (o) => JSON.stringify(o).includes("\\u0000");

function reset() {
  calls.logs.length = 0;
  calls.redis_set.length = 0;
}
const quiet = () => {
  const log = console.log;
  console.log = () => {};
  return () => (console.log = log);
};

test("strip_nul: removes every NUL, leaves the rest", () => {
  assert.strictEqual(strip_nul(NUL.repeat(40) + LINE), LINE);
  assert.strictEqual(strip_nul("a" + NUL + "b" + NUL), "ab");
  assert.strictEqual(strip_nul(LINE), LINE);
  assert.strictEqual(strip_nul(null), null);
  assert.strictEqual(strip_nul(undefined), undefined);
  assert.strictEqual(strip_nul(""), "");
});

test("get_last_monitor_line: no NUL in the log notes or the cached line", async () => {
  reset();
  tail_value = NUL.repeat(72) + LINE;
  const m = new Monitor("job", { id: "SME00000" }, "run");
  const restore = quiet();
  try {
    await m.get_last_monitor_line("/x/monitor_magnet_quench.dat", "monitor_magnet_quench.dat");
  } finally {
    restore();
  }
  assert.deepStrictEqual(calls.redis_set, [{ sme: "SME00000", file: "monitor_magnet_quench.dat", line: LINE }]);
  assert.ok(calls.logs.length >= 2);
  assert.ok(!calls.logs.some(has_nul), "a log note carries a NUL");
});

test("get_redis_line: an old cached value with NUL logs clean and still yields its datetime", async () => {
  reset();
  redis_value = NUL.repeat(25) + LINE;
  const m = new Monitor("job", { id: "SME00000" }, "run");
  const got = await m.get_redis_line({ file_name: "monitor_magnet_quench.dat" });
  assert.strictEqual(got, "2026-12-09\t21:22:27");
  assert.ok(!calls.logs.some(has_nul), "a log note carries a NUL");
});

test("get_redis_line: unchanged for a clean value, null for missing", async () => {
  reset();
  const m = new Monitor("job", { id: "SME00000" }, "run");
  redis_value = LINE;
  assert.strictEqual(await m.get_redis_line({ file_name: "f.dat" }), "2026-12-09\t21:22:27");
  redis_value = null;
  assert.strictEqual(await m.get_redis_line({ file_name: "f.dat" }), null);
  redis_value = NUL.repeat(3);
  assert.strictEqual(await m.get_redis_line({ file_name: "f.dat" }), null); // all-NUL = empty
});

test("update_redis_monitor_line: strips before caching; null still skipped by the writer", async () => {
  reset();
  const m = new Monitor("job", { id: "SME00000" }, "run");
  await m.update_redis_monitor_line("f.dat", LINE + NUL);
  await m.update_redis_monitor_line("f.dat", null);
  assert.deepStrictEqual(calls.redis_set.map((c) => c.line), [LINE, null]);
  assert.ok(!calls.logs.some(has_nul));
});
