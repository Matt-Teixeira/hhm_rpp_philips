"use strict";
// Philips MRI extract: database side (PLAN-PHILIPS-MRI-INSIGHTS.md §9). The pure step is extract.js; the rules
// are rules.js.
//
// Batches and watermark (§9.2, as Philips CV): job_state 'philips_mri_extract'. A run lists the capture groups
// of log.philips_mri_logcurrent with ids above the watermark, keeps those that are new or whose (rows, max id)
// differ from their philips_mri_captures row, and takes whole groups, about BATCH_ROWS rows a batch (a larger
// group goes alone). After a batch the watermark is (the lowest id of any listed unread group) - 1, or the
// highest listed id when none is left, so a group whose ids interleave with another's is never jumped over.
//
// One transaction per batch: the groups' captures rows, their tallies (replaced), their facts (inserted;
// the source key makes a re-read add only the new rows' facts) and the watermark. A failure leaves nothing.
//
// Two reads per group (§9.1): AGG_SQL (counts by device day x type x subsystem x row type; no message text) and
// ROWS_SQL (the prefiltered rows: E / W / F, and I / S rows containing a rules.NEEDLES word). Writes only as
// insight_writer. The dry run uses the same path with an in-memory store, read-only.
const { pgp } = require("../db");
const { RULE_VERSION, REGISTRY, NEEDLES, QUOTES, SEVERE_TYPES, ET_SQL } = require("./rules");
const { build_group, new_skipped, HISTORY_START, PART_END } = require("./extract");
const { record_pending } = require("./pending");

const JOB = "philips_mri_extract";
const RECONCILE_JOB = "philips_mri_reconcile"; // job_state row: when the last continuous reconcile --apply ran (P2-8)
const RECONCILE_MANUAL_JOB = "philips_mri_reconcile_manual"; // the last reconcile --from --apply (not a checkpoint)
const LOCK_KEY = "insight_philips_mri";
const MIN_SCHEMA_VERSION = 13;
const BATCH_ROWS = 400000;
const CHUNK = 5000;
const SRC = "log.philips_mri_logcurrent";

// Canonical text forms: capture time as UTC ISO with microseconds (a group key that round-trips exactly through
// ::timestamptz); device time with microseconds (host_time keeps centiseconds).
const G = (col) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const T = (d, t) => `to_char(${d} + ${t}, 'YYYY-MM-DD"T"HH24:MI:SS.US')`; // ROWS_SQL
const IN_RANGE = `row_type = 'D' AND host_date IS NOT NULL AND host_time IS NOT NULL
                  AND host_date >= '${HISTORY_START}'::date AND host_date < '${PART_END}'::date`;
const LIKES = NEEDLES.map((w) => `%${w}%`);
if (/'/.test(QUOTES)) throw new Error("pmr: QUOTES must not hold a single quote");
const ET = ET_SQL();

// ---------------------------------------------------------------- SQL
const LIST_SQL = `
  SELECT system_id, ${G("capture_datetime")} AS g, min(id)::text AS min_id, max(id)::text AS max_id
  FROM ${SRC}
  WHERE id > $1 AND ($2::text IS NULL OR system_id = $2)
  GROUP BY system_id, capture_datetime`;
const LIST_RANGE_SQL = `
  SELECT system_id, ${G("capture_datetime")} AS g, min(id)::text AS min_id, max(id)::text AS max_id
  FROM ${SRC}
  WHERE capture_datetime >= $1::timestamptz AND capture_datetime < $2::timestamptz AND ($3::text IS NULL OR system_id = $3)
  GROUP BY system_id, capture_datetime`;
const TOTALS_SQL = `
  SELECT k.system_id, ${G("k.g")} AS g, count(e.id)::int AS n, coalesce(max(e.id), 0)::text AS max_id
  FROM unnest($1::text[], $2::timestamptz[]) AS k(system_id, g)
  LEFT JOIN ${SRC} e ON e.system_id = k.system_id AND e.capture_datetime = k.g
  GROUP BY k.system_id, k.g`;
// Reconcile (§9.2): the groups captured since $1.
const RECENT_GROUPS_SQL = `
  SELECT system_id, ${G("capture_datetime")} AS g, count(*)::int AS n, max(id)::text AS max_id, min(id)::text AS min_id
  FROM ${SRC} WHERE capture_datetime >= $1::timestamptz AND ($2::text IS NULL OR system_id = $2)
  GROUP BY system_id, capture_datetime`;
const AGG_SQL = `
  SELECT CASE WHEN host_date IS NULL OR host_time IS NULL THEN NULL ELSE host_date::text END AS day,
         coalesce(${ET}, '') AS event_type, coalesce(subsystem, '') AS subsystem, coalesce(row_type, '') AS row_type,
         count(*)::int AS n, min(id)::text AS min_id, max(id)::text AS max_id,
         to_char(min(host_date + host_time), 'YYYY-MM-DD"T"HH24:MI:SS.US') AS lo,
         to_char(max(host_date + host_time), 'YYYY-MM-DD"T"HH24:MI:SS.US') AS hi
  FROM ${SRC} WHERE system_id = $1 AND capture_datetime = $2::timestamptz
  GROUP BY 1, 2, 3, 4`;
const ROWS_SQL = `
  SELECT id::text AS id, ${T("host_date", "host_time")} AS t, ${ET} AS event_type, subsystem, message
  FROM ${SRC}
  WHERE system_id = $1 AND capture_datetime = $2::timestamptz AND ${IN_RANGE}
    AND (${ET} = ANY($3::text[]) OR translate(message, '${QUOTES}', '') ILIKE ANY($4::text[]))`;

// ---------------------------------------------------------------- pure helpers
const gkey = (system_id, g) => `${system_id}|${g}`;

// listed: [{ system_id, g, min_id, max_id }]; totals: Map key -> { n, max_id }; stored: Map key -> { rows_read, max_id }.
function plan_batches(listed, totals, stored, watermark, { batch_rows = BATCH_ROWS, max_batches = null } = {}) {
  const top = listed.reduce((m, x) => Math.max(m, Number(x.max_id)), watermark);
  const cands = [];
  let unchanged = 0;
  for (const x of listed) {
    const k = gkey(x.system_id, x.g);
    const tot = totals.get(k);
    const e = stored.get(k);
    if (e && tot && Number(e.rows_read) === tot.n && Number(e.max_id) === Number(tot.max_id)) { unchanged++; continue; }
    if (tot && tot.n === 0) { unchanged++; continue; } // the group is gone (a detached month): nothing to read
    cands.push({ system_id: x.system_id, g: x.g, min_id: Number(x.min_id), n: tot ? tot.n : 0, reread: !!e });
  }
  cands.sort((a, b) => a.min_id - b.min_id || (a.system_id < b.system_id ? -1 : 1));
  const batches = [];
  let i = 0;
  while (i < cands.length && (max_batches == null || batches.length < max_batches)) {
    const groups = [];
    let rows = 0;
    while (i < cands.length && (groups.length === 0 || rows + cands[i].n <= batch_rows)) { rows += cands[i].n; groups.push(cands[i++]); }
    // cands are sorted by min_id: the lowest unread id is the next candidate's (Codex P2-9: no copy, no spread)
    const wm = i < cands.length ? cands[i].min_id - 1 : top;
    batches.push({ groups, rows, watermark: Math.max(watermark, wm) });
  }
  let left_rows = 0;
  for (let j = i; j < cands.length; j++) left_rows += cands[j].n;
  return { batches, candidates: cands.length, unchanged, top, left_groups: cands.length - i, left_rows };
}

function final_watermark(plan, W, last_batch_watermark, { system = null, override = false } = {}) {
  if (system || override) return W;
  if (!plan.candidates) return Math.max(W, plan.top);
  return last_batch_watermark;
}

// ---------------------------------------------------------------- stores
const FACT_CS = new pgp.helpers.ColumnSet([
  "system_id", { name: "host_local", cast: "timestamp" }, "metric_key", "dim", "value_num", "rule_version", "source_id",
  { name: "source_capture_datetime", cast: "timestamptz" },
], { table: new pgp.helpers.TableName({ table: "philips_mri_facts", schema: "insight" }) });
const TALLY_CS = new pgp.helpers.ColumnSet([
  "system_id", { name: "capture_datetime", cast: "timestamptz" }, { name: "local_day", cast: "date" }, "metric_key", "dim", "n",
], { table: new pgp.helpers.TableName({ table: "philips_mri_tallies", schema: "insight" }) });

function db_store(t) {
  return {
    async stored(keys) {
      if (!keys.length) return new Map();
      const r = await t.any(`SELECT system_id, ${G("capture_datetime")} AS g, rows_read, max_id::text AS max_id FROM insight.philips_mri_captures
                             WHERE (system_id, capture_datetime) IN (SELECT * FROM unnest($1::text[], $2::timestamptz[]))`,
      [keys.map((k) => k.system_id), keys.map((k) => k.g)]);
      return new Map(r.map((x) => [gkey(x.system_id, x.g), x]));
    },
    async put_group(b) {
      const c = b.capture;
      await t.none(`INSERT INTO insight.philips_mri_captures (system_id, capture_datetime, rows_read, min_id, max_id, lo, hi, skipped, rule_version, extracted_at)
                    VALUES ($1, $2::timestamptz, $3, $4, $5, $6::timestamp, $7::timestamp, $8::jsonb, $9, now())
                    ON CONFLICT (system_id, capture_datetime) DO UPDATE SET rows_read = EXCLUDED.rows_read, min_id = EXCLUDED.min_id,
                      max_id = EXCLUDED.max_id, lo = EXCLUDED.lo, hi = EXCLUDED.hi, skipped = EXCLUDED.skipped,
                      rule_version = EXCLUDED.rule_version, extracted_at = now()`,
      [c.system_id, c.capture_datetime, c.rows_read, c.min_id, c.max_id, c.lo, c.hi, JSON.stringify(c.skipped), RULE_VERSION]);
      // derive's pending days (§10.2): the days of the tallies replaced and written, and of the facts inserted
      const days = new Set(b.tallies.map((x) => x.local_day));
      const old = await t.any("DELETE FROM insight.philips_mri_tallies WHERE system_id = $1 AND capture_datetime = $2::timestamptz RETURNING to_char(local_day, 'YYYY-MM-DD') AS d",
        [c.system_id, c.capture_datetime]);
      for (const x of old) days.add(x.d);
      for (let i = 0; i < b.tallies.length; i += CHUNK) await t.none(pgp.helpers.insert(b.tallies.slice(i, i + CHUNK), TALLY_CS));
      let inserted = 0;
      for (let i = 0; i < b.facts.length; i += CHUNK) {
        const r = await t.any(`${pgp.helpers.insert(b.facts.slice(i, i + CHUNK), FACT_CS)}
          ON CONFLICT (source_id, source_capture_datetime, metric_key, dim, host_local) DO NOTHING RETURNING to_char(host_local, 'YYYY-MM-DD') AS d`);
        inserted += r.length;
        for (const x of r) days.add(x.d);
      }
      await record_pending(t, c.system_id, [...days].sort());
      return { inserted, existing: b.facts.length - inserted, days: days.size };
    },
  };
}

// MemStore: the dry run. Starts empty; keeps the last build of each group (a re-read replaces it).
function mem_store() {
  const groups = new Map();
  return {
    groups,
    async stored() { return new Map(); },
    async put_group(b) { groups.set(gkey(b.capture.system_id, b.capture.capture_datetime), b); return { inserted: b.facts.length, existing: 0 }; },
  };
}

// ---------------------------------------------------------------- one batch
async function read_group(conn, system_id, g) {
  const aggs = (await conn.any(AGG_SQL, [system_id, g])).map((a) => ({ ...a, n: Number(a.n) }));
  const rows = await conn.any(ROWS_SQL, [system_id, g, SEVERE_TYPES, LIKES]);
  return build_group(system_id, g, aggs, rows);
}

async function process_batch(conn, store, groups, { stats, log = () => {} }) {
  for (const grp of groups) {
    const b = await read_group(conn, grp.system_id, grp.g);
    const w = await store.put_group(b);
    stats.groups++; stats.rows += b.capture.rows_read; stats.in_range += b.capture.in_range;
    stats.facts_inserted += w.inserted; stats.facts_existing += w.existing; stats.tallies += b.tallies.length;
    if (grp.reread) stats.reread++;
    for (const [k, v] of Object.entries(b.capture.skipped)) if (typeof v === "number") stats.skipped[k] += v;
  }
  log(`  batch: ${groups.length} groups, ${stats.rows} rows so far, ${stats.facts_inserted} facts`);
}

const new_stats = (mode) => ({ mode, groups: 0, reread: 0, rows: 0, in_range: 0, batches: 0, facts_inserted: 0, facts_existing: 0, tallies: 0, skipped: new_skipped() });

// ---------------------------------------------------------------- preflight, catalog, job
// Every pmr.* metric is internal (plan §8.3): customer_visible is compared too (Codex P2-13).
async function catalog_diff(c) {
  const have = await c.any(`SELECT metric_key, category, value_kind, unit, model_specific, customer_visible, rule_version FROM insight.metric_catalog
                            WHERE left(metric_key, 4) = 'pmr.' ORDER BY 1`);
  const want = REGISTRY.map((r) => `${r.key}|${r.category}|${r.value_kind}|${r.unit}|${r.model_specific}|false|${r.version}`).sort();
  const got = have.map((r) => `${r.metric_key}|${r.category}|${r.value_kind}|${r.unit}|${r.model_specific}|${r.customer_visible}|${r.rule_version}`).sort();
  return { ok: JSON.stringify(want) === JSON.stringify(got), missing: want.filter((x) => !got.includes(x)), extra: got.filter((x) => !want.includes(x)) };
}

// sources: the tables this run reads (the magnet extract adds mag.philips_mri_rmmu_magnet and log.stt_magnet).
async function preflight(c, { mode, sources = [SRC] }) {
  for (const t of sources) if (!/^[a-z_]+\.[a-z_]+$/.test(t)) throw new Error("pmr: a source table name");
  const who = await c.one(`SELECT current_user AS u, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS su,
                                  ${sources.map((t, i) => `has_table_privilege('${t}', 'SELECT') AS can_read_${i}, `).join("")}
                                  to_regclass('insight.philips_mri_facts') IS NOT NULL AS has_013`);
  const no = sources.filter((t, i) => !who[`can_read_${i}`]);
  if (no.length) throw new Error(`${who.u} has no SELECT on ${no.join(", ")} (plan §8.2 grants): grant it first`);
  const out = { user: who.u, has_013: who.has_013 };
  if (mode === "apply") {
    if (who.u !== process.env.INSIGHT_PG_USER || who.su) throw new Error(`refusing: connected as ${who.u}, expected the limited ${process.env.INSIGHT_PG_USER}`);
    const v = await c.one("SELECT coalesce(max(version), 0) AS v FROM insight.schema_migrations");
    if (v.v < MIN_SCHEMA_VERSION) throw new Error(`insight schema version ${v.v} < ${MIN_SCHEMA_VERSION}: apply migration 013 first`);
    if (!who.has_013) throw new Error(`refusing: schema version ${v.v} but insight.philips_mri_facts is missing`);
    out.schema_version = v.v;
    // a watermark with no captures row: 013 was rolled back and re-applied under an old job_state (Codex P3-3)
    const st = await c.one(`SELECT (SELECT watermark_id FROM insight.job_state WHERE job_name = $1)::text AS w,
                                   EXISTS (SELECT 1 FROM insight.philips_mri_captures) AS any_capture`, [JOB]);
    if (st.w !== null && Number(st.w) > 0 && !st.any_capture) {
      throw new Error(`refusing: job_state ${JOB} has watermark ${st.w} but philips_mri_captures is empty (013 rolled back?): reset the job row first (plan §9.2)`);
    }
    const stale = await stale_checkpoints(c);
    if (stale.length) throw new Error(`refusing: ${stale.join("; ")} (013 rolled back and re-applied?): delete every philips_mri_* job_state row, then start again from the backfill (plan §9.7)`);
  }
  if (who.has_013) {
    const cat = await catalog_diff(c);
    if (!cat.ok && mode === "apply") throw new Error(`refusing: pmr.* metric_catalog differs from the registry: ${JSON.stringify(cat)}`);
    out.catalog = cat;
  }
  return out;
}

// Every checkpoint against the rows it vouches for (Codex MRI round 2 P2-3): after 013 is rolled back and re-applied
// the tables are empty but job_state keeps its rows, so a backfill would skip the days it lists as done, and a magnet
// run would read only above its watermark. Any writer refuses until the philips_mri_* job rows are deleted (013.down
// now deletes them). -> [reasons] (empty: consistent)
async function stale_checkpoints(c) {
  const r = await c.one(`SELECT
      (SELECT watermark_id FROM insight.job_state WHERE job_name = $1)::text AS extract_w,
      (SELECT last_run_stats ->> 'done_through' FROM insight.job_state WHERE job_name = $2) AS backfill_done,
      (SELECT coalesce(last_run_stats ->> 'groups_total', '0') FROM insight.job_state WHERE job_name = $2) AS backfill_groups,
      (SELECT watermark_id FROM insight.job_state WHERE job_name = 'philips_mri_rmmu_magnet')::text AS rmmu_w,
      (SELECT watermark_id FROM insight.job_state WHERE job_name = 'philips_mri_stt_magnet')::text AS stt_w,
      (SELECT last_run_status FROM insight.job_state WHERE job_name = $3) AS reconcile_status,
      EXISTS (SELECT 1 FROM insight.philips_mri_captures) AS any_capture,
      EXISTS (SELECT 1 FROM insight.philips_mri_magnet_facts WHERE source = 'rmmu_magnet') AS any_rmmu,
      EXISTS (SELECT 1 FROM insight.philips_mri_magnet_facts WHERE source = 'stt_magnet') AS any_stt`, [JOB, BACKFILL_JOB, RECONCILE_JOB]);
  const out = [];
  if (!r.any_capture) {
    if (r.extract_w !== null && Number(r.extract_w) > 0) out.push(`${JOB} has watermark ${r.extract_w} but no captures`);
    if (r.backfill_done && Number(r.backfill_groups) > 0) out.push(`${BACKFILL_JOB} read ${r.backfill_groups} capture groups through ${r.backfill_done} but there are no captures`);
    if (r.reconcile_status === "ok") out.push(`${RECONCILE_JOB} has a checkpoint but there are no captures`);
  }
  if (!r.any_rmmu && r.rmmu_w !== null && Number(r.rmmu_w) > 0) out.push(`philips_mri_rmmu_magnet has watermark ${r.rmmu_w} but no RMMU facts`);
  if (!r.any_stt && r.stt_w !== null && Number(r.stt_w) > 0) out.push(`philips_mri_stt_magnet has watermark ${r.stt_w} but no self-test facts`);
  return out;
}

async function read_job(c, job = JOB) {
  return c.oneOrNone("SELECT watermark_id::text AS watermark_id, last_run_stats, last_run_started_at, last_run_status FROM insight.job_state WHERE job_name = $1", [job]);
}

async function write_job(c, { watermark_id, run_id, started_at, status, stats, job = JOB }) {
  await c.none(`INSERT INTO insight.job_state (job_name, watermark_id, last_run_id, last_run_started_at, last_run_finished_at, last_run_status, last_run_stats, updated_at)
                VALUES ($1, $2, $3, $4, now(), $5, $6::jsonb, now())
                ON CONFLICT (job_name) DO UPDATE SET watermark_id = EXCLUDED.watermark_id, last_run_id = EXCLUDED.last_run_id,
                  last_run_started_at = EXCLUDED.last_run_started_at, last_run_finished_at = now(), last_run_status = EXCLUDED.last_run_status,
                  last_run_stats = EXCLUDED.last_run_stats, updated_at = now()`,
  [job, watermark_id, run_id, started_at, status, JSON.stringify(stats)]);
}

async function totals_of(c, listed) {
  const r = listed.length ? await c.any(TOTALS_SQL, [listed.map((x) => x.system_id), listed.map((x) => x.g)]) : [];
  return new Map(r.map((x) => [gkey(x.system_id, x.g), { n: x.n, max_id: Number(x.max_id) }]));
}

async function with_lock(db, fn) {
  return db.task(async (conn) => {
    const a = await conn.one("SELECT pg_try_advisory_lock(hashtext($1)) AS got", [LOCK_KEY]);
    if (!a.got) return { skipped: "another Philips MRI extract holds the lock" };
    try { return await fn(conn); } finally { await conn.one("SELECT pg_advisory_unlock(hashtext($1)) AS ok", [LOCK_KEY]); }
  });
}

// ---------------------------------------------------------------- apply
// Lock-free core (the caller holds the lock). groups_override (reconcile): re-read exactly these groups; the
// watermark doesn't move. stats.error is the masked message only.
// A batch reads its groups in one snapshot, so a chunk committed between AGG_SQL and ROWS_SQL can't give a group two
// views (Codex P2-7). One writer (the advisory lock), so REPEATABLE READ raises no serialization failure here.
const rr_tx = { mode: new pgp.txMode.TransactionMode({ tiLevel: pgp.txMode.isolationLevel.repeatableRead }) };

async function extract_step(conn, { run_id, started_at = new Date(), system = null, max_batches = null, log = () => {}, groups_override = null, safe_message = (e) => String(e && e.message) }) {
  const job = await read_job(conn);
  const W = job ? Number(job.watermark_id) : 0;
  // From an empty watermark a run would list, count and plan the whole history first (Codex P2-9): the throttled
  // backfill (plan §9.4) sets the starting watermark; until then the regular path refuses.
  if (!groups_override && !W) throw new Error(`refusing: no watermark for ${JOB}; the backfill (plan §9.4) sets it first`);
  const stats = new_stats("apply");
  let plan;
  if (groups_override) {
    plan = plan_batches(groups_override.map((x) => ({ ...x, max_id: 0 })), await totals_of(conn, groups_override), new Map(), W, { max_batches });
    for (const b of plan.batches) b.watermark = W;
  } else {
    const listed = await conn.any(LIST_SQL, [W, system]);
    const totals = await totals_of(conn, listed);
    const stored = await db_store(conn).stored(listed.map((x) => ({ system_id: x.system_id, g: x.g })));
    plan = plan_batches(listed, totals, stored, W, { max_batches });
    if (system) for (const b of plan.batches) b.watermark = W;
    log(`plan: watermark ${W}; ${listed.length} groups listed, ${plan.candidates} new or changed, ${plan.unchanged} unchanged; ${plan.batches.length} batches`);
  }
  let watermark = W;
  try {
    for (const b of plan.batches) {
      const next = JSON.parse(JSON.stringify(stats));
      await conn.tx(rr_tx, async (t) => {
        await process_batch(t, db_store(t), b.groups, { stats: next, log });
        next.batches++;
        await write_job(t, { watermark_id: b.watermark, run_id, started_at, status: "ok", stats: next });
      });
      Object.assign(stats, next);
      watermark = b.watermark;
    }
    watermark = final_watermark(plan, W, watermark, { system, override: !!groups_override });
    await conn.tx((t) => write_job(t, { watermark_id: watermark, run_id, started_at, status: "ok", stats }));
  } catch (e) {
    stats.error = safe_message(e);
    await conn.tx((t) => write_job(t, { watermark_id: watermark, run_id, started_at, status: "error", stats })).catch(() => {});
    throw e;
  }
  return { watermark_before: W, watermark, stats, behind_groups: plan.left_groups, behind_rows: plan.left_rows };
}

// Reconcile (§9.2): groups captured since `since` whose source (rows, max id) differs from their captures row, or
// that have none below the watermark. Read-only; apply re-reads them through extract_step.
// since:
//   manual (`from` given): `from`. A manual repair is not a checkpoint: it writes its own job row
//     (RECONCILE_MANUAL_JOB) and never moves the continuous one (Codex MRI round 2 P2-1).
//   continuous: the earlier of now - days and one day before the last successful continuous reconcile (Codex P2-8),
//     so a gap between reconciles never ages a late commit out. Before the first one, the earlier of now - days and
//     the backfill's fresh_from (P2-1): the first day the backfill scanned less than FRESH_MS after it ended. Only
//     such a day can have had a capture transaction still open when it was scanned (a capture commits in seconds);
//     a day scanned later was complete. So the first reconcile re-checks every day whose scan could have missed a
//     late commit, however long the hand-over was delayed.
function reconcile_since(now, days, last_ok_started_at, from = null, fresh_from = null) {
  if (from) return new Date(from).toISOString();
  const base = now.getTime() - days * 864e5;
  const last = last_ok_started_at ? new Date(last_ok_started_at).getTime() - 864e5
    : fresh_from ? Date.parse(`${fresh_from}T00:00:00Z`) : base;
  return new Date(Math.min(base, last)).toISOString();
}

async function reconcile_plan(c, { days = 3, system = null, from = null, now = new Date() } = {}) {
  const rj = await read_job(c, RECONCILE_JOB);
  const last_ok = rj && rj.last_run_status === "ok" ? rj.last_run_started_at : null;
  const bf = last_ok || from ? null : await read_job(c, BACKFILL_JOB);
  const fresh_from = (bf && bf.last_run_stats && bf.last_run_stats.fresh_from) || null;
  const since = reconcile_since(now, days, last_ok, from, fresh_from);
  const src = await c.any(RECENT_GROUPS_SQL, [since, system]);
  const job = await read_job(c);
  const W = job ? Number(job.watermark_id) : 0;
  const stored = await db_store(c).stored(src.map((x) => ({ system_id: x.system_id, g: x.g })));
  const out = [];
  for (const s of src) {
    const e = stored.get(gkey(s.system_id, s.g));
    if (e && Number(e.rows_read) === s.n && Number(e.max_id) === Number(s.max_id)) continue;
    if (!e && Number(s.min_id) > W) continue; // not reached yet: the regular path takes it
    out.push({ system_id: s.system_id, g: s.g, min_id: s.min_id, source_rows: s.n, stored_rows: e ? Number(e.rows_read) : null });
  }
  const basis = from ? "manual" : last_ok ? "last_reconcile" : fresh_from ? "backfill_fresh_from" : "days";
  return { since, basis, watermark: W, groups: src.length, differ: out };
}

// The reconcile --apply core (the caller holds the lock). Refused before the start watermark: until the hand-over
// the backfill owns every group. Writes RECONCILE_JOB (continuous) or RECONCILE_MANUAL_JOB (with `from`).
async function reconcile_apply(conn, { from = null, run_id, started_at = new Date(), log = () => {}, safe_message } = {}) {
  const plan = await reconcile_plan(conn, { from, now: started_at });
  if (!plan.watermark) throw new Error(`refusing: no watermark for ${JOB} yet; reconcile starts after the hand-over (plan §9.4)`);
  let out = plan;
  if (plan.differ.length) {
    const x = await extract_step(conn, { run_id, log, safe_message, groups_override: plan.differ });
    out = { ...plan, repaired: plan.differ.length - x.behind_groups, stats: x.stats };
  }
  // written only after a clean run
  await conn.tx((t) => write_job(t, { job: from ? RECONCILE_MANUAL_JOB : RECONCILE_JOB, watermark_id: 0, run_id, started_at, status: "ok",
    stats: { since: plan.since, basis: plan.basis, differ: plan.differ.length } }));
  return out;
}

// ---------------------------------------------------------------- backfill (plan §9.4)
// Captures 2026-07 -> now, one capture day at a time, throttled: whole groups in batches of BACKFILL_ROWS rows, each
// in its own REPEATABLE READ transaction, a pause between batches (outside any transaction). The regular watermark is
// not touched; set_start_watermark() hands over once the backfill reaches its end day.
// Progress (job_state 'philips_mri_backfill', last_run_stats), one CONTIGUOUS interval (Codex MRI round 2 P1-3):
//   covered_from   the first day of the run (set when its first day finishes)
//   done_through   the last finished day; every day from covered_from to it is done
//   fresh_from     the first day scanned less than FRESH_MS after it ended (null: none), for the first reconcile
//   groups_total   capture groups read over all runs (a stale-checkpoint check: preflight)
// A later run must give the same --from (it resumes after done_through); any other --from is refused, so a run can
// never jump over days it has not done. The hand-over needs covered_from <= HISTORY_START (2026-07-01, Q9) and
// done_through >= the day before its --to.
const BACKFILL_JOB = "philips_mri_backfill";
const BACKFILL_ROWS = 100000;
const FRESH_MS = 2 * 864e5;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const next_day = (d) => new Date(Date.parse(`${d}T00:00:00Z`) + 864e5).toISOString().slice(0, 10);

const progress_of = (job) => {
  const st = (job && job.last_run_stats) || {};
  return { covered_from: st.covered_from || null, done_through: st.done_through || null, fresh_from: st.fresh_from || null,
    groups_total: Number(st.groups_total || 0) };
};
// -> a refusal (string) or null: a run from `from` may continue this progress
function backfill_refusal(from, prog) {
  if (!prog.done_through) return null;
  if (prog.covered_from !== from) {
    return `the backfill progress covers ${prog.covered_from} .. ${prog.done_through}; resume with --from ${prog.covered_from} (one contiguous run; another --from would leave a gap)`;
  }
  return null;
}

// [from, to) capture days after done_through (the progress is contiguous from `from`)
function backfill_days(from, to, done_through = null) {
  const out = [];
  if (done_through && done_through >= to) return out; // already through the range: reconcile repairs, not a redo
  let d = done_through && done_through >= from ? next_day(done_through) : from;
  for (; d < to; d = next_day(d)) out.push(d);
  return out;
}

async function backfill(conn, { from, to, run_id, started_at = new Date(), pause_ms = 2000, batch_rows = BACKFILL_ROWS, max_days = null, log = () => {}, safe_message = (e) => String(e && e.message), now = () => Date.now() }) {
  const prog = progress_of(await read_job(conn, BACKFILL_JOB));
  const refuse = backfill_refusal(from, prog);
  if (refuse) throw new Error(`refusing: ${refuse}`);
  const days = backfill_days(from, to, prog.done_through).slice(0, max_days == null ? undefined : max_days);
  const stats = { ...new_stats("backfill"), from, to, ...prog, days: 0 };
  try {
    for (const day of days) {
      const scanned_at = now();
      const listed = await conn.any(LIST_RANGE_SQL, [`${day}T00:00:00Z`, `${next_day(day)}T00:00:00Z`, null]);
      const totals = await totals_of(conn, listed);
      const stored = await db_store(conn).stored(listed.map((x) => ({ system_id: x.system_id, g: x.g })));
      const plan = plan_batches(listed, totals, stored, 0, { batch_rows });
      for (const b of plan.batches) {
        const next = JSON.parse(JSON.stringify(stats));
        await conn.tx(rr_tx, async (t) => {
          await process_batch(t, db_store(t), b.groups, { stats: next, log });
          next.batches++;
          await write_job(t, { job: BACKFILL_JOB, watermark_id: 0, run_id, started_at, status: "ok", stats: next });
        });
        Object.assign(stats, next);
        if (pause_ms) await sleep(pause_ms);
      }
      if (!stats.covered_from) stats.covered_from = day;
      if (!stats.fresh_from && scanned_at - Date.parse(`${next_day(day)}T00:00:00Z`) < FRESH_MS) stats.fresh_from = day;
      stats.done_through = day; stats.days++; stats.groups_total = prog.groups_total + stats.groups;
      await conn.tx((t) => write_job(t, { job: BACKFILL_JOB, watermark_id: 0, run_id, started_at, status: "ok", stats }));
      log(`backfill: ${day} done (${listed.length} groups, ${plan.candidates} read); ${stats.rows} rows so far`);
    }
  } catch (e) {
    // done_through stays at the last finished day: the next run redoes this day (stored groups are skipped as unchanged)
    stats.error = safe_message(e);
    await conn.tx((t) => write_job(t, { job: BACKFILL_JOB, watermark_id: 0, run_id, started_at, status: "error", stats })).catch(() => {});
    throw e;
  }
  return { ...stats, left_days: backfill_days(from, to, stats.done_through).length };
}

// The regular watermark after a backfill through `to` (exclusive): just below the first id captured at or after `to`
// (or the highest id when none is), only while the regular job has no watermark. Groups captured before `to` with
// higher ids are listed again by the regular path and skipped as unchanged (their captures row matches).
// Refused unless the backfill's contiguous progress starts at or before HISTORY_START and reaches the day before `to`
// (P1-3), and when the watermark would be 0 (P3-2: 0 means "unset" to the regular extract).
// Read-only: what set_start_watermark would write, and whether it may.
async function start_watermark_plan(c, { to }) {
  const job = await read_job(c);
  const prog = progress_of(await read_job(c, BACKFILL_JOB));
  const done = prog.done_through;
  const r = await c.one(`SELECT (SELECT min(id) FROM ${SRC} WHERE capture_datetime >= $1::timestamptz)::text AS first_after,
                                (SELECT max(id) FROM ${SRC})::text AS top`, [`${to}T00:00:00Z`]);
  const watermark = r.first_after !== null ? Number(r.first_after) - 1 : Number(r.top || 0);
  const refuse = job && Number(job.watermark_id) > 0 ? `${JOB} already has watermark ${job.watermark_id}`
    : !done || next_day(done) < to ? `the backfill is done through ${done || "nothing"}, not through the day before ${to}`
    : !prog.covered_from || prog.covered_from > HISTORY_START ? `the backfill starts at ${prog.covered_from}, after the history start ${HISTORY_START}`
    : watermark < 1 ? `no logcurrent row is before ${to}: the watermark would be 0, which the regular extract reads as unset; choose a later --to`
    : null;
  return { to, covered_from: prog.covered_from, done_through: done, fresh_from: prog.fresh_from, watermark, refuse };
}

async function set_start_watermark(conn, { to, run_id, started_at = new Date() }) {
  const p = await start_watermark_plan(conn, { to });
  if (p.refuse) throw new Error(`refusing: ${p.refuse}`);
  await conn.tx((t) => write_job(t, { watermark_id: p.watermark, run_id, started_at, status: "ok", stats: { set_by: "backfill", to } }));
  return p;
}

// Read-only: the days a backfill run would still do, or why it would be refused.
async function backfill_status(c, { from, to }) {
  const job = await read_job(c, BACKFILL_JOB);
  const prog = progress_of(job);
  const refuse = backfill_refusal(from, prog);
  const days = refuse ? [] : backfill_days(from, to, prog.done_through);
  return { from, to, ...prog, last_status: job ? job.last_run_status : null, refuse, days_left: days.length, next_day: days[0] || null };
}

// ---------------------------------------------------------------- dry run
// READ-ONLY: extract the groups captured in [from, to) as if nothing were extracted, in memory.
// -> cells: Map 'system|day|metric|dim' -> { n, max } (facts and tallies), plus stats.
async function run_dry(c, { from, to, system = null, log = () => {} }) {
  const listed = await c.any(LIST_RANGE_SQL, [from, to, system]);
  const totals = await totals_of(c, listed);
  const plan = plan_batches(listed, totals, new Map(), 0);
  const store = mem_store();
  const stats = new_stats("dry-run");
  for (const b of plan.batches) { await process_batch(c, store, b.groups, { stats, log }); stats.batches++; }
  const cells = new Map();
  const bump = (k, v) => { const x = cells.get(k) || { n: 0, max: null }; x.n += 1 * (v.n || 1); if (v.value != null) x.max = x.max == null ? v.value : Math.max(x.max, v.value); cells.set(k, x); };
  for (const b of store.groups.values()) {
    for (const f of b.facts) bump(`${f.system_id}|${f.host_local.slice(0, 10)}|${f.metric_key}|${f.dim}`, { n: 1, value: f.value_num });
    for (const x of b.tallies) bump(`${x.system_id}|${x.local_day}|${x.metric_key}|${x.dim}`, { n: x.n });
  }
  const groups = [...store.groups.values()];
  return { plan: { groups: listed.length, batches: plan.batches.length }, stats, cells, groups, captures: groups.map((b) => b.capture) };
}

module.exports = {
  extract_step, reconcile_plan, reconcile_since, reconcile_apply, run_dry, rr_tx, RECONCILE_JOB, RECONCILE_MANUAL_JOB, stale_checkpoints,
  backfill, backfill_days, backfill_refusal, backfill_status, FRESH_MS, set_start_watermark, start_watermark_plan, BACKFILL_JOB, BACKFILL_ROWS, next_day, process_batch, plan_batches, final_watermark, preflight, catalog_diff, read_job, write_job,
  db_store, mem_store, new_stats, with_lock, gkey, read_group, totals_of,
  JOB, LOCK_KEY, BATCH_ROWS, MIN_SCHEMA_VERSION, LIST_SQL, LIST_RANGE_SQL, TOTALS_SQL, RECENT_GROUPS_SQL, AGG_SQL, ROWS_SQL, FACT_CS, TALLY_CS,
};
