"use strict";
// The Philips CV insight stage's steps (PLAN-PHILIPS-CV-INSIGHTS.md §10), the counterpart of hhm_rpp_ge
// insight/mri/stage.js. Called by the vendored ../stage_wrapper.js (through ./index.js, at the end of the
// PHILIPS_CV job) and by `cli.js stage --rehearse`. The wrapper holds LOCK_KEY (insight_philips_cv) for the
// whole stage; run_stage takes the second lock, philips_cv_backfill (Q34), on the same connection before any
// read, unless the caller already holds it (the rehearsal). Advisory locks are re-entrant: the stage calls the
// lock-free cores, never run_apply / run_derive (§10.3).
//
//   1. reconcile : only when due (the first run of a UTC date without a completed one, Q51): every group on
//                  the attached months against its exports row; at most one repair batch
//   2. extract   : at most one batch from the 'philips_cv_extract' watermark (Q50), then the software-version facts
//   3. derive    : every pending system, then the codes if owed (§9.2); derive's watermark = the extract one (Q52)
//   4. findings  : CV-4 (§12, Q84), only with INSIGHT_PHILIPS_CV_FINDINGS_ENABLED=true (exactly; absent = off, so a
//                  findings rollback never stops extract and derive) and only when derive is caught up (else
//                  skipped for this run, not a failure): every system replayed, only differences written
//                  (./findings/run.js), job state 'philips_cv_findings'
//
// A step runs only if the one before it succeeded; each catches up from its own state next run.
// Logged fields are counts, ids, watermarks, metric keys and closed-vocabulary dims only (§10.7).
const crypto = require("crypto");
const { pgp } = require("../db");
const load = require("./load");
const derive = require("./derive");
const { read_pending, DERIVE_JOB } = require("./pending");
const { safe_message } = require("./safe_error");

const LOCK_KEY = load.LOCK_KEY;
const BACKFILL_LOCK = load.BACKFILL_LOCK;
const JOBS = [load.JOB, DERIVE_JOB];
const MAX_BATCHES = 1;
const DERIVE_WARN_MS = 30000; // as MRI Q3: the codes rebuild scans every fact (§10.6)
const REHEARSAL_MAX_RUNS = 20;
const utc_day = load.utc_day;

const STEPS = {
  reconcile: (conn, o) => load.reconcile_step(conn, { ...o, max_batches: MAX_BATCHES }),
  extract: (conn, o) => load.extract_step(conn, { ...o, max_batches: MAX_BATCHES }),
  derive: (conn, o) => derive.derive_step(conn, o),
  findings: (conn, o) => require("./findings/run").stage_step(conn, o),
};
const findings_enabled = () => process.env.INSIGHT_PHILIPS_CV_FINDINGS_ENABLED === "true";

// The extract apply preflight (limited writer, schema >= 10, both grants, pcv.* catalog = registry), plus an
// extract watermark: the stage continues from the manual applies, it never starts one (§10.4).
async function stage_preflight(conn) {
  const pre = await load.preflight(conn, { mode: "apply" });
  if (!(await load.read_job(conn))) throw new Error("no philips_cv_extract watermark: run the first `cli.js --apply` (runbook steps 8-10) first");
  return pre;
}

async function read_state(conn) {
  const rows = await conn.any("SELECT job_name, watermark_id::text AS w FROM insight.job_state WHERE job_name = ANY($1)", [JOBS]);
  const watermarks = Object.fromEntries(JOBS.map((j) => [j, null]));
  for (const r of rows) watermarks[r.job_name] = Number(r.w);
  const pending = Object.keys(await read_pending(conn)).sort();
  const c = await conn.oneOrNone("SELECT last_run_stats -> 'codes_pending' AS c FROM insight.job_state WHERE job_name = $1", [DERIVE_JOB]);
  return { watermarks, pending, codes_owed: !!(c && c.c === true) };
}
// Derived through the extract watermark, nothing pending, codes paid (Q52).
const state_equal = (s) => !!s && s.watermarks[JOBS[0]] !== null && s.watermarks[JOBS[0]] === s.watermarks[JOBS[1]] && !s.pending.length && !s.codes_owed;

// One stage run on conn (the wrapper's connection, or the rehearsal's transaction: each step's transactions
// are then savepoints). Never throws for a step failure: { ok: false, failed, error }.
//   reconcile: "auto" (when due) | "force" | "off";  locked: the caller already holds philips_cv_backfill.
//   findings: "auto" (the switch) | true (the rehearsal) | false.
async function run_stage(conn, { now = new Date(), run_id = null, reconcile = "auto", locked = false, findings = "auto", log = () => {}, steps = STEPS } = {}) {
  const today = utc_day(now);
  const started_at = new Date();
  const out = { today, steps: {}, ok: true, failed: null, error: null, watermarks: null, watermarks_equal: false };
  if (!locked) {
    const { got } = await conn.one("SELECT pg_try_advisory_lock(hashtext($1)) AS got", [BACKFILL_LOCK]);
    if (!got) return { ...out, ok: false, failed: "backfill_lock", error: new Error("the backfill tool holds philips_cv_backfill (Q34); the next run catches up") };
  }
  try {
    const due = reconcile === "force" || (reconcile === "auto" && (await load.reconcile_due(conn, today)));
    const plan = [];
    if (due) plan.push(["reconcile", () => steps.reconcile(conn, { run_id, started_at, now, log })]);
    plan.push(["extract", () => steps.extract(conn, { run_id, started_at, log })]);
    plan.push(["derive", () => steps.derive(conn, { run_id, started_at })]);
    for (const [name, fn] of plan) {
      const t0 = Date.now();
      try {
        out.steps[name] = { ...(await fn()), ms: Date.now() - t0 };
      } catch (e) {
        out.steps[name] = { error: safe_message(e), ms: Date.now() - t0 };
        Object.assign(out, { ok: false, failed: name, error: e });
        break;
      }
    }
    try {
      const st = await read_state(conn);
      out.state = st;
      out.watermarks = st.watermarks;
      out.watermarks_equal = out.ok && state_equal(st);
    } catch (e) {
      if (out.ok) Object.assign(out, { ok: false, failed: "watermarks", error: e });
    }
    if (out.ok && (findings === true || (findings === "auto" && findings_enabled()))) {
      const t0 = Date.now();
      if (!out.watermarks_equal) out.steps.findings = { skipped: "derive not caught up", ms: 0 };
      else {
        try {
          out.steps.findings = { ...(await steps.findings(conn, { run_id, started_at })), ms: Date.now() - t0 };
        } catch (e) {
          out.steps.findings = { error: safe_message(e), ms: Date.now() - t0 };
          Object.assign(out, { ok: false, failed: "findings", error: e });
        }
      }
    }
    return out;
  } finally {
    if (!locked) await conn.one("SELECT pg_advisory_unlock(hashtext($1)) AS ok", [BACKFILL_LOCK]).catch(() => {});
  }
}

// --------------------------------------------------------------- summaries
// Picked fields only: never a fact array, a source row or an error object (§10.7).
const nonzero = (o) => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v));

function summarize(name, s) {
  if (s.error) return { error: s.error, ms: s.ms };
  if (name === "reconcile") return { ms: s.ms, groups: s.groups, differ: s.differ, repaired: s.repaired, left: s.left, done_on: s.done_on };
  if (name === "extract") {
    const x = s.stats;
    return { ms: s.ms, from: s.watermark_before, to: s.watermark, groups: x.groups, rows: x.rows, batches: x.batches, reread: x.reread,
      facts: { inserted: x.facts_inserted, updated: x.facts_updated, deleted: x.facts_deleted, kept: x.facts_kept },
      days_rebuilt: x.days_rebuilt, days_pending: x.days_pending, frozen_touches: x.frozen_touches, skipped: nonzero(x.skipped),
      seconds: nonzero(x.seconds_rebuilt), meta_inserted: x.meta ? x.meta.inserted : 0, behind_groups: s.behind_groups, behind_rows: s.behind_rows };
  }
  if (name === "derive") {
    const x = s.stats;
    const ran = (x.daily || []).filter((d) => d.scope !== "none");
    return { ms: s.ms, to: x.extract_watermark, systems: ran.map((d) => d.system_id),
      days: ran.reduce((n, d) => n + (typeof d.scope === "number" ? d.scope : 0), 0), full: ran.filter((d) => d.scope === "full").length,
      daily: { deleted: ran.reduce((n, d) => n + d.deleted, 0), inserted: ran.reduce((n, d) => n + d.inserted, 0) },
      codes: x.codes && x.codes.skipped ? "skipped" : x.codes ? x.codes.codes : null, pending_after: Object.keys(s.pending_after || {}) };
  }
  if (name === "findings") {
    if (s.skipped) return { ms: s.ms, skipped: s.skipped };
    const x = s.stats;
    return { ms: s.ms, to: s.watermark, systems: x.systems, findings: x.findings, open: x.open, inserted: x.inserted, updated: x.updated, deleted: x.deleted };
  }
  return { ms: s.ms };
}

// A successful step that still deserves a WARN in the run log.
function step_warnings(name, s) {
  const w = [];
  if (s.error) return w;
  if (name === "reconcile" && s.differ) w.push(`reconciliation: ${s.differ} groups differed from their exports row (${s.repaired} re-read, ${s.left} left for the next run)`);
  if (name === "extract") {
    if (s.behind_groups) w.push(`extract is ${s.behind_groups} groups / ${s.behind_rows} rows behind (one batch per run; the next runs catch up)`);
    if (s.stats.frozen_touches) w.push(`${s.stats.frozen_touches} touches of frozen days (counted, not applied)`);
  }
  if (name === "derive") {
    if (s.pending_after && Object.keys(s.pending_after).length) w.push(`derive left pending days: ${Object.keys(s.pending_after).sort().join(", ")}`);
    if (s.ms > DERIVE_WARN_MS) w.push(`derive took ${s.ms} ms (> ${DERIVE_WARN_MS}): the codes rebuild grows with the facts; plan a cheaper rebuild (plan §10.6)`);
  }
  return w;
}

// ---------------------------------------------------------------- rehearsal

// Everything that is not Philips CV: must be the same before and after the stage. Philips CV writes no catalog
// row (migrations own them, Q26, Q82), so both catalogs are compared whole; its findings (source philips_cv,
// CV-4) are left out of the findings fingerprint.
const OTHERS_SQL = `SELECT
  (SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) FROM (SELECT * FROM insight.findings WHERE source <> 'philips_cv') x) AS findings,
  (SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) FROM (SELECT * FROM insight.finding_catalog) x) AS finding_catalog,
  (SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) FROM (SELECT * FROM insight.metric_catalog) x) AS metric_catalog,
  (SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) FROM (SELECT * FROM insight.job_state WHERE left(job_name, 11) <> 'philips_cv_') x) AS job_state`;
const COUNTS_SQL = `SELECT (SELECT count(*) FROM insight.philips_cv_facts)::int AS facts, (SELECT count(*) FROM insight.philips_cv_exports)::int AS exports,
  (SELECT count(*) FROM insight.philips_cv_days)::int AS days, (SELECT count(*) FROM insight.philips_cv_daily)::int AS daily,
  (SELECT count(*) FROM insight.philips_cv_codes)::int AS codes`;
// Philips CV job state as it must be after the rollback: watermarks, pending, reconcile row, statuses.
const JOB_STATE_SQL = `SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS h
  FROM (SELECT job_name, watermark_id, last_run_id, last_run_status, last_run_stats FROM insight.job_state WHERE left(job_name, 11) = 'philips_cv_') x`;
// REPEATABLE READ (as GE MRI-5 §11.2 item 6): every check sees one snapshot, so a GE stage or a PHILIPS_CV
// ingest committing meanwhile can't show as "others changed". Only holders of our locks write our rows.
const REHEARSAL_TX_MODE = new pgp.txMode.TransactionMode({ tiLevel: pgp.txMode.isolationLevel.repeatableRead });

function run_record(label, res) {
  const steps = Object.fromEntries(Object.entries(res.steps).map(([k, s]) => [k, summarize(k, s)]));
  const warnings = Object.entries(res.steps).flatMap(([k, s]) => step_warnings(k, s));
  const ms = Object.values(res.steps).reduce((n, s) => n + s.ms, 0);
  const systems = res.steps.extract && res.steps.extract.systems ? res.steps.extract.systems : [];
  const rsystems = res.steps.reconcile && res.steps.reconcile.systems ? res.steps.reconcile.systems : [];
  return { label, ok: res.ok, failed: res.failed, error: res.error ? safe_message(res.error) : null, ms, watermarks: res.watermarks,
    watermarks_equal: res.watermarks_equal, steps, warnings, systems: [...new Set([...systems, ...rsystems])].sort(),
    behind_groups: res.steps.extract ? res.steps.extract.behind_groups : null };
}

// `cli.js stage --rehearse` (§10.8). Both locks, then ONE REPEATABLE READ transaction, always rolled back:
//   catch-up : stage runs (one batch each) until the extract has nothing behind, at most max_runs
//   reconcile: one run with the reconciliation forced due
//   no rows  : one run with nothing new (what most runs are)
// then, on the uncommitted state: pending derive = full rebuild (fingerprints), verify-derive, `verify` for the
// systems the runs touched (all-history verify is too long for one transaction, runbook step 10), every
// non-Philips row unchanged. With the CV-4 migration applied (schema >= findings MIN_SCHEMA_VERSION), every run
// also runs the findings step whatever the switch says (Q84: rehearse before enabling), and verify-findings
// checks the uncommitted findings. After the ROLLBACK: the Philips CV job state (watermarks, pending,
// reconcile row, findings) is re-read and must be unchanged.
// deps (tests only): { steps, verify_stored, verify_derive, verify_findings }.
async function rehearse_stage(db, { log = () => {}, now = () => new Date(), max_runs = REHEARSAL_MAX_RUNS, deps = {} } = {}) {
  const verify_stored = deps.verify_stored || require("./verify").verify_stored;
  const verify_derive = deps.verify_derive || require("./verify_derive").verify_derive;
  const verify_findings = deps.verify_findings || ((t, o) => require("./findings/verify").run_verify(t, o));
  return db.task(async (conn) => {
    const a = await conn.one("SELECT pg_try_advisory_lock(hashtext($1)) AS got", [LOCK_KEY]);
    if (!a.got) return { skipped: "another Philips CV extract / stage holds insight_philips_cv" };
    try {
      const b = await conn.one("SELECT pg_try_advisory_lock(hashtext($1)) AS got", [BACKFILL_LOCK]);
      if (!b.got) return { skipped: "the backfill tool holds philips_cv_backfill (Q34): try again after it" };
      try {
        const pre = await stage_preflight(conn);
        const with_findings = deps.steps ? !!deps.steps.findings : pre.schema_version >= require("./findings/run").MIN_SCHEMA_VERSION;
        log(`preflight: user=${pre.user} schema_version=${pre.schema_version}; findings step ${with_findings ? "included (whatever the switch)" : "not included (CV-4 migration not applied)"}`);
        const job_before = (await conn.one(JOB_STATE_SQL)).h;
        const res = await conn.tx({ mode: REHEARSAL_TX_MODE }, async (t) => {
          const before = { state: await read_state(t), counts: await t.one(COUNTS_SQL) };
          const others_before = await t.one(OTHERS_SQL);
          log(`before (inside the transaction): ${JSON.stringify(before)}`);
          const runs = [];
          const go = async (label, opts) => {
            const r = run_record(label, await run_stage(t, { now: now(), run_id: crypto.randomUUID(), locked: true, findings: with_findings, steps: deps.steps, ...opts }));
            runs.push(r);
            log(`${r.label}: ${r.ok ? "ok" : `FAILED at ${r.failed}: ${r.error}`}, ${r.ms} ms; watermarks ${JSON.stringify(r.watermarks)}${r.watermarks_equal ? " (equal)" : " NOT EQUAL"}`);
            for (const [k, s] of Object.entries(r.steps)) log(`  ${k}: ${JSON.stringify(s)}`);
            for (const w of r.warnings) log(`  WARNING: ${w}`);
            return r;
          };
          // planned: what the rehearsal intends after catch-up; a failure stops everything (MRI-5 / MRI-5b lessons)
          const tail = [["reconcile (forced due)", { reconcile: "force" }], ["no new rows", { reconcile: "off" }]];
          let failed = null;
          let caught_up = false;
          for (let i = 1; i <= max_runs; i++) {
            const r = await go(`run ${i}, catch-up`, { reconcile: "off" });
            if (!r.ok) { failed = r; break; }
            if (!r.behind_groups) { caught_up = true; break; }
          }
          const not_run = [];
          if (!failed && caught_up) {
            for (const [label, opts] of tail) {
              const r = await go(`run ${runs.length + 1}, ${label}`, opts);
              if (!r.ok) { failed = r; break; }
            }
          }
          for (const [label] of tail) if (!runs.some((r) => r.label.endsWith(label))) not_run.push(label);
          if (failed || !caught_up) {
            // A failed run may have aborted this transaction (an SQL error outside a savepoint): no more SQL in it.
            log(failed ? "stopped at the failed run: no further checks in this transaction" : `not caught up after ${max_runs} runs: no further checks`);
            const checks = { runs_ok: false, caught_up, not_run, stopped_after_failure: !!failed };
            throw Object.assign(new Error("ROLLBACK (rehearsal)"), { rehearsal: { preflight: pre, before, after: null, runs, checks, ok: false } });
          }
          const left = await read_state(t);
          // the forced reconciliation must leave nothing to repair: a bounded rehearsal never reports debt as caught up (Codex CV-5 P2-3)
          const rec = runs.find((r) => r.steps.reconcile);
          const checks = { runs_ok: true, caught_up, not_run, watermarks_equal_after_each_run: runs.every((r) => r.watermarks_equal),
            derive_left: { pending: left.pending, codes_owed: left.codes_owed }, reconcile_left: rec ? rec.steps.reconcile.left : null };
          if (checks.reconcile_left) log(`INCOMPLETE: the forced reconciliation left ${checks.reconcile_left} groups to repair (one batch per run)`);
          // pending derive = full rebuild
          const fp_pending = await t.one(derive.FINGERPRINT_SQL);
          const t1 = Date.now();
          const systems = (await t.any(derive.SYSTEMS_SQL)).map((r) => r.system_id);
          for (const s of systems) await t.tx((tt) => derive.derive_daily(tt, s, "full"));
          await t.tx((tt) => derive.rebuild_codes(tt));
          const fp_full = await t.one(derive.FINGERPRINT_SQL);
          const differs = Object.keys(fp_full).filter((k) => fp_full[k] !== fp_pending[k]);
          checks.derive_pending_eq_full = { same: !differs.length, differs, systems: systems.length, full_rebuild_ms: Date.now() - t1 };
          log(`derive pending vs full rebuild of ${systems.length} systems (${Date.now() - t1} ms): ${differs.length ? `DIFFERS in ${differs.join(", ")}` : "identical"}`);
          const t2 = Date.now();
          const vd = await verify_derive(t);
          checks.verify_derive = { ok: vd.ok, ms: Date.now() - t2 };
          log(`verify-derive on the rehearsed data (${Date.now() - t2} ms): ${vd.ok ? "ok" : "FAIL"}`);
          // facts against the independent SQL, for the systems the runs touched (last: it sets enable_nestloop off)
          const touched = [...new Set(runs.flatMap((r) => r.systems))].sort();
          checks.verify = { systems: touched.length, failed: [], ms: 0 };
          const t3 = Date.now();
          for (const s of touched) {
            const v = await verify_stored(t, { system: s });
            if (!v.ok) checks.verify.failed.push({ system: s, fact_diffs: v.facts.n_diffs, status_diffs: v.status.n_diffs });
          }
          checks.verify.ms = Date.now() - t3;
          checks.verify.ok = !checks.verify.failed.length;
          log(`verify on the rehearsed facts, ${touched.length} touched systems (${checks.verify.ms} ms): ${checks.verify.ok ? "ok" : `FAIL ${JSON.stringify(checks.verify.failed)}`}`);
          if (with_findings) {
            const t4 = Date.now();
            const vf = await verify_findings(t, { log: () => {} });
            checks.verify_findings = { ok: vf.ok, findings: vf.stored, ms: Date.now() - t4, every_run: runs.every((r) => r.steps.findings && !r.steps.findings.error && !r.steps.findings.skipped) };
            log(`verify-findings on the rehearsed findings (${checks.verify_findings.ms} ms): ${vf.ok ? "ok" : "FAIL"}, ${vf.stored} findings; findings step ran on every run: ${checks.verify_findings.every_run}`);
          }
          const others_after = await t.one(OTHERS_SQL);
          const others_differ = Object.keys(others_after).filter((k) => others_after[k] !== others_before[k]);
          checks.others_unchanged = { same: !others_differ.length, differs: others_differ };
          log(`non-Philips rows (findings, catalogs, job state): ${others_differ.length ? `CHANGED in ${others_differ.join(", ")}` : "unchanged"}`);
          const after = { counts: await t.one(COUNTS_SQL) };
          log(`after (inside the transaction): ${JSON.stringify(after)}`);
          const ok = checks.watermarks_equal_after_each_run && checks.reconcile_left === 0 && !checks.derive_left.pending.length && !checks.derive_left.codes_owed
            && checks.derive_pending_eq_full.same && checks.verify_derive.ok
            && checks.verify.ok && checks.others_unchanged.same
            && (!with_findings || (checks.verify_findings.ok && checks.verify_findings.every_run));
          throw Object.assign(new Error("ROLLBACK (rehearsal)"), { rehearsal: { preflight: pre, before, after, runs, checks, ok } });
        }).catch((e) => {
          if (e.rehearsal) return { rolled_back: true, ...e.rehearsal };
          throw e;
        });
        res.job_state_unchanged_after_rollback = (await conn.one(JOB_STATE_SQL)).h === job_before;
        log(`after ROLLBACK: Philips CV job state ${res.job_state_unchanged_after_rollback ? "unchanged" : "CHANGED"}`);
        res.ok = res.ok && res.job_state_unchanged_after_rollback;
        return res;
      } finally {
        await conn.one("SELECT pg_advisory_unlock(hashtext($1)) AS ok", [BACKFILL_LOCK]);
      }
    } finally {
      await conn.one("SELECT pg_advisory_unlock(hashtext($1)) AS ok", [LOCK_KEY]);
    }
  });
}

module.exports = {
  run_stage, rehearse_stage, stage_preflight, read_state, state_equal, summarize, step_warnings, run_record,
  STEPS, JOBS, LOCK_KEY, BACKFILL_LOCK, MAX_BATCHES, DERIVE_WARN_MS, REHEARSAL_MAX_RUNS, REHEARSAL_TX_MODE, OTHERS_SQL, COUNTS_SQL, JOB_STATE_SQL,
};
