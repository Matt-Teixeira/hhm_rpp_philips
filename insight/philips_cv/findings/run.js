"use strict";
// Running the Philips CV findings (PLAN-PHILIPS-CV-INSIGHTS.md §12.4, CV-4; as hhm_rpp_ge insight/cv/findings/run.js).
//
// Runs ONLY as insight_writer, under the extract's two advisory locks (../load.js with_locks; the CV-5 stage
// already holds them), so findings never overlap an extract, a derive or the backfill tool.
//
// Every run is a replay (Q79): each system's findings are recomputed from its whole history (GE's pure fold,
// ../../findings/state.js, over ./rules.js) and that system's source 'philips_cv' rows of insight.findings
// become exactly the replay: insert / update / delete, resolved history included. An update happens only
// when a column differs, so a re-run changes nothing, and "replay = incremental" holds by construction.
// Every system is replayed on every run (38 systems in ~2.5 s, 2026-12-22): coverage can change without a
// fact changing (a quiet day's export), so derive's pending list is not a complete trigger. Rows of other
// sources and the catalog are never written (Q82).
//
//   rehearse: ONE transaction, rolled back: pass 1; pass 2 (same again: must change nothing); a truncated pass
//             (every system as of its last covered day - 28) then a full pass (must end identical to pass 1);
//             all philips_cv rows deleted, then a pass from empty (identical again); the other sources and the
//             catalog unchanged; verify-findings on the uncommitted rows; ROLLBACK.
//   apply   : one transaction per system, then insight.job_state 'philips_cv_findings' (fleet-wide runs only;
//             on success watermark_id = the philips_cv_derive watermark the run covered).
//
// Preflight (both modes): the rules validate; connected as the limited writer; schema >= the CV-4 migration;
// the pcv_* catalog = the registry (the findings' foreign key, Q82); derive caught up (a successful run on
// record, nothing pending, codes paid); device days with facts = days in philips_cv_daily, and every daily
// day covered (./verify.js INVENTORY_SQL).
const { pgp } = require("../../db");
const { safe_message } = require("../safe_error");
const REHEARSAL_TX_MODE = new pgp.txMode.TransactionMode({ tiLevel: pgp.txMode.isolationLevel.repeatableRead });
const { replay_system } = require("../../findings/state");
const load = require("../load");
const { DERIVE_JOB } = require("../pending");
const { load_inputs, all_systems } = require("./load");
const { build_context, dnum, dstr } = require("./context");
const { pcv_finding_rules, validate_pcv_finding_rules, KEY_PREFIX, SOURCE } = require("./rules");
const { run_verify, catalog_check, inventory_lines, INVENTORY_SQL } = require("./verify");

const JOB = "philips_cv_findings";
const MIN_SCHEMA_VERSION = 12; // the CV-4 migration: pcv_* catalog rows + api.philips_cv_findings_v (Q82, Q83)
const TRUNCATE_DAYS = 28;

const UPDATABLE = ["source", "status", "severity", "window_start", "window_end", "observed", "baseline", "evidence", "rule_version",
  "last_evaluated", "resolved_at", "data_through"];
const FINDINGS_CS = new pgp.helpers.ColumnSet([
  "system_id", "finding_key", { name: "opened_at", cast: "timestamptz" }, "source", "status", "severity",
  { name: "window_start", cast: "timestamptz" }, { name: "window_end", cast: "timestamptz" }, "observed", "baseline",
  { name: "evidence", cast: "jsonb", init: (c) => JSON.stringify(c.value) }, "rule_version",
  { name: "last_evaluated", cast: "timestamptz" }, { name: "resolved_at", cast: "timestamptz" }, { name: "data_through", cast: "date" },
], { table: new pgp.helpers.TableName({ table: "findings", schema: "insight" }) });
const UPSERT_SUFFIX = `
  ON CONFLICT (system_id, finding_key, opened_at) DO UPDATE SET
    ${UPDATABLE.map((c) => `${c} = EXCLUDED.${c}`).join(", ")}
  WHERE findings.source = 'philips_cv'
    AND (${UPDATABLE.map((c) => `findings.${c}`).join(", ")}) IS DISTINCT FROM (${UPDATABLE.map((c) => `EXCLUDED.${c}`).join(", ")})`;

const FINGERPRINT_SQL = `SELECT count(*)::int AS n, md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS md5
  FROM (SELECT system_id, finding_key, opened_at, source, status, severity, window_start, window_end, observed, baseline, evidence,
               rule_version, last_evaluated, resolved_at, data_through FROM insight.findings WHERE source = 'philips_cv') x`;
// Everything that is not Philips CV findings: must be the same before and after a run (the catalog whole: the
// runtime never writes it).
const OTHERS_SQL = `SELECT
  (SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) FROM (SELECT * FROM insight.findings WHERE source <> 'philips_cv') x) AS findings,
  (SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) FROM insight.finding_catalog x) AS catalog`;
const COUNTS_SQL = `SELECT count(*)::int AS findings, count(*) FILTER (WHERE status = 'open')::int AS open
  FROM insight.findings WHERE source = 'philips_cv'`;
const STORED_SQL = `SELECT finding_key, opened_at, source, status, severity, window_start, window_end, observed, baseline, evidence,
  rule_version, last_evaluated, resolved_at, to_char(data_through, 'YYYY-MM-DD') AS data_through
  FROM insight.findings WHERE system_id = $1 AND source = 'philips_cv'`;

const FOREIGN_SQL = `SELECT finding_key, source FROM insight.findings WHERE system_id = $1 AND left(finding_key, 4) = 'pcv_' AND source <> 'philips_cv'`;

const iso = (t) => (t === null || t === undefined ? null : new Date(t).toISOString());
const keyOf = (r) => `${r.finding_key}|${iso(r.opened_at)}`;

// GE's fold writes source 'ge_ct'; every row is relabelled here, and a key without the pcv_ prefix is refused.
function as_philips_rows(rows) {
  return rows.map((r) => {
    if (!r.finding_key.startsWith(KEY_PREFIX)) throw new Error(`not a Philips CV finding key: ${r.finding_key}`);
    return { ...r, source: SOURCE };
  });
}

// Canonical form of a row's updatable columns, to tell an unchanged row from a changed one (as the
// UPSERT_SUFFIX's IS DISTINCT FROM; numbers as numbers, instants as ISO, jsonb as sorted JSON).
const sortj = (v) => (Array.isArray(v) ? v.map(sortj) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortj(v[k])])) : v);
const canon = (r) => JSON.stringify([r.source, r.status, r.severity, iso(r.window_start), iso(r.window_end),
  r.observed === null || r.observed === undefined ? null : Number(r.observed), r.baseline === null || r.baseline === undefined ? null : Number(r.baseline),
  sortj(r.evidence), Number(r.rule_version), iso(r.last_evaluated), iso(r.resolved_at), String(r.data_through).slice(0, 10)]);

// stored, want: Map(keyOf -> row) -> { del: [stored rows], ups: [want rows that are new or differ], same: n }
function reconcile(stored, want) {
  const del = [...stored].filter(([k]) => !want.has(k)).map(([, r]) => r);
  const ups = [], same = [];
  for (const [k, w] of want) (stored.has(k) && canon(stored.get(k)) === canon(w) ? same : ups).push(w);
  return { del, ups, same: same.length };
}

async function preflight(t) {
  const errs = validate_pcv_finding_rules();
  if (errs.length) throw new Error(`invalid Philips CV finding rules: ${errs.join("; ")}`);
  const who = await t.one("SELECT current_user AS u, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS su");
  if (who.u !== process.env.INSIGHT_PG_USER || who.su) throw new Error(`refusing: connected as ${who.u}, expected the limited ${process.env.INSIGHT_PG_USER}`);
  const v = await t.one("SELECT coalesce(max(version), 0) AS v FROM insight.schema_migrations");
  if (v.v < MIN_SCHEMA_VERSION) throw new Error(`insight schema version ${v.v} < ${MIN_SCHEMA_VERSION}: apply the CV-4 migration (${String(MIN_SCHEMA_VERSION).padStart(3, "0")}) first`);
  const cat = await catalog_check(t);
  if (!cat.ok) throw new Error(`refusing: pcv_* finding_catalog differs from the registry (Q82): ${cat.line}`);
  const d = await t.oneOrNone("SELECT last_run_status AS s, last_run_stats -> 'pending' AS p, last_run_stats -> 'codes_pending' AS c FROM insight.job_state WHERE job_name = $1", [DERIVE_JOB]);
  if (!d || d.s !== "ok") throw new Error(`Philips CV derive has no successful run on record (status: ${d ? d.s : "no job state"}): run \`cli.js derive --apply\` first`);
  const pending = d.p ? Object.keys(d.p) : [];
  if (pending.length || d.c === true) throw new Error(`Philips CV derive is not caught up (pending: ${pending.join(", ") || "none"}; codes owed: ${d.c === true}): run \`cli.js derive --apply\` first`);
  const inv = await t.any(INVENTORY_SQL);
  if (inv.length) throw new Error(`Philips CV facts, philips_cv_daily and coverage disagree (run \`cli.js derive --apply --full\`): ${inventory_lines(inv).join("; ")}`);
  return { user: who.u, schema_version: v.v };
}

// One system: replay (as of `as_of`, default its last covered day), then make its philips_cv rows exactly that.
async function findings_system(t, system_id, { as_of = null } = {}) {
  const inputs = await load_inputs(t, system_id);
  const ctx = build_context(inputs, as_of);
  const rows = as_philips_rows(replay_system(ctx, pcv_finding_rules));
  const stored = new Map((await t.any(STORED_SQL, [system_id])).map((r) => [keyOf(r), r]));
  const want = new Map(rows.map((r) => [keyOf(r), r]));
  const { del, ups, same } = reconcile(stored, want);
  for (const s of del) {
    await t.none("DELETE FROM insight.findings WHERE system_id = $1 AND finding_key = $2 AND opened_at = $3 AND source = 'philips_cv'",
      [system_id, s.finding_key, s.opened_at]);
  }
  // resolved rows first, so a finding that closes frees (system, key) before a new one opens (one-open index)
  ups.sort((a, b) => (a.status === b.status ? 0 : a.status === "resolved" ? -1 : 1));
  let changed = 0;
  if (ups.length) {
    const foreign = await t.any(FOREIGN_SQL, [system_id]);
    if (foreign.length) throw new Error(`${system_id}: pcv_ finding rows with another source: ${foreign.map((r) => `${r.finding_key} (${r.source})`).join(", ")}`);
    changed = (await t.result(pgp.helpers.insert(ups, FINDINGS_CS) + UPSERT_SUFFIX)).rowCount;
  }
  const inserted = ups.filter((r) => !stored.has(keyOf(r))).length;
  return { system_id, last_day: ctx.days.length ? ctx.days[ctx.days.length - 1].day : null, rows,
    inserted, updated: changed - inserted, deleted: del.length, unchanged: same + ups.length - changed };
}

function totals(results) {
  const t = { systems: results.length, findings: 0, open: 0, inserted: 0, updated: 0, deleted: 0, unchanged: 0, by_key: {} };
  for (const r of results) {
    t.findings += r.rows.length;
    t.open += r.rows.filter((x) => x.status === "open").length;
    for (const k of ["inserted", "updated", "deleted", "unchanged"]) t[k] += r[k];
    for (const x of r.rows) {
      const b = (t.by_key[x.finding_key] = t.by_key[x.finding_key] || { findings: 0, open: 0 });
      b.findings++;
      if (x.status === "open") b.open++;
    }
  }
  return t;
}
const changes = (t) => t.inserted + t.updated + t.deleted;

const WRITE_JOB_SQL = `INSERT INTO insight.job_state (job_name, watermark_id, last_run_id, last_run_started_at, last_run_finished_at, last_run_status, last_run_stats, updated_at)
     VALUES ($1, coalesce($6::bigint, 0), $2, $3, now(), $4, $5::jsonb, now())
     ON CONFLICT (job_name) DO UPDATE SET watermark_id = coalesce($6::bigint, job_state.watermark_id), last_run_id = EXCLUDED.last_run_id,
       last_run_started_at = EXCLUDED.last_run_started_at, last_run_finished_at = now(), last_run_status = EXCLUDED.last_run_status,
       last_run_stats = EXCLUDED.last_run_stats, updated_at = now()`;
async function write_job(t, { run_id, started_at, status, stats, watermark_id = null }) {
  await t.none(WRITE_JOB_SQL, [JOB, run_id, started_at, status, JSON.stringify(stats), watermark_id]);
}

// ------------------------------------------------- lock-free core (CLI --apply and the CV-5 stage)
// The caller holds the locks and has run preflight. One transaction per system, then (fleet-wide runs only) the
// job state, with the derive watermark read first (derive can't run meanwhile: same locks).
async function findings_step(conn, { systems = null, run_id = null, started_at = new Date(), log = () => {} } = {}) {
  const d = await conn.oneOrNone("SELECT watermark_id FROM insight.job_state WHERE job_name = $1", [DERIVE_JOB]);
  const through = d ? Number(d.watermark_id) : null;
  const list = systems || (await all_systems(conn));
  const results = [];
  const t0 = Date.now();
  try {
    for (const s of list) {
      const r = await conn.tx((t) => findings_system(t, s));
      results.push(r);
      if (changes(r)) log(`  ${s}: ${r.rows.length} findings; +${r.inserted} ~${r.updated} -${r.deleted} (committed)`);
    }
    const tt = totals(results);
    const stats = { ...tt, ms: Date.now() - t0, systems_selected: systems ? systems.length : "all" };
    if (!systems) await conn.tx((t) => write_job(t, { run_id, started_at, status: "ok", stats, watermark_id: through }));
    return { ok: true, stats, watermark: systems ? null : through, after: await conn.one(COUNTS_SQL) };
  } catch (e) {
    const stats = { ...totals(results), ms: Date.now() - t0, error: safe_message(e), done: results.map((r) => r.system_id) };
    if (!systems) await conn.tx((t) => write_job(t, { run_id, started_at, status: "error", stats })).catch(() => {});
    throw e;
  }
}

// The CV-5 stage's findings step (../stage.js, Q84): the stage holds the locks; the full preflight every run
// (~1 s, the inventory check included), then the fleet-wide step.
async function stage_step(conn, { run_id = null, started_at = new Date() } = {}) {
  await preflight(conn);
  return findings_step(conn, { run_id, started_at });
}

async function run_findings(db, { mode, systems = null, run_id = null, log = () => {} }) {
  if (!["rehearse", "apply"].includes(mode)) throw new Error(`bad mode ${mode}`);
  const started_at = new Date();
  return load.with_locks(db, async (conn) => {
    const pre = await preflight(conn);
    const list = systems || (await all_systems(conn));
    log(`preflight: user=${pre.user} schema_version=${pre.schema_version}; ${list.length} systems; every run is a replay (Q79)`);
    if (mode === "apply") return findings_step(conn, { systems, run_id, started_at, log });

    const pass = async (t, label, opts = {}) => {
      const t0 = Date.now();
      const results = [];
      for (const s of list) {
        let as_of = null;
        if (opts.truncate) {
          const days = (await load_inputs(t, s)).days;
          as_of = days.length ? dstr(dnum(days[days.length - 1].day) - opts.truncate) : null;
        }
        results.push(await findings_system(t, s, { as_of }));
      }
      const tt = totals(results);
      log(`  ${label} (${((Date.now() - t0) / 1000).toFixed(1)}s): findings ${tt.findings} (${tt.open} open); inserted ${tt.inserted}, updated ${tt.updated}, deleted ${tt.deleted}, unchanged ${tt.unchanged}`);
      return { results, totals: tt };
    };
    // REPEATABLE READ (as the stage rehearsal): one snapshot, so a GE job committing its own findings meanwhile
    // cannot change the before / after fingerprints of the other sources.
    return conn.tx({ mode: REHEARSAL_TX_MODE }, async (t) => {
      const before = await t.one(COUNTS_SQL);
      const others_before = await t.one(OTHERS_SQL);
      log(`before (inside the transaction): ${JSON.stringify(before)}`);
      const p1 = await pass(t, "pass 1");
      const fp1 = await t.one(FINGERPRINT_SQL);
      const p2 = await pass(t, "pass 2 (same again)");
      const fp2 = await t.one(FINGERPRINT_SQL);
      await pass(t, `truncated pass (each system as of its last covered day - ${TRUNCATE_DAYS})`, { truncate: TRUNCATE_DAYS });
      const p4 = await pass(t, "full pass after the truncated one");
      const fp4 = await t.one(FINGERPRINT_SQL);
      await t.none("DELETE FROM insight.findings WHERE source = 'philips_cv' AND system_id = ANY($1)", [list]);
      const p5 = await pass(t, "pass from empty");
      const fp5 = await t.one(FINGERPRINT_SQL);
      const others_after = await t.one(OTHERS_SQL);
      const checks = { pass2_changes: changes(p2.totals), pass2_same: fp1.md5 === fp2.md5, after_truncated_same: fp1.md5 === fp4.md5,
        from_empty_same: fp1.md5 === fp5.md5, from_empty_inserted: p5.totals.inserted, others_unchanged: JSON.stringify(others_before) === JSON.stringify(others_after) };
      log(`checks: ${JSON.stringify(checks)}`);
      log("verify-findings on the rehearsed (uncommitted) rows:");
      const v = await run_verify(t, { log: (m) => log(`  ${m}`) });
      const ok = v.ok && !checks.pass2_changes && checks.pass2_same && checks.after_truncated_same && checks.from_empty_same
        && checks.from_empty_inserted === p1.totals.findings && checks.others_unchanged && p4.totals.findings === p1.totals.findings;
      const rows = p1.results.flatMap((r) => r.rows);
      throw Object.assign(new Error("ROLLBACK (rehearsal)"), { rehearsal: { before, pass1: p1.totals, checks, verify_ok: v.ok, ok, rows } });
    }).catch((e) => {
      if (e.rehearsal) return { rolled_back: true, ...e.rehearsal };
      throw e;
    });
  });
}

module.exports = {
  run_findings, findings_step, stage_step, findings_system, preflight, reconcile, canon, as_philips_rows, totals, write_job,
  JOB, MIN_SCHEMA_VERSION, FINGERPRINT_SQL, OTHERS_SQL, COUNTS_SQL, UPSERT_SUFFIX, TRUNCATE_DAYS,
};
