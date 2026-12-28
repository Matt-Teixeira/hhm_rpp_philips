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
