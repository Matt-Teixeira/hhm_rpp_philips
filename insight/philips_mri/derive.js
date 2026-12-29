"use strict";
// Philips MRI derive (PLAN-PHILIPS-MRI-INSIGHTS.md §10, MRI-3; as Philips CV derive.js):
// insight.philips_mri_daily from the facts, the tallies and the magnet facts, and insight.philips_mri_families from
// the daily rows. Coverage, capabilities and inventory are read-only queries (derived_sql.js), not tables (CV Q42).
//
// Runs ONLY as insight_writer, under the extract's advisory lock (load.js with_lock), so a derive never overlaps
// the logcurrent extract, the backfill, a reconcile or the magnet extract.
//
//   daily: per system, either "full" (delete + rebuild every row of the system) or the device days pending
//          (pending.js: written by the extracts in the same transaction as their rows). Each system is one
//          transaction that also clears its pending entry and marks the families as owed.
//          facts:  n = facts; value_* over value_num (the gradient series only); value_p95 for the gauges
//                  (pmr.gradient_*; Q17); value_last = the latest by host_local, then source capture, then
//                  source id; first_at / last_at = device times.
//          tallies (pmr.trace, pmr.image): n = the sum over the day's capture groups; no values, no times.
//          magnet facts: n = facts (content-deduped); value_* for the self-tests (1 = Error, so value_sum = the
//                  day's errors); no p95; value_last by host_local, then event_hash.
//          The three sources have disjoint metric keys (013's CHECKs), so a daily key has one source.
//   families: rebuilt in full when owed: one row per severity dim (pmr.error / warning / fatal; `<subsystem>|
//          <family>` or `<subsystem>|other`) from the daily rows: n, systems, first / last seen; label = the
//          reviewed wording (labels_reviewed.js) or the bare family, never text from a row (Q5, CV Q35).
//
//   rehearse: ONE transaction, rolled back: full rebuild, a second identical pass, a pending-days pass over each
//             system's last TOUCHED_CHECK_DAYS days (must reproduce the full rebuild), verify on the uncommitted rows.
//   apply   : the pending scope (or --full), the families if owed, then the job's last_run_* fields.
const { pgp } = require("../db");
const { with_lock, preflight, JOB: EXTRACT_JOB } = require("./load");
const { read_pending, scope_from_pending, DERIVE_JOB } = require("./pending");
const { RULE_VERSION } = require("./rules");
const { LABELS } = require("./labels_reviewed");
const { dim_ok } = require("./vocab");

const TOUCHED_CHECK_DAYS = 7;
const SEVERITY_METRICS = ["pmr.error", "pmr.warning", "pmr.fatal"];
const GAUGES = ["pmr.gradient_temp", "pmr.gradient_load"];
const q = (xs) => xs.map((x) => `'${x}'`).join(", ");

// ---------------------------------------------------------------- pure

// dim_key -> { label, label_reviewed }: the reviewed wording or the bare family (the part after the subsystem)
function family_label(dim_key, labels = LABELS) {
  if (labels.has(dim_key)) return { label: labels.get(dim_key), label_reviewed: true };
  return { label: dim_key.slice(dim_key.indexOf("|") + 1), label_reviewed: false };
}

// ---------------------------------------------------------------- SQL

const DAILY_COLS = "system_id, local_day, metric_key, dim, n, value_sum, value_min, value_max, value_p95, value_last, first_at, last_at";
// scope "full": WHERE system_id = $1; days: plus the day join / list on $2 (range joins keep partition pruning)
function daily_select(days) {
  const fday = days ? "JOIN unnest($2::date[]) AS d(day) ON f.host_local >= d.day AND f.host_local < d.day + 1" : "";
  const mday = days ? "JOIN unnest($2::date[]) AS d(day) ON m.host_local >= d.day AND m.host_local < d.day + 1" : "";
  const tday = days ? "AND t.local_day = ANY($2::date[])" : "";
  return `
  SELECT f.system_id, f.host_local::date AS local_day, f.metric_key, f.dim, count(*) AS n,
         sum(f.value_num) AS value_sum, min(f.value_num) AS value_min, max(f.value_num) AS value_max,
         CASE WHEN f.metric_key IN (${q(GAUGES)}) THEN percentile_cont(0.95) WITHIN GROUP (ORDER BY f.value_num) END AS value_p95,
         (array_agg(f.value_num ORDER BY f.host_local DESC, f.source_capture_datetime DESC, f.source_id DESC))[1] AS value_last,
         min(f.host_local) AS first_at, max(f.host_local) AS last_at
  FROM insight.philips_mri_facts f ${fday} WHERE f.system_id = $1 GROUP BY 1, 2, 3, 4
  UNION ALL
  SELECT t.system_id, t.local_day, t.metric_key, t.dim, sum(t.n),
         NULL::float8, NULL::float8, NULL::float8, NULL::float8, NULL::float8, NULL::timestamp, NULL::timestamp
  FROM insight.philips_mri_tallies t WHERE t.system_id = $1 ${tday} GROUP BY 1, 2, 3, 4
  UNION ALL
  SELECT m.system_id, m.host_local::date, m.metric_key, m.dim, count(*),
         sum(m.value_num), min(m.value_num), max(m.value_num), NULL::float8,
         (array_agg(m.value_num ORDER BY m.host_local DESC, m.event_hash DESC))[1],
         min(m.host_local), max(m.host_local)
  FROM insight.philips_mri_magnet_facts m ${mday} WHERE m.system_id = $1 GROUP BY 1, 2, 3, 4`;
}
const DAILY_FULL = [
  "DELETE FROM insight.philips_mri_daily WHERE system_id = $1",
  `INSERT INTO insight.philips_mri_daily (${DAILY_COLS}) ${daily_select(false)}`,
];
const DAILY_DAYS = [
  "DELETE FROM insight.philips_mri_daily WHERE system_id = $1 AND local_day = ANY($2::date[])",
  `INSERT INTO insight.philips_mri_daily (${DAILY_COLS}) ${daily_select(true)}`,
];

const FAMILIES_ROWS_SQL = `
  SELECT dim AS dim_key, sum(n)::bigint AS n, count(DISTINCT system_id)::int AS systems,
         to_char(min(first_at), 'YYYY-MM-DD"T"HH24:MI:SS.US') AS first_seen, to_char(max(last_at), 'YYYY-MM-DD"T"HH24:MI:SS.US') AS last_seen
  FROM insight.philips_mri_daily WHERE metric_key IN (${q(SEVERITY_METRICS)}) GROUP BY 1 ORDER BY 1`;

// Every system with captures, magnet facts or daily rows.
const SYSTEMS_SQL = `SELECT system_id FROM insight.philips_mri_captures UNION SELECT system_id FROM insight.philips_mri_magnet_facts
                     UNION SELECT system_id FROM insight.philips_mri_daily ORDER BY 1`;

const FAMILIES_COLS = "dim_key, label, label_reviewed, n, systems, first_seen, last_seen, rule_version";
const FINGERPRINT_SQL = `SELECT
  (SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) FROM (SELECT ${DAILY_COLS} FROM insight.philips_mri_daily) x) AS daily,
  (SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) FROM (SELECT ${FAMILIES_COLS} FROM insight.philips_mri_families) x) AS families,
  (SELECT count(*) FROM insight.philips_mri_daily)::int AS daily_rows,
  (SELECT count(*) FROM insight.philips_mri_families)::int AS family_rows`;

const FAMILIES_CS = new pgp.helpers.ColumnSet(["dim_key", "label", "label_reviewed", "n", "systems",
  { name: "first_seen", cast: "timestamp" }, { name: "last_seen", cast: "timestamp" }, "rule_version"],
{ table: new pgp.helpers.TableName({ table: "philips_mri_families", schema: "insight" }) });

// ---------------------------------------------------------------- DB

async function derive_daily(t, system_id, scope) {
  const [del, ins] = scope === "full" ? DAILY_FULL : DAILY_DAYS;
  const p = scope === "full" ? [system_id] : [system_id, scope];
  const deleted = (await t.result(del, p)).rowCount;
  const inserted = (await t.result(ins, p)).rowCount;
  return { system_id, scope: scope === "full" ? "full" : scope.length, deleted, inserted };
}

// Every severity dim is checked against the allow-lists before a family row is built (Codex MRI round 2 P2-7): the
// label falls back to the part after the subsystem, so a malformed stored dim would become a label. A dim outside
// the vocabulary stops the derive (its text is not in the error).
function build_families(rows, labels = LABELS) {
  const bad = rows.filter((r) => !dim_ok("pmr.error", r.dim_key)).length;
  if (bad) throw new Error(`pmr: ${bad} severity dim(s) outside the allow-lists in philips_mri_daily; families not built (run derive-verify)`);
  return rows.map((r) => ({ dim_key: r.dim_key, ...family_label(r.dim_key, labels), n: Number(r.n), systems: Number(r.systems),
    first_seen: r.first_seen, last_seen: r.last_seen, rule_version: RULE_VERSION }));
}

async function rebuild_families(t) {
  const fams = build_families(await t.any(FAMILIES_ROWS_SQL));
  await t.none("DELETE FROM insight.philips_mri_families");
  for (let i = 0; i < fams.length; i += 1000) await t.none(pgp.helpers.insert(fams.slice(i, i + 1000), FAMILIES_CS));
  return { families: fams.length, reviewed: fams.filter((f) => f.label_reviewed).length, other: fams.filter((f) => f.dim_key.endsWith("|other")).length };
}

async function families_owed(t) {
  const r = await t.oneOrNone("SELECT last_run_stats -> 'families_pending' AS c FROM insight.job_state WHERE job_name = $1", [DERIVE_JOB]);
  return !!(r && r.c === true);
}

// The families rebuild and the clearing of its marker, in one transaction.
function rebuild_families_tx(conn, rebuild = rebuild_families) {
  return conn.tx(async (t) => {
    const r = await rebuild(t);
    await t.none("UPDATE insight.job_state SET last_run_stats = last_run_stats - 'families_pending', updated_at = now() WHERE job_name = $1", [DERIVE_JOB]);
    return r;
  });
}

// One system: its daily scope, its pending entry cleared and the families marked as owed, in one transaction.
function derive_system_tx(conn, system_id, { full }) {
  return conn.tx(async (t) => {
    const pending = await read_pending(t, { lock: true });
    const entry = scope_from_pending(pending).find((x) => x.system_id === system_id);
    const scope = full ? "full" : entry && entry.scope;
    if (!scope) return { system_id, scope: "none" };
    const r = await derive_daily(t, system_id, scope);
    await t.none(
      `INSERT INTO insight.job_state (job_name, last_run_stats) VALUES ($1, '{}'::jsonb) ON CONFLICT (job_name) DO NOTHING;
       UPDATE insight.job_state SET last_run_stats = jsonb_set(coalesce(last_run_stats, '{}'::jsonb) #- ARRAY['pending', $2::text], '{families_pending}', 'true'),
              updated_at = now() WHERE job_name = $1`, [DERIVE_JOB, system_id]);
    return r;
  });
}

// watermark_id: on success, the extract watermark this derive read under the lock ("extract watermark = derive
// watermark" means derived through it, as CV); null (an error) leaves it unchanged.
async function write_last_run(c, { run_id, started_at, status, stats, watermark_id = null }) {
  await c.none(
    `INSERT INTO insight.job_state (job_name, last_run_stats) VALUES ($1, '{}'::jsonb) ON CONFLICT (job_name) DO NOTHING;
     UPDATE insight.job_state SET last_run_id = $2, last_run_started_at = $3, last_run_finished_at = now(), last_run_status = $4,
            last_run_stats = coalesce(last_run_stats, '{}'::jsonb) || jsonb_build_object('last', $5::jsonb),
            watermark_id = coalesce($6::bigint, watermark_id), updated_at = now()
     WHERE job_name = $1`,
    [DERIVE_JOB, run_id, started_at, status, JSON.stringify(stats), watermark_id]);
}

// Lock-free core (the caller holds the lock: run_derive, or MRI-5's stage).
async function derive_step(conn, { full = false, run_id = null, started_at = new Date(), rebuild = rebuild_families, safe_message = (e) => String(e && e.message) } = {}) {
  const ex = await conn.oneOrNone("SELECT watermark_id::text AS w FROM insight.job_state WHERE job_name = $1", [EXTRACT_JOB]);
  const pending = await read_pending(conn);
  const systems = full ? (await conn.any(SYSTEMS_SQL)).map((r) => r.system_id) : scope_from_pending(pending).map((x) => x.system_id);
  const daily = [];
  try {
    for (const s of systems) daily.push(await derive_system_tx(conn, s, { full }));
    const owed = systems.length > 0 || (await families_owed(conn));
    const families = owed ? await rebuild_families_tx(conn, rebuild) : { skipped: "nothing pending" };
    const stats = { full, extract_watermark: ex ? ex.w : null, systems: systems.length, daily, families };
    await conn.tx((t) => write_last_run(t, { run_id, started_at, status: "ok", stats, watermark_id: ex ? ex.w : null }));
    return { stats, pending_after: await read_pending(conn) };
  } catch (e) {
    await conn.tx((t) => write_last_run(t, { run_id, started_at, status: "error", stats: { full, daily, error: safe_message(e) } })).catch(() => {});
    throw e;
  }
}

// The pending map ({ system_id: [days] }) as records for output (Codex MRI round 5 P2-6): the CLI redacts system_id
// FIELDS (vocab.js redact_out); a map key was printed as stored. One record per key, so two unknown ids stay two.
const pending_records = (p) => Object.keys(p || {}).sort().map((system_id) => ({ system_id, days: Array.isArray(p[system_id]) ? p[system_id].length : 0 }));

async function run_derive(db, { mode, full = false, run_id = null, verify = null, log = () => {}, rebuild = rebuild_families, safe_message }) {
  if (!["rehearse", "apply"].includes(mode)) throw new Error(`bad mode ${mode}`);
  const started_at = new Date();
  return with_lock(db, async (conn) => {
    const pre = await preflight(conn, { mode: "apply", sources: [] });
    const systems = (await conn.any(SYSTEMS_SQL)).map((r) => r.system_id);
    log(`preflight: user=${pre.user} schema_version=${pre.schema_version}; ${systems.length} systems`);
    if (mode === "apply") {
      const r = await derive_step(conn, { full, run_id, started_at, rebuild, safe_message });
      return { stats: r.stats, preflight: pre, pending_after: pending_records(r.pending_after) };
    }
    return conn.tx(async (t) => {
      const pending_before = await read_pending(t);
      const pass = async () => {
        const daily = [];
        for (const s of systems) daily.push(await derive_daily(t, s, "full"));
        const families = await rebuild(t);
        return { daily, families, fp: await t.one(FINGERPRINT_SQL) };
      };
      const p1 = await pass();
      const p2 = await pass();
      // the pending-days path: each system's last N days, rebuilt by day, must equal the full rebuild
      for (const s of systems) {
        const days = (await t.any("SELECT DISTINCT local_day::text AS d FROM insight.philips_mri_daily WHERE system_id = $1 ORDER BY 1 DESC LIMIT $2", [s, TOUCHED_CHECK_DAYS])).map((r) => r.d);
        if (!days.length) continue;
        await t.none("DELETE FROM insight.philips_mri_daily WHERE system_id = $1 AND local_day = ANY($2::date[])", [s, days]);
        await derive_daily(t, s, days);
      }
      const p3 = await t.one(FINGERPRINT_SQL);
      const verified = verify ? await verify(t) : null;
      throw Object.assign(new Error("ROLLBACK (rehearsal)"), { rehearsal: {
        systems: systems.length, pending_systems_before: Object.keys(pending_before).length, families: p1.families,
        daily_rows: p1.fp.daily_rows, family_rows: p1.fp.family_rows,
        second_pass_identical: JSON.stringify(p1.fp) === JSON.stringify(p2.fp),
        pending_days_identical: JSON.stringify(p1.fp) === JSON.stringify(p3), verified, preflight: pre,
      } });
    }).catch((e) => {
      if (e.rehearsal) return { rolled_back: true, ...e.rehearsal };
      throw e;
    });
  });
}

module.exports = {
  run_derive, pending_records, derive_step, derive_daily, rebuild_families, rebuild_families_tx, build_families, family_label, families_owed, write_last_run,
  daily_select, DAILY_FULL, DAILY_DAYS, DAILY_COLS, FAMILIES_ROWS_SQL, FAMILIES_COLS, SYSTEMS_SQL, FINGERPRINT_SQL, TOUCHED_CHECK_DAYS,
  SEVERITY_METRICS, GAUGES,
};
