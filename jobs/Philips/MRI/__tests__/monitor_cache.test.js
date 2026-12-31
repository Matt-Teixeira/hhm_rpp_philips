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
// the REAL redis/philips_monitoring.js over an in-memory client; `cached` lists the checkpoints that were written
const fake_redis = require("./fake_redis");
const R = fake_redis();
const store = R.store;
const cached = [];
const real_eval = R.eval;
R.eval = async (script, o) => {
  const r = await real_eval(script, o);
  if (r === 1) { const m = JSON.parse(o.arguments[3]); cached.push({ file: o.keys[0].split(".").slice(1).join("."), line: o.arguments[2], pos: m.pos, start: m.start }); }
  return r;
};
stub("redis/index.js", async () => R);
stub("redis/redisHelpers.js", { push_file_dt_queue: async () => {} });
stub("utils/logger/log.js", [async () => {}]);
stub("util/index.js", { does_file_exist: async () => true, getLastModifiedTime: async () => new Date("2026-12-28T00:00:00Z") });
const inserted = [];
stub("processing/phil_mri_monitor_data/bulk_jsonb_insert.js", async (job, run_log, [sme, json]) => { inserted.push(json); return "2026-12-28"; });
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
// a read as monitor_read.js returns it (pos: a stand-in position after the read's last line)
const as_read = (text) => (typeof text === "string" ? { text, line: Monitor.last_anchor_line(text), pos: 4000 + text.length, start: 3990 + text.length, prefix: "pfx", expect: { line: null, mark: null } } : text);
const CACHE = { anchor: "2026-12-09\t21:00:00", line: L("21:00:00", 0), mark: { pos: 120, start: 80 }, mark_state: "valid", expect: { line: null, mark: null } };
function system(delta, appended, ...rest) { // eslint-disable-line no-unused-vars
  const cache = rest.length ? rest[0] : CACHE; // undefined = a failed read
  store.clear();
  const m = new Monitor("job", { id: "SME00000", debian_server_path: "/x", monitoring_config: [] }, "run");
  m.get_redis_line = async (file, with_line) => (with_line || cache === null || cache === undefined ? cache : cache.anchor);
  m.get_monitor_delta = async (p, c) => { reads.push({ kind: "delta", cached: c }); return as_read(delta); };
  m.get_all_monitor_data = async () => { reads.push({ kind: "all" }); return as_read(delta); };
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
  const text = `${L("21:01:00", 1)}\n${L("21:02:00", 2)}\n`;
  assert.deepStrictEqual(cached, [{ file: FILE.file_name, line: L("21:02:00", 2), pos: 4000 + text.length, start: 3990 + text.length }]);
});

test("a failed aggregation caches nothing (the next capture reads the same lines)", async () => {
  cached.length = 0; agg_ok = false;
  await type_1(system(`${L("21:01:00", 1)}\n`, null), [FILE]);
  assert.deepStrictEqual(cached, []);
});

test("the delta gets the whole cache: anchor, line and position mark (Codex MRI round 4 P2.7)", async () => {
  cached.length = 0; reads.length = 0; agg_ok = true;
  await type_1(system(`${L("21:01:00", 1)}\n`, null), [FILE]);
  assert.deepStrictEqual(reads, [{ kind: "delta", cached: CACHE }]);
});

test("a read with no line carrying a device time caches nothing", async () => {
  cached.length = 0; agg_ok = true;
  await type_1(system("no time here\n", null), [FILE]);
  assert.deepStrictEqual(cached, []);
});

test("a cache that could not be read: that file is skipped (not read whole, not cached); later files are still read", async () => {
  cached.length = 0; reads.length = 0; agg_ok = true;
  await type_1(system(`${L("21:01:00", 1)}\n`, null, undefined), [FILE]);
  assert.deepStrictEqual(reads, []);
  assert.deepStrictEqual(cached, []);
  // two files: the first one's cache read fails, the second is read and cached
  const FILE2 = { ...FILE, file_name: "monitor_Spikes_NoisePower_2.dat" };
  const m = system(`${L("21:01:00", 1)}\n`, null);
  m.get_redis_line = async (file, with_line) => (file.file_name === FILE.file_name ? undefined : CACHE);
  await type_1(m, [FILE, FILE2]);
  assert.deepStrictEqual(reads.map((r) => r.kind), ["delta"]);
  assert.deepStrictEqual(cached.map((c) => c.file), [FILE2.file_name]);
});

test("end to end: real reads and the real parser over appends that repeat the cached reading (Codex MRI round 4 P2.7)", async () => {
  const fs = require("fs");
  const os = require("os");
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pmr-e2e-"));
  fs.mkdirSync(path.join(base, "monitoring"));
  const f = path.join(base, "monitoring", FILE.file_name);
  const N = (hms, v) => `2026-12-09${T}${hms}${T}${v}`;
  store.clear(); inserted.length = 0; cached.length = 0; agg_ok = true;
  const m = new Monitor("job", { id: "SME00000", debian_server_path: base, monitoring_config: [] }, "run");
  const cycles = [
    [N("21:00:00", 1), N("21:00:00", 1)],
    [N("21:00:00", 2), N("21:00:00", 1), N("21:00:01", 3)],
    [],
    [N("21:00:01", 3), N("21:00:01", 3)],
    [N("21:00:02", 4)],
  ];
  const all = [];
  for (const c of cycles) {
    if (c.length) fs.appendFileSync(f, c.join("\n") + "\n");
    all.push(...c);
    await type_1(m, [FILE]);
  }
  const values = inserted.flatMap((j) => j.monitor_Spikes_NoisePower.map((r) => `${r.host_time}=${r.avg_noise_power_per_samp}`));
  assert.deepStrictEqual(values, all.map((l) => { const [, t, v] = l.split(T); return `${t}=${v}`; }));
  assert.strictEqual(JSON.parse(store.get(`SME00000.${FILE.file_name}.pos`)).pos, fs.statSync(f).size);
});

// Codex MRI round 5 P2-2 / P2-3 (round 6: the conditional checkpoint; round 8: the cutover reads from the cached DAY)
// through the job: an idle cutover from an old line-only cache, then same-time
// appends; and a failed cache write (neither key changes), then the next captures. Nothing is skipped; the failed
// write's capture is read again (a duplicate), never lost.
test("end to end: cutover from the cached time, then a failed cache write: every reading stored, re-reads only", async () => {
  const fs = require("fs");
  const os = require("os");
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pmr-e2e2-"));
  fs.mkdirSync(path.join(base, "monitoring"));
  const f = path.join(base, "monitoring", FILE.file_name);
  const N = (hms, v) => `2026-12-09${T}${hms}${T}${v}`;
  store.clear(); inserted.length = 0; cached.length = 0; agg_ok = true;
  fs.writeFileSync(f, [N("21:00:00", 0), N("21:00:01", 1)].join("\n") + "\n");
  store.set(`SME00000.${FILE.file_name}`, N("21:00:01", 1)); // the old reader's value: a line, no mark
  const m = new Monitor("job", { id: "SME00000", debian_server_path: base, monitoring_config: [] }, "run");
  const values = () => inserted.flatMap((j) => j.monitor_Spikes_NoisePower.map((r) => `${r.host_time}=${r.avg_noise_power_per_samp}`));
  await type_1(m, [FILE]); // cutover (round 8 P2-1): from the cached day on, so that day's readings once more; the mark installed
  assert.deepStrictEqual([values(), !!store.get(`SME00000.${FILE.file_name}.pos`)], [["21:00:00=0", "21:00:01=1"], true]);
  fs.appendFileSync(f, [N("21:00:01", 2), N("21:00:02", 3)].join("\n") + "\n");
  await type_1(m, [FILE]);
  assert.deepStrictEqual(values(), ["21:00:00=0", "21:00:01=1", "21:00:01=2", "21:00:02=3"]);
  R.hooks.fail_eval = 1; // the checkpoint write is rejected: neither key changes
  fs.appendFileSync(f, [N("21:00:02", 4), N("21:00:03", 5)].join("\n") + "\n");
  await type_1(m, [FILE]); // stored, but the cache write fails
  fs.appendFileSync(f, [N("21:00:03", 6), N("21:00:04", 7)].join("\n") + "\n");
  await type_1(m, [FILE]);
  assert.deepStrictEqual(values(), ["21:00:00=0", "21:00:01=1", "21:00:01=2", "21:00:02=3", "21:00:02=4", "21:00:03=5", "21:00:02=4", "21:00:03=5", "21:00:03=6", "21:00:04=7"]);
});

// Codex MRI round 10 P2-2: an overlapping second date (shared digits) on an incoming line or on the cached line. Through
// the real reader, the real parser and the job, then a second capture of the same file: every reading stored.
test("end to end: overlapping dates on a file line or the cached line: every reading stored, across two captures", async () => {
  const fs = require("fs");
  const os = require("os");
  const values = () => inserted.flatMap((j) => j.monitor_Spikes_NoisePower.map((r) => `${r.host_date} ${r.avg_noise_power_per_samp}`));
  const N = (d, v) => `${d}${T}21:00:00${T}${v}`;
  const cases = [
    { cached: N("2026-12-10", 1), rows: [N("01-01-2026-12-10", 7), N("2026-12-11", 8)] }, // the file line: 1 Jan 2026 overlaps 10 Dec
    { cached: N("31-12-2026-12-10", 1), rows: [N("2026-12-10", 7), N("2026-12-31", 8)] }, // the cached line: 31 Dec overlaps 10 Dec
  ];
  for (const c of cases) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pmr-ov-"));
    fs.mkdirSync(path.join(base, "monitoring"));
    const f = path.join(base, "monitoring", FILE.file_name);
    store.clear(); inserted.length = 0; cached.length = 0; agg_ok = true;
    fs.writeFileSync(f, c.rows.join("\n") + "\n");
    store.set(`SME00000.${FILE.file_name}`, c.cached); // the old reader's value: a line, no mark
    const m = new Monitor("job", { id: "SME00000", debian_server_path: base, monitoring_config: [] }, "run");
    await type_1(m, [FILE]);
    await type_1(m, [FILE]);
    const got = values();
    for (const want of [c.rows[0].endsWith("7") && "2026-12-10 7", `${c.rows[1].slice(0, 10)} 8`]) assert.ok(got.includes(want), `${want} in ${JSON.stringify(got)}`);
    assert.strictEqual(JSON.parse(store.get(`SME00000.${FILE.file_name}.pos`)).pos, fs.statSync(f).size);
  }
});

// 2026-12-31: the device rewrites each monitor file nightly without its oldest day. Through the job: the checkpoint
// stores the tail, and the run after the rewrite stores only the new readings.
test("end to end: a file rewritten without its oldest day: only the new readings are stored", async () => {
  const fs = require("fs");
  const os = require("os");
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pmr-trim-"));
  fs.mkdirSync(path.join(base, "monitoring"));
  const f = path.join(base, "monitoring", FILE.file_name);
  const H = ["System Reference Number  : 00000", "Hospital name            : TEST", "------"];
  const N = (d, i) => `2026-12-${d}${T}21:00:${String(i).padStart(2, "0")}${T}${d}${i}`;
  const day = (d, n) => Array.from({ length: n }, (_, i) => N(d, i));
  store.clear(); inserted.length = 0; cached.length = 0; agg_ok = true;
  const values = () => inserted.flatMap((j) => j.monitor_Spikes_NoisePower.map((r) => `${r.host_date} ${r.host_time}`));
  fs.writeFileSync(f, [...H, ...day(29, 20), ...day(30, 20)].join("\n") + "\n");
  const m = new Monitor("job", { id: "SME00000", debian_server_path: base, monitoring_config: [] }, "run");
  await type_1(m, [FILE]);
  const mark = JSON.parse(store.get(`SME00000.${FILE.file_name}.pos`));
  assert.ok(/^[0-9a-f]{32}$/.test(mark.w) && mark.wn > 0, "the job's checkpoint stores the tail");
  const before = values().length;
  fs.writeFileSync(f, [...H, ...day(30, 20), ...day(31, 3)].join("\n") + "\n"); // the nightly rewrite, plus 3 new
  await type_1(m, [FILE]);
  assert.deepStrictEqual(values().slice(before), day(31, 3).map((l) => l.split(T).slice(0, 2).join(" ")));
  assert.strictEqual(JSON.parse(store.get(`SME00000.${FILE.file_name}.pos`)).pos, fs.statSync(f).size);
});
