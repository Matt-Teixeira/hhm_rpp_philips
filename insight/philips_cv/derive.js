"use strict";
// Philips CV derive (PLAN-PHILIPS-CV-INSIGHTS.md §9, CV-3; as hhm_rpp_ge insight/mri/derive.js):
// insight.philips_cv_daily and insight.philips_cv_codes from insight.philips_cv_facts. Coverage,
// capabilities and inventory are read-only queries (derived_sql.js, Q42), not tables.
//
// Runs ONLY as insight_writer, under the extract's two advisory locks (load.js with_locks), so a derive
// never overlaps an extract or the backfill tool.
//
//   daily: per system, either "full" (delete + rebuild every row of the system) or the device days the
//          extract recorded as pending (pending.js, Q40). Each system is one transaction that also clears
//          its pending entry and marks the codes as owed (codes_pending), so a failed run is redone.
//          n = facts; value_* only where value_num is set (temperature, tube counters); value_last = the
//          latest fact by host_local, then occurrence, then event_hash (Q44: content, no ids).
//   codes: rebuilt in full when owed: one row per code_key of the facts. n = counted events = distinct
//          (system, source capture, source_id): every fact of one counted event names the same source row, and
//          different events different rows (count.js; the extract keeps stored sources = rebuilt ones). Not
//          the occurrence: it is numbered per (identity, metric, dim), so two biplane reports share it
//          (CV-3 review P2-1); systems;
//          first / last seen (device time); error_type = the most common (ties: the smaller, as COLLATE
//          "C"); category from code_categories.js (Q43; os:<source> keys: the source, group "os"; a code
//          not in the map: "other"); viewer_group = rules.js GROUP[category]; label = rules.js label():
//          the reviewed label or "<group> code <key>", never text from the data (Q35).
//
//   rehearse: ONE transaction, rolled back: full rebuild, a second identical pass, a pending-days pass over
//             each system's last TOUCHED_CHECK_DAYS days (must reproduce the full rebuild), verify on the
//             uncommitted rows.
//   apply   : the pending scope (or --full), the codes if owed, then the job's last_run_* fields.
//
// The PHILIPS_CV job loads it only through the CV-5 stage (./stage.js), when INSIGHT_PHILIPS_CV_ENABLED=true.
const { pgp } = require("../db");
const { with_locks, preflight, JOB: EXTRACT_JOB } = require("./load");
const { safe_message } = require("./safe_error");
const { read_pending, scope_from_pending, DERIVE_JOB } = require("./pending");
const { GROUP, label, RULE_VERSION } = require("./rules");
const { CODE_CATEGORY } = require("./code_categories");

const TOUCHED_CHECK_DAYS = 7;

// ---------------------------------------------------------------- pure

// code_key -> { category, viewer_group }
function category_of(code_key, map = CODE_CATEGORY) {
  if (code_key.startsWith("os:")) return { category: code_key.slice(3), viewer_group: "os" };
  const category = map.get(code_key) || "other";
  return { category, viewer_group: GROUP[category] || "other" };
}

// rows: { code_key, system_id, error_type ('' = none), n, first_seen, last_seen } (one per code, system,
// error_type; device times as 'YYYY-MM-DDTHH:MM:SS') -> the philips_cv_codes rows, sorted by code_key.
function build_codes(rows, { map = CODE_CATEGORY } = {}) {
  const by = new Map();
  for (const r of rows) {
    let c = by.get(r.code_key);
    if (!c) by.set(r.code_key, (c = { n: 0, systems: new Set(), first: null, last: null, et: new Map() }));
    const n = Number(r.n);
    c.n += n;
    c.systems.add(r.system_id);
    if (c.first === null || r.first_seen < c.first) c.first = r.first_seen;
    if (c.last === null || r.last_seen > c.last) c.last = r.last_seen;
    if (r.error_type) c.et.set(r.error_type, (c.et.get(r.error_type) || 0) + n);
  }
  return [...by.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((code_key) => {
    const c = by.get(code_key);
    let et = null;
    for (const [v, n] of c.et) if (et === null || n > et[1] || (n === et[1] && v < et[0])) et = [v, n];
    const { category, viewer_group } = category_of(code_key, map);
    const l = label(code_key, viewer_group);
    return { code_key, category, viewer_group, error_type: et ? et[0] : null, label: l.label, label_reviewed: l.reviewed,
      n: c.n, systems: c.systems.size, first_seen: c.first, last_seen: c.last, rule_version: RULE_VERSION };
  });
}

// ---------------------------------------------------------------- SQL

const DAILY_COLS = "system_id, local_day, metric_key, dim, n, value_sum, value_min, value_max, value_last, first_at, last_at";
const DAILY_SELECT = `
  SELECT f.system_id, f.host_local::date AS local_day, f.metric_key, f.dim, count(*) AS n,
         sum(f.value_num) AS value_sum, min(f.value_num) AS value_min, max(f.value_num) AS value_max,
         (array_agg(f.value_num ORDER BY f.host_local DESC, f.occurrence DESC, f.event_hash DESC))[1] AS value_last,
         min(f.host_local) AS first_at, max(f.host_local) AS last_at
  FROM insight.philips_cv_facts f`;
const DAILY_FULL = [
  "DELETE FROM insight.philips_cv_daily WHERE system_id = $1",
  `INSERT INTO insight.philips_cv_daily (${DAILY_COLS}) ${DAILY_SELECT} WHERE f.system_id = $1 GROUP BY 1, 2, 3, 4`,
];
// Days as a range join, so the facts' partition pruning and (system_id, host_local) index apply.
const DAILY_DAYS = [
  "DELETE FROM insight.philips_cv_daily WHERE system_id = $1 AND local_day = ANY($2::date[])",
  `INSERT INTO insight.philips_cv_daily (${DAILY_COLS}) ${DAILY_SELECT}
   JOIN unnest($2::date[]) AS d(day) ON f.host_local >= d.day AND f.host_local < d.day + 1
   WHERE f.system_id = $1 GROUP BY 1, 2, 3, 4`,
];

const CODES_ROWS_SQL = `
  WITH e AS (SELECT DISTINCT code_key, system_id, source_capture_datetime, source_id, host_local, error_type FROM insight.philips_cv_facts)
  SELECT code_key, system_id, coalesce(error_type, '') AS error_type, count(*)::int AS n,
         to_char(min(host_local), 'YYYY-MM-DD"T"HH24:MI:SS') AS first_seen, to_char(max(host_local), 'YYYY-MM-DD"T"HH24:MI:SS') AS last_seen
  FROM e GROUP BY 1, 2, 3`;

// Every system with exports (the meta facts' systems are a subset) or daily rows.
const SYSTEMS_SQL = `SELECT system_id FROM insight.philips_cv_exports UNION SELECT system_id FROM insight.philips_cv_daily ORDER BY 1`;

const CODES_COLS = "code_key, category, viewer_group, error_type, label, label_reviewed, n, systems, first_seen, last_seen, rule_version";
const FINGERPRINT_SQL = `SELECT
  (SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) FROM (SELECT ${DAILY_COLS} FROM insight.philips_cv_daily) x) AS daily,
  (SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) FROM (SELECT ${CODES_COLS} FROM insight.philips_cv_codes) x) AS codes,
  (SELECT count(*) FROM insight.philips_cv_daily)::int AS daily_rows,
  (SELECT count(*) FROM insight.philips_cv_codes)::int AS code_rows`;

const CODES_CS = new pgp.helpers.ColumnSet(["code_key", "category", "viewer_group", "error_type", "label", "label_reviewed", "n", "systems",
  { name: "first_seen", cast: "timestamp" }, { name: "last_seen", cast: "timestamp" }, "rule_version"],
{ table: new pgp.helpers.TableName({ table: "philips_cv_codes", schema: "insight" }) });

// ---------------------------------------------------------------- DB

async function derive_daily(t, system_id, scope) {
  const [del, ins] = scope === "full" ? DAILY_FULL : DAILY_DAYS;
  const p = scope === "full" ? [system_id] : [system_id, scope];
  const deleted = (await t.result(del, p)).rowCount;
  const inserted = (await t.result(ins, p)).rowCount;
  return { system_id, scope: scope === "full" ? "full" : scope.length, deleted, inserted };
}

async function rebuild_codes(t) {
  const codes = build_codes(await t.any(CODES_ROWS_SQL));
  await t.none("DELETE FROM insight.philips_cv_codes");
  for (let i = 0; i < codes.length; i += 1000) await t.none(pgp.helpers.insert(codes.slice(i, i + 1000), CODES_CS));
  return { codes: codes.length, reviewed: codes.filter((c) => c.label_reviewed).length, other: codes.filter((c) => c.viewer_group === "other").length };
}

async function codes_owed(t) {
  const r = await t.oneOrNone("SELECT last_run_stats -> 'codes_pending' AS c FROM insight.job_state WHERE job_name = $1", [DERIVE_JOB]);
  return !!(r && r.c === true);
}

// The codes rebuild and the clearing of its marker, in one transaction.
function rebuild_codes_tx(conn, rebuild = rebuild_codes) {
  return conn.tx(async (t) => {
    const r = await rebuild(t);
    await t.none("UPDATE insight.job_state SET last_run_stats = last_run_stats - 'codes_pending', updated_at = now() WHERE job_name = $1", [DERIVE_JOB]);
    return r;
  });
}

// One system: its daily scope, its pending entry cleared and the codes marked as owed, in one transaction.
function derive_system_tx(conn, system_id, { full }) {
  return conn.tx(async (t) => {
    const pending = await read_pending(t, { lock: true });
    const entry = scope_from_pending(pending).find((x) => x.system_id === system_id);
    const scope = full ? "full" : entry && entry.scope;
    if (!scope) return { system_id, scope: "none" };
    const r = await derive_daily(t, system_id, scope);
    await t.none(
      `INSERT INTO insight.job_state (job_name, last_run_stats) VALUES ($1, '{}'::jsonb) ON CONFLICT (job_name) DO NOTHING;
       UPDATE insight.job_state SET last_run_stats = jsonb_set(coalesce(last_run_stats, '{}'::jsonb) #- ARRAY['pending', $2::text], '{codes_pending}', 'true'),
              updated_at = now() WHERE job_name = $1`, [DERIVE_JOB, system_id]);
    return r;
  });
}

// watermark_id (CV-5, plan §10.4 Q52): on success, the extract watermark this derive read under the locks, so
// "extract watermark = derive watermark" means derived through it, as GE; null (an error) leaves it unchanged.
async function write_last_run(c, { run_id, started_at, status, stats, watermark_id = null }) {
  await c.none(
    `INSERT INTO insight.job_state (job_name, last_run_stats) VALUES ($1, '{}'::jsonb) ON CONFLICT (job_name) DO NOTHING;
     UPDATE insight.job_state SET last_run_id = $2, last_run_started_at = $3, last_run_finished_at = now(), last_run_status = $4,
            last_run_stats = coalesce(last_run_stats, '{}'::jsonb) || jsonb_build_object('last', $5::jsonb),
            watermark_id = coalesce($6::bigint, watermark_id), updated_at = now()
     WHERE job_name = $1`,
    [DERIVE_JOB, run_id, started_at, status, JSON.stringify(stats), watermark_id]);
}

// Lock-free core (the caller holds the locks: run_derive, or CV-5's stage).
async function derive_step(conn, { full = false, run_id = null, started_at = new Date(), rebuild = rebuild_codes } = {}) {
  const ex = await conn.oneOrNone("SELECT watermark_id::text AS w FROM insight.job_state WHERE job_name = $1", [EXTRACT_JOB]);
  const pending = await read_pending(conn);
  const systems = full ? (await conn.any(SYSTEMS_SQL)).map((r) => r.system_id) : scope_from_pending(pending).map((x) => x.system_id);
  const daily = [];
  try {
    for (const s of systems) daily.push(await derive_system_tx(conn, s, { full }));
    const owed = systems.length > 0 || (await codes_owed(conn));
    const codes = owed ? await rebuild_codes_tx(conn, rebuild) : { skipped: "nothing pending" };
    const stats = { full, extract_watermark: ex ? ex.w : null, systems: systems.length, daily, codes };
    await conn.tx((t) => write_last_run(t, { run_id, started_at, status: "ok", stats, watermark_id: ex ? ex.w : null }));
    return { stats, pending_after: await read_pending(conn) };
  } catch (e) {
    await conn.tx((t) => write_last_run(t, { run_id, started_at, status: "error", stats: { full, daily, error: safe_message(e) } })).catch(() => {});
    throw e;
  }
}

async function run_derive(db, { mode, full = false, run_id = null, verify = null, log = () => {}, rebuild = rebuild_codes }) {
  if (!["rehearse", "apply"].includes(mode)) throw new Error(`bad mode ${mode}`);
  const started_at = new Date();
  return with_locks(db, async (conn) => {
    const pre = await preflight(conn, { mode: "apply" });
    const systems = (await conn.any(SYSTEMS_SQL)).map((r) => r.system_id);
    log(`preflight: user=${pre.user} schema_version=${pre.schema_version}; ${systems.length} systems`);
    if (mode === "apply") {
      const r = await derive_step(conn, { full, run_id, started_at, rebuild });
      return { stats: r.stats, preflight: pre, pending_after: r.pending_after };
    }
    return conn.tx(async (t) => {
      const pending_before = await read_pending(t);
      const pass = async () => {
        const daily = [];
        for (const s of systems) daily.push(await derive_daily(t, s, "full"));
        const codes = await rebuild_codes(t);
        return { daily, codes, fp: await t.one(FINGERPRINT_SQL) };
      };
      const p1 = await pass();
      const p2 = await pass();
      // the pending-days path: each system's last N days, rebuilt by day, must equal the full rebuild
      for (const s of systems) {
        const days = (await t.any("SELECT DISTINCT local_day::text AS d FROM insight.philips_cv_daily WHERE system_id = $1 ORDER BY 1 DESC LIMIT $2", [s, TOUCHED_CHECK_DAYS])).map((r) => r.d);
        if (!days.length) continue;
        await t.none("DELETE FROM insight.philips_cv_daily WHERE system_id = $1 AND local_day = ANY($2::date[])", [s, days]);
        await derive_daily(t, s, days);
      }
      const p3 = await t.one(FINGERPRINT_SQL);
      const verified = verify ? await verify(t) : null;
      throw Object.assign(new Error("ROLLBACK (rehearsal)"), { rehearsal: {
        systems: systems.length, pending_systems_before: Object.keys(pending_before).length, codes: p1.codes,
        daily_rows: p1.fp.daily_rows, code_rows: p1.fp.code_rows,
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
  run_derive, derive_step, derive_daily, rebuild_codes, rebuild_codes_tx, build_codes, category_of, codes_owed, write_last_run,
  DAILY_FULL, DAILY_DAYS, DAILY_COLS, CODES_ROWS_SQL, CODES_COLS, SYSTEMS_SQL, FINGERPRINT_SQL, TOUCHED_CHECK_DAYS,
};
