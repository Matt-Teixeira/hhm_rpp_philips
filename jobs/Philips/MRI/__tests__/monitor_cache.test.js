"use strict";
// Codex MRI round 2 P2.5: the monitor job caches the last line of the read that produced the stored rows, and nothing
// on an empty delta. It used to cache a separate `tail -1`, taken after the read: a line appended in between was
// cached unread, and the next delta started after it. Redis, the logger, the insert and the aggregation are stubbed.
const test = require("node:test");
const assert = require("assert");
const path = require("path");

const root = path.join(__dirname, "..", "..", "..", "..");
function stub(rel, exports) {
  const id = require.resolve(path.join(root, rel));
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
const cached = [];
stub("redis/philips_monitoring.js", { getRedisLine: async () => null, updateRedisLine: async (sme, file, line) => { cached.push({ file, line }); } });
stub("redis/redisHelpers.js", { push_file_dt_queue: async () => {} });
stub("utils/logger/log.js", [async () => {}]);
stub("util/index.js", { does_file_exist: async () => true, getLastModifiedTime: async () => new Date("2026-12-28T00:00:00Z") });
stub("processing/phil_mri_monitor_data/bulk_jsonb_insert.js", async () => "2026-12-28");
let agg_ok = true;
stub("jobs/Philips/MRI/insert_display_data.js", async () => agg_ok);
stub("util/phil_mri_monitor_helpers.js", { update_jsonb_state: async () => {} });

const Monitor = require("../../../../data_acquisition/Philips_MRI_Monitor");
const type_1 = require("../monitoring/type_1");

const T = "\t";
const L = (hms, v) => `2026-12-09${T}${hms}${T}${v}`;
const FILE = { file_name: "monitor_Spikes_NoisePower.dat", parsers: ["monitor_Spikes_NoisePower"] };

// delta: what get_monitor_delta returns; appended: a line written after the read (no later lookup may cache it)
const reads = [];
function system(delta, appended, ...rest) { // eslint-disable-line no-unused-vars
  const cache = rest.length ? rest[0] : { anchor: "2026-12-09\t21:00:00", line: L("21:00:00", 0) }; // undefined = a failed read
  const m = new Monitor("job", { id: "SME00000", debian_server_path: "/x", monitoring_config: [] }, "run");
  m.get_redis_line = async (file, with_line) => (with_line || cache === null || cache === undefined ? cache : cache.anchor);
  m.get_monitor_delta = async (p, anchor, line) => { reads.push({ kind: "delta", anchor, line }); return delta; };
  m.get_all_monitor_data = async () => { reads.push({ kind: "all" }); return delta; };
  return m;
}

test("an empty delta (anchor found, nothing after it) leaves the cache as it is", async () => {
  cached.length = 0; agg_ok = true;
  await type_1(system(null, L("21:05:00", 9)), [FILE]);
  assert.deepStrictEqual(cached, []);
});

test("after a stored read the cache is that read's last line, not a line appended since", async () => {
  cached.length = 0; agg_ok = true;
  await type_1(system(`${L("21:01:00", 1)}\n${L("21:02:00", 2)}\n`, L("21:03:00", 3)), [FILE]);
  assert.deepStrictEqual(cached, [{ file: FILE.file_name, line: L("21:02:00", 2) }]);
});

test("a failed aggregation caches nothing (the next capture reads the same lines)", async () => {
  cached.length = 0; agg_ok = false;
  await type_1(system(`${L("21:01:00", 1)}\n`, null), [FILE]);
  assert.deepStrictEqual(cached, []);
});

test("the delta gets the cached anchor and the cached line (Codex MRI round 3 P2.5)", async () => {
  cached.length = 0; reads.length = 0; agg_ok = true;
  await type_1(system(`${L("21:01:00", 1)}\n`, null), [FILE]);
  assert.deepStrictEqual(reads, [{ kind: "delta", anchor: "2026-12-09\t21:00:00", line: L("21:00:00", 0) }]);
});

test("a cache that could not be read: that file is skipped (not read whole, not cached); later files are still read", async () => {
  cached.length = 0; reads.length = 0; agg_ok = true;
  await type_1(system(`${L("21:01:00", 1)}\n`, null, undefined), [FILE]);
  assert.deepStrictEqual(reads, []);
  assert.deepStrictEqual(cached, []);
  // two files: the first one's cache read fails, the second is read and cached
  const FILE2 = { ...FILE, file_name: "monitor_Spikes_NoisePower_2.dat" };
  const m = system(`${L("21:01:00", 1)}\n`, null);
  m.get_redis_line = async (file, with_line) => (file.file_name === FILE.file_name ? undefined : { anchor: "2026-12-09\t21:00:00", line: L("21:00:00", 0) });
  await type_1(m, [FILE, FILE2]);
  assert.deepStrictEqual(reads.map((r) => r.kind), ["delta"]);
  assert.deepStrictEqual(cached.map((c) => c.file), [FILE2.file_name]);
});
