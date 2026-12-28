"use strict";
// load.js against stubbed connections (no DB): Codex MRI-1/2 P2-7, P2-8, P2-9, P2-13, P3-3.
const test = require("node:test");
const assert = require("node:assert");
const L = require("../load");
const { REGISTRY } = require("../rules");

test("Codex P2-9: 150,000 one-row groups, one batch: no RangeError, linear, the watermark is the next unread id - 1", () => {
  const N = 150000;
  const listed = [], totals = new Map();
  for (let i = 0; i < N; i++) {
    listed.push({ system_id: "S", g: `g${i}`, min_id: String(1000 + i), max_id: String(1000 + i) });
    totals.set(`S|g${i}`, { n: 1, max_id: 1000 + i });
  }
  const t0 = Date.now();
  const one = L.plan_batches(listed, totals, new Map(), 999, { batch_rows: 1, max_batches: 1 });
  assert.deepStrictEqual([one.batches.length, one.batches[0].watermark, one.left_groups, one.left_rows], [1, 1000, N - 1, N - 1]);
  const all = L.plan_batches(listed, totals, new Map(), 999, { batch_rows: 1 });
  assert.deepStrictEqual([all.batches.length, all.batches[N - 1].watermark, all.batches[N - 2].watermark], [N, 1000 + N - 1, 1000 + N - 2]);
  assert.ok(Date.now() - t0 < 5000, `planning took ${Date.now() - t0} ms`);
});

// a connection stub: answers by SQL text
function conn(answers, log = []) {
  const pick = (sql) => { for (const [re, v] of answers) if (re.test(sql)) return typeof v === "function" ? v(sql) : v; throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`); };
  const c = {
    log,
    async one(sql, p) { log.push(sql); return pick(sql); },
    async oneOrNone(sql, p) { log.push(sql); return pick(sql); },
    async any(sql, p) { log.push(sql); return pick(sql); },
    async none(sql, p) { log.push(sql); },
    async tx(mode, fn) { if (typeof mode === "function") { fn = mode; mode = null; } log.push({ tx: mode }); return fn(c); },
  };
  return c;
}

test("Codex P2-9: the regular path refuses an empty watermark (the backfill sets it); nothing is listed", async () => {
  const c = conn([[/FROM insight.job_state/, null]]);
  await assert.rejects(L.extract_step(c, { run_id: "r" }), /no watermark .*backfill/);
  assert.ok(!c.log.some((q) => typeof q === "string" && /GROUP BY system_id, capture_datetime/.test(q)), "listed the history");
});

test("Codex P2-7: every batch runs in one REPEATABLE READ transaction", async () => {
  const groups = [{ system_id: "S", g: "2026-12-28T00:18:00.000000Z", min_id: "101", max_id: "102" }];
  const c = conn([
    [/FROM insight.job_state/, { watermark_id: "100" }],
    [/WHERE id > \$1/, groups],
    [/unnest\(\$1::text\[\], \$2::timestamptz\[\]\) AS k/, [{ system_id: "S", g: groups[0].g, n: 2, max_id: "102" }]],
    [/FROM insight.philips_mri_captures/, []],
    [/DELETE FROM insight.philips_mri_tallies/, []],
    [/GROUP BY 1, 2, 3, 4/, [{ day: "2026-12-27", event_type: "I", subsystem: "RECON", row_type: "D", n: 2, min_id: "101", max_id: "102", lo: "2026-12-27T10:00:00.000000", hi: "2026-12-27T10:00:01.000000" }]],
    [/ILIKE ANY/, []],
  ]);
  const r = await L.extract_step(c, { run_id: "r" });
  assert.strictEqual(r.watermark, 102);
  const txs = c.log.filter((q) => q && q.tx !== undefined);
  assert.strictEqual(txs[0].tx, L.rr_tx, "the batch transaction");
  assert.match(txs[0].tx.mode.begin(), /isolation level repeatable read/i);
});

test("Codex P2-8: reconcile starts at the earlier of now - days and a day before the last successful reconcile; --from wins", () => {
  const now = new Date("2026-12-28T12:00:00Z");
  assert.strictEqual(L.reconcile_since(now, 3, null), "2026-12-25T12:00:00.000Z");
  assert.strictEqual(L.reconcile_since(now, 3, "2026-12-27T11:00:00Z"), "2026-12-25T12:00:00.000Z", "a recent reconcile: the 3 days");
  assert.strictEqual(L.reconcile_since(now, 3, "2026-12-20T06:00:00Z"), "2026-12-19T06:00:00.000Z", "after a gap the window reaches back");
  assert.strictEqual(L.reconcile_since(now, 3, "2026-12-20T06:00:00Z", "2026-11-01T00:00:00.000Z"), "2026-11-01T00:00:00.000Z");
});

test("Codex P2-8: reconcile_plan reads the last successful reconcile and lists the groups since then", async () => {
  let since = null;
  const c = conn([
    [/job_name = \$1/, (sql) => null],
    [/capture_datetime >= \$1::timestamptz AND/, (sql) => []],
    [/FROM insight.philips_mri_captures/, []],
  ]);
  c.oneOrNone = async (sql, p) => (p[0] === L.RECONCILE_JOB ? { last_run_status: "ok", last_run_started_at: "2026-12-10T00:00:00Z" } : { watermark_id: "5" });
  const any = c.any;
  c.any = async (sql, p) => { if (/capture_datetime >= \$1::timestamptz AND/.test(sql)) since = p[0]; return any(sql, p); };
  const r = await L.reconcile_plan(c, { now: new Date("2026-12-28T00:00:00Z") });
  assert.deepStrictEqual([since, r.since, r.watermark], ["2026-12-09T00:00:00.000Z", "2026-12-09T00:00:00.000Z", 5]);
});

const catalog_rows = (visible = () => false) => REGISTRY.map((r) => ({ metric_key: r.key, category: r.category, value_kind: r.value_kind, unit: r.unit,
  model_specific: r.model_specific, customer_visible: visible(r.key), rule_version: r.version }));

test("Codex P2-13: the catalog check compares customer_visible (every pmr.* metric is internal)", async () => {
  assert.strictEqual((await L.catalog_diff(conn([[/metric_catalog/, catalog_rows()]]))).ok, true);
  const d = await L.catalog_diff(conn([[/metric_catalog/, catalog_rows((k) => k === "pmr.fatal")]]));
  assert.strictEqual(d.ok, false);
  assert.deepStrictEqual(d.extra.map((x) => x.split("|")[0]), ["pmr.fatal"]);
});

test("Codex P2-13 / P3-3: apply refuses version 13 without the facts table, and a watermark with no captures row", async () => {
  process.env.INSIGHT_PG_USER = "insight_writer";
  const base = (has_013, w, any_capture) => conn([
    [/current_user AS u/, { u: "insight_writer", su: false, can_read_0: true, has_013 }],
    [/schema_migrations/, { v: 13 }],
    [/any_capture/, { w, any_capture }],
    [/metric_catalog/, catalog_rows()],
  ]);
  await assert.rejects(L.preflight(base(false, null, false), { mode: "apply" }), /philips_mri_facts is missing/);
  await assert.rejects(L.preflight(base(true, "500", false), { mode: "apply" }), /watermark 500 but philips_mri_captures is empty/);
  const ok = await L.preflight(base(true, "500", true), { mode: "apply" });
  assert.deepStrictEqual([ok.schema_version, ok.catalog.ok], [13, true]);
  assert.strictEqual((await L.preflight(base(true, null, false), { mode: "apply" })).catalog.ok, true, "a first run: no job row yet");
});

test("preflight: every source table the run reads needs SELECT (the magnet extract names its two)", async () => {
  const c = conn([[/current_user AS u/, (sql) => ({ u: "insight_writer", su: false, can_read_0: true, can_read_1: false, has_013: true, sql })]]);
  await assert.rejects(L.preflight(c, { mode: "dry-run", sources: ["mag.philips_mri_rmmu_magnet", "log.stt_magnet"] }), /no SELECT on log\.stt_magnet/);
  assert.match(c.log[0], /has_table_privilege\('mag\.philips_mri_rmmu_magnet', 'SELECT'\) AS can_read_0, has_table_privilege\('log\.stt_magnet', 'SELECT'\) AS can_read_1/);
  await assert.rejects(L.preflight(c, { mode: "dry-run", sources: ["x; drop"] }), /source table name/);
});

// ---------------------------------------------------------------- backfill (plan §9.4)
test("backfill_days: [from, to) by UTC day, resumes after done_through, nothing once through the range", () => {
  assert.deepStrictEqual(L.backfill_days("2026-07-30", "2026-08-02"), ["2026-07-30", "2026-07-31", "2026-08-01"]);
  assert.deepStrictEqual(L.backfill_days("2026-07-30", "2026-08-02", "2026-07-30"), ["2026-07-31", "2026-08-01"]);
  assert.deepStrictEqual(L.backfill_days("2026-07-30", "2026-08-02", "2026-07-01"), ["2026-07-30", "2026-07-31", "2026-08-01"]);
  assert.deepStrictEqual(L.backfill_days("2026-07-30", "2026-08-02", "2026-08-01"), []);
  assert.deepStrictEqual(L.backfill_days("2026-07-30", "2026-08-02", "2026-09-01"), []);
  assert.strictEqual(L.next_day("2028-02-28"), "2028-02-29");
});

// a backfill stub: day -> groups; every group has one I row; job rows kept in memory
function bf_conn(byDay, { fail_on = null, job = null } = {}) {
  const jobs = { [L.BACKFILL_JOB]: job };
  const writes = [];
  const g_of = (d, i) => `${d}T0${i}:00:00.000000Z`;
  const c = conn([
    [/FROM insight.job_state/, () => jobs.__read],
    [/capture_datetime >= \$1::timestamptz AND capture_datetime < \$2/, () => byDay[c.day] || []],
    [/unnest\(\$1::text\[\], \$2::timestamptz\[\]\) AS k/, () => (byDay[c.day] || []).map((x) => ({ system_id: x.system_id, g: x.g, n: 1, max_id: x.max_id }))],
    [/FROM insight.philips_mri_captures/, []],
    [/DELETE FROM insight.philips_mri_tallies/, []],
    [/GROUP BY 1, 2, 3, 4/, () => { if (fail_on && c.day === fail_on) throw new Error("boom"); return [{ day: c.day, event_type: "I", subsystem: "RECON", row_type: "D", n: 1, min_id: "1", max_id: "1", lo: `${c.day}T01:00:00.000000`, hi: `${c.day}T01:00:00.000000` }]; }],
    [/ILIKE ANY/, []],
  ]);
  const any = c.any, one = c.one, oneOrNone = c.oneOrNone, none = c.none;
  c.any = (sql, p) => { if (/capture_datetime < \$2/.test(sql)) c.day = p[0].slice(0, 10); return any(sql, p); };
  c.oneOrNone = (sql, p) => { jobs.__read = jobs[p[0]] || null; return oneOrNone(sql, p); };
  c.none = (sql, p) => { if (/INSERT INTO insight.job_state/.test(sql) && p.length >= 6) { writes.push({ job: p[0], status: p[4], stats: JSON.parse(p[5]) }); jobs[p[0]] = { watermark_id: String(p[1]), last_run_status: p[4], last_run_stats: JSON.parse(p[5]) }; } return none(sql, p); };
  c.writes = writes; c.jobs = jobs; c.g_of = g_of;
  return c;
}
const day_groups = (d, n, base) => Array.from({ length: n }, (_, i) => ({ system_id: "S", g: `${d}T0${i}:00:00.000000Z`, min_id: String(base + i), max_id: String(base + i) }));

test("backfill: one progress row per batch and per day, done_through moves day by day, the regular watermark is untouched", async () => {
  const c = bf_conn({ "2026-07-01": day_groups("2026-07-01", 3, 10), "2026-07-02": day_groups("2026-07-02", 2, 20) });
  const r = await L.backfill(c, { from: "2026-07-01", to: "2026-07-03", run_id: "r", pause_ms: 0, batch_rows: 2 });
  assert.deepStrictEqual([r.days, r.done_through, r.groups, r.left_days], [2, "2026-07-02", 5, 0]);
  assert.ok(c.writes.every((w) => w.job === L.BACKFILL_JOB), "wrote another job row");
  // day 1: 2 batches + day row; day 2: 1 batch + day row
  assert.deepStrictEqual(c.writes.map((w) => w.stats.done_through), [null, null, "2026-07-01", "2026-07-01", "2026-07-02"]);
  assert.strictEqual(c.log.filter((q) => q && q.tx === L.rr_tx).length, 3);
});

test("backfill: a failure records status error with the last finished day; the rerun starts at the failed day", async () => {
  const days = { "2026-07-01": day_groups("2026-07-01", 1, 10), "2026-07-02": day_groups("2026-07-02", 1, 20), "2026-07-03": day_groups("2026-07-03", 1, 30) };
  const c = bf_conn(days, { fail_on: "2026-07-02" });
  await assert.rejects(L.backfill(c, { from: "2026-07-01", to: "2026-07-04", run_id: "r", pause_ms: 0 }), /boom/);
  const last = c.writes[c.writes.length - 1];
  assert.deepStrictEqual([last.status, last.stats.done_through, last.stats.error], ["error", "2026-07-01", "boom"]);
  const c2 = bf_conn(days, { job: c.jobs[L.BACKFILL_JOB] });
  const r = await L.backfill(c2, { from: "2026-07-01", to: "2026-07-04", run_id: "r2", pause_ms: 0, max_days: 1 });
  assert.deepStrictEqual([r.days, r.done_through, r.left_days], [1, "2026-07-02", 1]);
  assert.ok(c2.writes.every((w) => w.stats.done_through !== "2026-07-01" || w.stats.days === 0), "redid 2026-07-01");
  assert.strictEqual(c2.writes[c2.writes.length - 1].status, "ok");
});

test("start-watermark: refused while the extract has a watermark or the backfill is short; else just below the first id captured at --to", async () => {
  const mk = (extract, bf, first_after, top) => conn([
    [/FROM insight.job_state/, (sql) => null],
    [/min\(id\) FROM log.philips_mri_logcurrent WHERE capture_datetime >= \$1/, { first_after, top }],
  ]);
  const with_jobs = (extract, bf, first_after, top) => {
    const c = mk(extract, bf, first_after, top);
    const o = c.oneOrNone;
    c.oneOrNone = (sql, p) => { o(sql, p); return p[0] === L.JOB ? extract : bf; };
    return c;
  };
  const done = (d) => ({ last_run_stats: { done_through: d } });
  let p = await L.start_watermark_plan(with_jobs(null, done("2026-12-27"), "5001", "6000"), { to: "2026-12-28" });
  assert.deepStrictEqual([p.watermark, p.refuse], [5000, null]);
  p = await L.start_watermark_plan(with_jobs(null, done("2026-12-27"), null, "6000"), { to: "2026-12-28" });
  assert.strictEqual(p.watermark, 6000);
  p = await L.start_watermark_plan(with_jobs({ watermark_id: "77" }, done("2026-12-27"), "5001", "6000"), { to: "2026-12-28" });
  assert.match(p.refuse, /already has watermark 77/);
  p = await L.start_watermark_plan(with_jobs(null, done("2026-12-26"), "5001", "6000"), { to: "2026-12-28" });
  assert.match(p.refuse, /done through 2026-12-26/);
  p = await L.start_watermark_plan(with_jobs(null, null, "5001", "6000"), { to: "2026-12-28" });
  assert.match(p.refuse, /done through nothing/);
  const c = with_jobs({ watermark_id: "77" }, done("2026-12-27"), "5001", "6000");
  await assert.rejects(L.set_start_watermark(c, { to: "2026-12-28", run_id: "r" }), /refusing/);
  assert.ok(!c.log.some((q) => typeof q === "string" && /INSERT INTO insight.job_state/.test(q)), "wrote a watermark");
  const ok = with_jobs(null, done("2026-12-27"), "5001", "6000");
  const w = await L.set_start_watermark(ok, { to: "2026-12-28", run_id: "r" });
  assert.strictEqual(w.watermark, 5000);
  assert.ok(ok.log.some((q) => typeof q === "string" && /INSERT INTO insight.job_state/.test(q)));
});

test("put_group records derive's pending days in its transaction: tallies written and replaced, facts inserted (not the existing)", async () => {
  const pend = [];
  const t = {
    async none(sql, p) { if (/INSERT INTO insight.job_state/.test(sql)) pend.push(JSON.parse(p[1])); },
    async oneOrNone(sql) { assert.match(sql, /FOR UPDATE/); return null; },
    async any(sql) {
      if (/^DELETE FROM insight.philips_mri_tallies/.test(sql)) return [{ d: "2026-12-20" }];
      if (/^insert into "insight"."philips_mri_facts"/i.test(sql)) return [{ d: "2026-12-22" }]; // one of two inserted
      throw new Error(sql);
    },
  };
  const b = {
    capture: { system_id: "S", capture_datetime: "2026-12-28T00:18:00.000000Z", rows_read: 3, min_id: 1, max_id: 3, lo: null, hi: null, skipped: {} },
    tallies: [{ system_id: "S", capture_datetime: "2026-12-28T00:18:00.000000Z", local_day: "2026-12-21", metric_key: "pmr.trace", dim: "I|other", n: 1 }],
    facts: [
      { system_id: "S", host_local: "2026-12-22T10:00:00.000000", metric_key: "pmr.error", dim: "other|other", value_num: null, rule_version: 1, source_id: 1, source_capture_datetime: "2026-12-28T00:18:00.000000Z" },
      { system_id: "S", host_local: "2026-12-23T10:00:00.000000", metric_key: "pmr.error", dim: "other|other", value_num: null, rule_version: 1, source_id: 2, source_capture_datetime: "2026-12-28T00:18:00.000000Z" },
    ],
  };
  const w = await L.db_store(t).put_group(b);
  assert.deepStrictEqual([w.inserted, w.existing], [1, 1]);
  assert.deepStrictEqual(pend, [{ S: ["2026-12-20", "2026-12-21", "2026-12-22"] }]);
});
