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
  const ranges = [];
  c.any = async (sql, p) => { if (/capture_datetime >= \$1::timestamptz AND/.test(sql)) { ranges.push([p[0], p[2]]); if (since === null) since = p[0]; } return any(sql, p); };
  const r = await L.reconcile_plan(c, { now: new Date("2026-12-28T00:00:00Z") });
  assert.deepStrictEqual([since, r.since, r.watermark], ["2026-12-09T00:00:00.000Z", "2026-12-09T00:00:00.000Z", 5]);
  // the sweep (Codex MRI round 3 P2-2): no cursor yet, so the first slice is the history start's day
  assert.deepStrictEqual(ranges, [["2026-12-09T00:00:00.000Z", null], ["2026-07-01T00:00:00.000Z", "2026-07-02T00:00:00.000Z"]]);
});

const catalog_rows = (visible = () => false) => REGISTRY.map((r) => ({ metric_key: r.key, category: r.category, value_kind: r.value_kind, unit: r.unit,
  model_specific: r.model_specific, customer_visible: visible(r.key), rule_version: r.version }));

test("Codex P2-13: the catalog check compares customer_visible (every pmr.* metric is internal)", async () => {
  assert.strictEqual((await L.catalog_diff(conn([[/metric_catalog/, catalog_rows()]]))).ok, true);
  const d = await L.catalog_diff(conn([[/metric_catalog/, catalog_rows((k) => k === "pmr.fatal")]]));
  assert.strictEqual(d.ok, false);
  assert.deepStrictEqual(d.extra.map((x) => x.split("|")[0]), ["pmr.fatal"]);
});

// Codex MRI round 2 P2-3, round 3 P2-3 / P3-2: checkpoints against the schema generation and what they stored
const GEN = "16401.16402.16403.16404";
function pf(rows, { has_013 = true, any_capture = false, any_rmmu = false, any_stt = false, gen = GEN } = {}) {
  process.env.INSIGHT_PG_USER = "insight_writer";
  return conn([
    [/current_user AS u/, { u: "insight_writer", su: false, can_read_0: true, has_013 }],
    [/schema_migrations/, { v: 13 }],
    [/AS gen,\s+EXISTS/, { gen, any_capture, any_rmmu, any_stt }],
    [/job_name = ANY\(\$1\)/, rows.map((r) => ({ groups_total: "0", facts_total: "0", gen: GEN, ...r }))],
    [/metric_catalog/, catalog_rows()],
  ]);
}

test("apply refuses version 13 without the facts table; a first run (no job rows) passes", async () => {
  await assert.rejects(L.preflight(pf([], { has_013: false }), { mode: "apply" }), /philips_mri_facts is missing/);
  const ok = await L.preflight(pf([]), { mode: "apply" });
  assert.deepStrictEqual([ok.schema_version, ok.catalog.ok], [13, true]);
});

test("preflight refuses a checkpoint of another schema generation (013 rolled back and re-applied), or of none", async () => {
  await assert.rejects(L.preflight(pf([{ job_name: L.BACKFILL_JOB, gen: "16301.16302.16303.16304", groups_total: "40" }], { any_capture: true }), { mode: "apply" }),
    /philips_mri_backfill was written under another schema generation.*delete every philips_mri_\* job_state row/);
  await assert.rejects(L.preflight(pf([{ job_name: "philips_mri_rmmu_magnet", gen: null }]), { mode: "apply" }), /philips_mri_rmmu_magnet was written under no schema generation/);
  await assert.rejects(L.preflight(pf([{ job_name: L.RECONCILE_JOB, gen: "16201.16202.16203.16204" }]), { mode: "apply" }), /philips_mri_reconcile was written under another/);
});

test("within one generation: a checkpoint that stored rows needs them; one that stored nothing passes (Codex MRI round 3 P2-3)", async () => {
  await assert.rejects(L.preflight(pf([{ job_name: L.BACKFILL_JOB, groups_total: "1" }]), { mode: "apply" }), /philips_mri_backfill stored 1 capture groups but there are no captures/);
  await assert.rejects(L.preflight(pf([{ job_name: L.JOB, groups_total: "7" }]), { mode: "apply" }), /philips_mri_extract stored 7 capture groups/);
  await assert.rejects(L.preflight(pf([{ job_name: "philips_mri_stt_magnet", facts_total: "9" }], { any_rmmu: true }), { mode: "apply" }), /philips_mri_stt_magnet inserted 9 facts but there are none/);
  // Codex's two: an all-skip RMMU first batch (watermark 1, 0 inserted), and a hand-over above an empty backfilled day
  await L.preflight(pf([{ job_name: "philips_mri_rmmu_magnet", facts_total: "0" }]), { mode: "apply" });
  await L.preflight(pf([{ job_name: L.BACKFILL_JOB, groups_total: "0" }, { job_name: L.JOB, groups_total: "0" }]), { mode: "apply" });
  await L.preflight(pf([{ job_name: L.BACKFILL_JOB, groups_total: "40" }, { job_name: "philips_mri_rmmu_magnet", facts_total: "3" }], { any_capture: true, any_rmmu: true }), { mode: "apply" });
});

test("write_job stamps the schema generation on every checkpoint row (in the same statement)", async () => {
  const c = conn([]);
  await L.write_job(c, { job: L.JOB, watermark_id: 5, run_id: "r", started_at: new Date(), status: "ok", stats: {} });
  const sql = c.log.find((q) => typeof q === "string" && /INSERT INTO insight.job_state/.test(q));
  assert.match(sql, /\$6::jsonb \|\| jsonb_build_object\('gen', concat_ws\('\.', to_regclass\('insight\.philips_mri_facts'\)::oid, to_regclass\('insight\.philips_mri_tallies'\)::oid, to_regclass\('insight\.philips_mri_captures'\)::oid, to_regclass\('insight\.philips_mri_magnet_facts'\)::oid\)\)/);
  assert.deepStrictEqual(L.CHECKPOINT_JOBS(), [L.JOB, L.BACKFILL_JOB, L.RECONCILE_JOB, "philips_mri_rmmu_magnet", "philips_mri_stt_magnet"]);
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

// Codex MRI round 2 P1-3: the progress is one contiguous interval from the run's first day
test("backfill: another --from is refused once there is progress (no jump over undone days); status says why", async () => {
  const days = { "2026-07-01": day_groups("2026-07-01", 1, 10), "2026-12-27": day_groups("2026-12-27", 1, 500) };
  const c = bf_conn(days);
  await L.backfill(c, { from: "2026-07-01", to: "2026-07-02", run_id: "r", pause_ms: 0 });
  const job = c.jobs[L.BACKFILL_JOB];
  assert.deepStrictEqual([job.last_run_stats.covered_from, job.last_run_stats.done_through, job.last_run_stats.groups_total], ["2026-07-01", "2026-07-01", 1]);
  const c2 = bf_conn(days, { job });
  await assert.rejects(L.backfill(c2, { from: "2026-12-27", to: "2026-12-28", run_id: "r2", pause_ms: 0 }), /resume with --from 2026-07-01/);
  assert.strictEqual(c2.writes.length, 0, "wrote progress");
  const st = await L.backfill_status(bf_conn(days, { job }), { from: "2026-12-27", to: "2026-12-28" });
  assert.deepStrictEqual([st.days_left, /resume with --from 2026-07-01/.test(st.refuse)], [0, true]);
  const ok = await L.backfill_status(bf_conn(days, { job }), { from: "2026-07-01", to: "2026-12-28" });
  assert.deepStrictEqual([ok.refuse, ok.next_day, ok.days_left], [null, "2026-07-02", 179]);
  // a first run from a later day records that day as covered_from (and then cannot hand over: start-watermark test)
  const c3 = bf_conn(days);
  await L.backfill(c3, { from: "2026-12-27", to: "2026-12-28", run_id: "r3", pause_ms: 0 });
  assert.strictEqual(c3.jobs[L.BACKFILL_JOB].last_run_stats.covered_from, "2026-12-27");
});

test("backfill: fresh_from = the first day scanned less than FRESH_MS after it ended (kept across runs)", async () => {
  const days = { "2026-12-25": day_groups("2026-12-25", 1, 10), "2026-12-26": day_groups("2026-12-26", 1, 20), "2026-12-27": day_groups("2026-12-27", 1, 30) };
  const now = () => Date.parse("2026-12-28T00:10:00Z"); // 12-25 ended 2 days 10 min ago; 12-26 one day 10 min ago
  const c = bf_conn(days);
  await L.backfill(c, { from: "2026-12-25", to: "2026-12-27", run_id: "r", pause_ms: 0, now });
  assert.strictEqual(c.jobs[L.BACKFILL_JOB].last_run_stats.fresh_from, "2026-12-26");
  const c2 = bf_conn(days, { job: c.jobs[L.BACKFILL_JOB] });
  await L.backfill(c2, { from: "2026-12-25", to: "2026-12-28", run_id: "r2", pause_ms: 0, now });
  assert.strictEqual(c2.jobs[L.BACKFILL_JOB].last_run_stats.fresh_from, "2026-12-26");
});

test("reconcile_since: manual = from; else the last continuous reconcile - 1 day, or before the first the backfill's fresh_from", () => {
  const now = new Date("2026-12-28T12:00:00Z");
  assert.strictEqual(L.reconcile_since(now, 3, null, "2026-12-01T00:00:00Z", "2026-11-01"), "2026-12-01T00:00:00.000Z");
  assert.strictEqual(L.reconcile_since(now, 3, "2026-12-20T00:00:00Z", null, "2026-11-01"), "2026-12-19T00:00:00.000Z");
  assert.strictEqual(L.reconcile_since(now, 3, null, null, "2026-12-20"), "2026-12-20T00:00:00.000Z");
  assert.strictEqual(L.reconcile_since(now, 3, null, null, null), "2026-12-25T12:00:00.000Z");
  assert.strictEqual(L.reconcile_since(now, 3, null, null, "2026-12-27"), "2026-12-25T12:00:00.000Z", "never later than now - days");
});

// a reconcile stub: job rows in memory, no source groups
function rc_conn(jobs) {
  const writes = [];
  const c = conn([[/FROM insight.job_state/, null], [/GROUP BY system_id, capture_datetime/, []], [/FROM insight.philips_mri_captures/, []]]);
  const o = c.oneOrNone, none = c.none, any = c.any;
  c.oneOrNone = (sql, p) => { o(sql, p); return jobs[p[0]] || null; };
  c.ranges = [];
  c.any = (sql, p) => { if (/GROUP BY system_id, capture_datetime/.test(sql)) { c.ranges.push([p[0], p[2] === undefined ? null : p[2]]); if (c.since === undefined) c.since = p[0]; } return any(sql, p); };
  c.none = (sql, p) => { if (/INSERT INTO insight.job_state/.test(sql) && p.length >= 6) writes.push({ job: p[0], stats: JSON.parse(p[5]) }); return none(sql, p); };
  c.writes = writes;
  return c;
}

test("reconcile --apply: refused before the start watermark; a manual --from never moves the continuous checkpoint; the first continuous one starts at fresh_from", async () => {
  const now = new Date("2026-12-28T12:00:00Z");
  await assert.rejects(L.reconcile_apply(rc_conn({}), { run_id: "r", started_at: now }), /no watermark .*hand-over/);
  const bf = { last_run_stats: { covered_from: "2026-07-01", done_through: "2026-12-20", fresh_from: "2026-12-20" } };
  const jobs = { [L.JOB]: { watermark_id: "500" }, [L.BACKFILL_JOB]: bf };
  const m = rc_conn(jobs);
  await L.reconcile_apply(m, { from: "2026-12-28T00:00:00.000Z", run_id: "r", started_at: now });
  assert.deepStrictEqual(m.writes.map((w) => [w.job, w.stats.basis]), [[L.RECONCILE_MANUAL_JOB, "manual"]]);
  const f = rc_conn(jobs);
  const r = await L.reconcile_apply(f, { run_id: "r", started_at: now });
  assert.deepStrictEqual([r.basis, f.since, f.writes[0].job], ["backfill_fresh_from", "2026-12-20T00:00:00.000Z", L.RECONCILE_JOB]);
  const later = rc_conn({ ...jobs, [L.RECONCILE_JOB]: { last_run_status: "ok", last_run_started_at: "2026-12-27T00:00:00Z" } });
  const r2 = await L.reconcile_apply(later, { run_id: "r", started_at: now });
  assert.deepStrictEqual([r2.basis, later.since], ["last_reconcile", "2026-12-25T12:00:00.000Z"]);
  // the continuous row carries the sweep cursor (Codex MRI round 3 P2-2); the manual row has none
  assert.deepStrictEqual([f.writes[0].stats.sweep_next, later.writes[0].stats.sweep_next], ["2026-07-02", "2026-07-02"]);
  assert.ok(!("sweep_next" in m.writes[0].stats));
  const cur = rc_conn({ ...jobs, [L.RECONCILE_JOB]: { last_run_status: "ok", last_run_started_at: "2026-12-27T00:00:00Z", last_run_stats: { sweep_next: "2026-12-24", sweep_end: "2026-12-25T12:00:00.000Z", sweep_passes: 2 } } });
  await L.reconcile_apply(cur, { run_id: "r", started_at: now });
  const st = cur.writes[0].stats;
  assert.deepStrictEqual([cur.ranges[1], st.sweep_next, st.sweep_end, st.sweep_passes], [["2026-12-24T00:00:00.000Z", "2026-12-25T00:00:00.000Z"], "2026-12-25", "2026-12-25T12:00:00.000Z", 2]);
  // the first continuous row pinned its pass end at its own since (Codex MRI round 4 P2-4)
  assert.deepStrictEqual([f.writes[0].stats.sweep_end, f.writes[0].stats.sweep_passes], ["2026-12-20T00:00:00.000Z", 0]);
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
  const done = (d, from = "2026-07-01") => ({ last_run_stats: { covered_from: from, done_through: d } });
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
  // Codex MRI round 2 P1-3: a run that does not start at the history start cannot hand over
  p = await L.start_watermark_plan(with_jobs(null, done("2026-12-27", "2026-12-27"), "5001", "6000"), { to: "2026-12-28" });
  assert.match(p.refuse, /starts at 2026-12-27, after the history start 2026-07-01/);
  // P3-2: a watermark of 0 is refused (the regular extract reads 0 as unset)
  p = await L.start_watermark_plan(with_jobs(null, done("2026-12-27"), "1", "6000"), { to: "2026-12-28" });
  assert.deepStrictEqual([p.watermark, /watermark would be 0/.test(p.refuse)], [0, true]);
  p = await L.start_watermark_plan(with_jobs(null, done("2026-12-27"), null, null), { to: "2026-12-28" });
  assert.match(p.refuse, /watermark would be 0/);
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

// Codex MRI round 3 P2-2: a group made visible after its day's scan, below the hand-over watermark, older than every
// window (its day scanned exactly FRESH_MS after it ended: no fresh_from). The sweep re-checks it.
test("sweep_slice: one slice per run from the history start up to the pinned end, then it wraps; every day once per pass", () => {
  const since = "2026-07-05T06:00:00.000Z";
  const seen = [];
  let prev = null;
  const state = (s) => ({ sweep_next: s.next, sweep_end: s.end, sweep_passes: s.passes });
  for (let i = 0; i < 6; i++) { const s = L.sweep_slice(prev, since); seen.push([s.from.slice(0, 13), s.to.slice(0, 13), s.passes]); prev = state(s); }
  assert.deepStrictEqual(seen, [["2026-07-01T00", "2026-07-02T00", 0], ["2026-07-02T00", "2026-07-03T00", 0], ["2026-07-03T00", "2026-07-04T00", 0],
    ["2026-07-04T00", "2026-07-05T00", 0], ["2026-07-05T00", "2026-07-05T06", 1], ["2026-07-01T00", "2026-07-02T00", 1]]);
  for (const bad of [{ sweep_next: "garbage", sweep_end: since }, { sweep_next: "2026-06-01", sweep_end: since }, { sweep_next: "2026-09-31", sweep_end: "2026-12-01T00:00:00.000Z" },
    { sweep_next: "2026-08-01", sweep_end: "not a time" }, { sweep_next: "2026-08-01" }, "2026-08-01", null]) {
    assert.deepStrictEqual(L.sweep_slice(bad, "2026-12-05T06:00:00.000Z").from, "2026-07-01T00:00:00.000Z", JSON.stringify(bad));
  }
  assert.strictEqual(L.sweep_slice({ sweep_next: "2026-08-01", sweep_end: "2026-08-01T00:00:00.000Z", sweep_passes: 4 }, since).passes, 5, "a cursor at the end completes the pass");
  assert.strictEqual(L.sweep_slice(null, "2026-07-01T00:00:00.000Z"), null);
});

// Codex MRI round 4 P2-4: one successful continuous reconcile a day, time advancing. The end used to move with since,
// so the cursor never wrapped and a July 1 group made visible after the first slice stayed missing.
test("sweep with advancing time: daily and half-hourly runs both wrap, and a July 1 group is reached again", () => {
  for (const [step_ms, runs] of [[864e5, 400], [1800e3, 400]]) {
    let now = Date.parse("2026-12-29T12:00:00Z");
    let prev = null;
    let jul1 = 0, wraps = 0;
    for (let i = 0; i < runs; i++) {
      const since = new Date(now - 3 * 864e5).toISOString();
      const s = L.sweep_slice(prev, since);
      if (i > 0 && s.from === "2026-07-01T00:00:00.000Z") jul1++;
      if (prev && s.passes > prev.sweep_passes) wraps++;
      prev = { sweep_next: s.next, sweep_end: s.end, sweep_passes: s.passes };
      now += step_ms;
    }
    assert.ok(jul1 >= 1 && wraps >= 1, `step ${step_ms}: July 1 revisited ${jul1}, passes ${wraps}`);
  }
});

test("the continuous reconcile finds the late Dec 20 group (no captures row, min id 100 <= watermark 500) when the sweep reaches it", async () => {
  const late = { system_id: "SME00001", g: "2026-12-20T10:00:00.000000Z", n: 3, max_id: "102", min_id: "100" };
  const mk = (cursor) => {
    const c = conn([[/FROM insight.philips_mri_captures/, []]]);
    c.oneOrNone = async (sql, p) => (p[0] === L.RECONCILE_JOB ? { last_run_status: "ok", last_run_started_at: "2026-12-27T00:00:00Z", last_run_stats: { sweep_next: cursor } }
      : p[0] === L.JOB ? { watermark_id: "500" } : null);
    if (cursor) c.oneOrNone = ((f) => async (sql, p) => { const r = await f(sql, p); if (r && r.last_run_stats) r.last_run_stats.sweep_end = "2026-12-25T00:00:00.000Z"; return r; })(c.oneOrNone);
    c.any = async (sql, p) => (/GROUP BY system_id, capture_datetime/.test(sql) ? (p[2] && p[0] <= late.g.slice(0, 19) && late.g.slice(0, 19) < p[2] ? [late] : [])
      : /philips_mri_captures/.test(sql) ? [] : []);
    return c;
  };
  const now = new Date("2026-12-28T00:00:00Z");
  const miss = await L.reconcile_plan(mk("2026-12-19"), { now });
  assert.deepStrictEqual([miss.since, miss.sweep.from, miss.differ.length], ["2026-12-25T00:00:00.000Z", "2026-12-19T00:00:00.000Z", 0]);
  const hit = await L.reconcile_plan(mk("2026-12-20"), { now });
  assert.deepStrictEqual(hit.differ.map((d) => [d.g, d.min_id, d.stored_rows]), [[late.g, "100", null]]);
  assert.strictEqual(hit.sweep.next, "2026-12-21");
});

// Codex MRI round 3 P3-2: stopped after a batch checkpoint, before the day's; resumed with the group unchanged
test("backfill: the groups count goes with every batch, so a resumed day keeps it (not 0)", async () => {
  const days = { "2026-07-01": day_groups("2026-07-01", 1, 10) };
  const c = bf_conn(days);
  const none = c.none;
  c.none = (sql, p) => { if (/INSERT INTO insight.job_state/.test(sql) && p.length >= 6 && JSON.parse(p[5]).done_through) throw new Error("killed"); return none(sql, p); };
  await assert.rejects(L.backfill(c, { from: "2026-07-01", to: "2026-07-02", run_id: "r", pause_ms: 0 }), /killed/);
  const kept = c.jobs[L.BACKFILL_JOB];
  assert.deepStrictEqual([kept.last_run_stats.done_through, kept.last_run_stats.groups_total], [null, 1], "the batch checkpoint has the count");
  const c2 = bf_conn(days, { job: kept });
  const any = c2.any;
  c2.any = (sql, p) => (/FROM insight.philips_mri_captures/.test(sql) ? [{ system_id: "S", g: "2026-07-01T00:00:00.000000Z", rows_read: 1, max_id: "10" }] : any(sql, p));
  const r = await L.backfill(c2, { from: "2026-07-01", to: "2026-07-02", run_id: "r2", pause_ms: 0 });
  assert.deepStrictEqual([r.done_through, r.groups, r.groups_total], ["2026-07-01", 0, 1]);
});

// Codex MRI round 4 P2-6: the apply preflight, under with_lock, pins the generation; every write_job of that run is
// conditional on it in its own transaction, so progress held in memory across a rollback + re-apply is not stamped
// with the new generation.
test("generation pin: with_lock + apply preflight pin it; a write under another generation throws and writes nothing", async () => {
  const lockdb = (c) => ({ task: async (fn) => fn(Object.assign(c, { one: ((one) => async (sql, p) => (/advisory/.test(sql) ? { got: true, ok: true } : one(sql, p)))(c.one) })) });
  const c = pf([]);
  let seen = null;
  await L.with_lock(lockdb(c), async (conn) => {
    const pre = await L.preflight(conn, { mode: "apply" });
    assert.strictEqual(pre.gen, GEN);
    assert.deepStrictEqual({ ...L.PIN }, { active: true, gen: GEN });
    // the database answers 0 rows: the generation moved since the preflight
    conn.result = async (sql, p) => { seen = { sql, p }; return { rowCount: 0 }; };
    await assert.rejects(L.write_job(conn, { job: L.BACKFILL_JOB, watermark_id: 5, run_id: "r", started_at: new Date(), status: "ok", stats: { done_through: "2026-07-02" } }),
      (e) => e.message === L.STALE_GEN);
    assert.match(seen.sql, /SELECT \$1, \$2, \$3, \$4, now\(\), \$5, \$6::jsonb \|\| jsonb_build_object\('gen', concat_ws[^]*WHERE concat_ws\('\.', to_regclass\('insight\.philips_mri_facts'\)::oid[^]*= \$7\s+ON CONFLICT/);
    assert.strictEqual(seen.p[6], GEN);
    conn.result = async () => ({ rowCount: 1 });
    await L.write_job(conn, { job: L.BACKFILL_JOB, watermark_id: 5, run_id: "r", started_at: new Date(), status: "ok", stats: {} });
  });
  assert.deepStrictEqual({ ...L.PIN }, { active: false, gen: null }, "cleared when the lock is released");
  // outside with_lock nothing is pinned: the read-only preflight and plain writes are unconditional
  await L.preflight(pf([]), { mode: "apply" });
  assert.strictEqual(L.PIN.gen, null);
  // a failing body still clears it
  await assert.rejects(L.with_lock(lockdb(pf([])), async (conn) => { await L.preflight(conn, { mode: "apply" }); throw new Error("body"); }), /body/);
  assert.deepStrictEqual({ ...L.PIN }, { active: false, gen: null });
});

// Codex MRI round 5 P2-5: malformed cursor / end pairs restart at July 1, never throw
test("sweep_slice: invalid Dates and rolled-over days restart the pair at 07-01 (no RangeError)", () => {
  const since = "2026-12-28T00:00:00.000Z";
  const bad = [
    { sweep_next: "2026-09-00", sweep_end: "2026-12-26T00:00:00.000Z" },
    { sweep_next: "2026-99-01", sweep_end: null },
    { sweep_next: "2026-08-01", sweep_end: "2026-09-31T00:00:00.000Z" },
    { sweep_next: "2026-08-01", sweep_end: "2026-12-26T00:00:00Z" },
    { sweep_next: "2026-08-01", sweep_end: "2026-13-01T00:00:00.000Z" },
    { sweep_next: "2026-02-30", sweep_end: "2026-12-26T00:00:00.000Z" },
  ];
  for (const b of bad) {
    const s = L.sweep_slice({ ...b, sweep_passes: 2 }, since);
    assert.deepStrictEqual([s.from, s.end, s.passes], ["2026-07-01T00:00:00.000Z", since, 2], JSON.stringify(b));
  }
  // a valid pair continues
  const ok = L.sweep_slice({ sweep_next: "2026-08-01", sweep_end: "2026-12-26T00:00:00.000Z", sweep_passes: 2 }, since);
  assert.deepStrictEqual([ok.from, ok.end], ["2026-08-01T00:00:00.000Z", "2026-12-26T00:00:00.000Z"]);
});

// Codex MRI round 5 P3-1: one lock scope at a time; a checkpoint under the lock needs the pin
test("with_lock refuses a nested scope (the outer pin survives); write_job under the lock without a pin fails closed", async () => {
  const c = pf([]);
  const unlocks = [];
  c.one = ((one) => async (sql, p) => (/pg_try_advisory_lock/.test(sql) ? { got: true } : /pg_advisory_unlock/.test(sql) ? (unlocks.push(1), { ok: true }) : one(sql, p)))(c.one);
  const lockdb = { task: async (fn) => fn(c) };
  await L.with_lock(lockdb, async (conn) => {
    await assert.rejects(L.write_job(conn, { job: L.JOB, watermark_id: 1, run_id: "r", started_at: new Date(), status: "ok", stats: {} }), /before the apply preflight pinned/);
    await L.preflight(conn, { mode: "apply" });
    await assert.rejects(L.with_lock(lockdb, async () => "inner"), /already open in this process/);
    assert.deepStrictEqual({ ...L.PIN }, { active: true, gen: GEN }, "the outer pin survives the refused inner scope");
  });
  assert.deepStrictEqual({ ...L.PIN }, { active: false, gen: null });
  assert.strictEqual(unlocks.length, 2, "the inner acquisition was released too");
});
