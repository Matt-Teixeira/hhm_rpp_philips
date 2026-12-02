"use strict";
// Philips CV extract: database side (PLAN-PHILIPS-CV-INSIGHTS.md §8.4). The pure steps are in extract.js,
// count.js, identity.js, rules.js.
//
// Batches and watermark (round 1 P2-4): job_state 'philips_cv_extract'. A run lists the export groups with
// rows above the watermark, keeps those that are new or differ from their exports row (rows, max id), and
// takes whole groups, about BATCH_ROWS rows a batch (a larger group goes alone). After a batch the
// watermark is (the lowest id of any listed unread row) - 1, or the highest listed id when none is left,
// so a group whose ids interleave with another's is never jumped over.
//
// One transaction per batch: the groups' exports rows and spans, the rebuilt days (facts diff +
// philips_cv_days), and the watermark (Q37). A failure leaves nothing of the batch.
//
// Rebuild per system-day (Q37): every device day a batch's spans (new, and the replaced spans of a re-read
// group) cover, inside the facts partitions, is rebuilt from every extracted view of it: the stored spans
// covering it give the source id ranges; their rows of that day are read (memo only for the 3 codes,
// Q31), counted (count.js) and diffed against the stored facts. A day is FROZEN when any span covering it
// belongs to a capture month that is no longer attached: never rebuilt; the touch is counted.
//
// Late commits (Q34): the run holds the backfill tool's advisory lock (philips_cv_backfill) while it
// reads and writes; `reconcile` compares every group on the attached months with its exports row and
// re-reads any that differ.
//
// Software version (Q19, A6): public.logfile_event_history_metadata, re-read whole each run (52k rows),
// insert-only, deduped on sha256(system_id, host_datetime, value); host_local = host_datetime in the site's
// zone (the parser's default America/New_York). Code key 760060075; never part of a day rebuild.
//
// Derive's pending days (§9.2, Q40): in the same transaction, every day whose rebuild changed a fact and
// every day run_meta added a fact on is recorded for derive (pending.js).
//
// Writes only as insight_writer. The dry run uses the same path with an in-memory store, read-only.
const { pgp } = require("../db");
const { RULE_VERSION, REGISTRY, MEMO_CODES, META_CODE_KEY, check_fact } = require("./rules");
const { group_pass, prepare, build_day, diff, span_days, new_skipped, HISTORY_START, PART_END, day_of, next_day } = require("./extract");
const { record_pending } = require("./pending");
const { safe_message } = require("./safe_error");

const JOB = "philips_cv_extract";
const LOCK_KEY = "insight_philips_cv";
const BACKFILL_LOCK = "philips_cv_backfill";
const MIN_SCHEMA_VERSION = 10;
const BATCH_ROWS = 50000;
const CHUNK = 5000;

// Canonical text forms: capture time as UTC ISO with microseconds (a group key that round-trips exactly
// through ::timestamptz); device time to the second.
const G = (col) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const T = (d, t) => `to_char(${d} + ${t}, 'YYYY-MM-DD"T"HH24:MI:SS')`;

// ---------------------------------------------------------------- SQL
const LIST_SQL = `
  SELECT system_id, ${G("capture_datetime")} AS g, min(id)::text AS min_id, max(id)::text AS max_id
  FROM log.philips_cv_eventlog
  WHERE id > $1 AND ($2::text IS NULL OR system_id = $2)
  GROUP BY system_id, capture_datetime`;
// Dry run: the groups of a capture range, from scratch.
const LIST_RANGE_SQL = `
  SELECT system_id, ${G("capture_datetime")} AS g, min(id)::text AS min_id, max(id)::text AS max_id
  FROM log.philips_cv_eventlog
  WHERE capture_datetime >= $1::timestamptz AND capture_datetime < $2::timestamptz AND ($3::text IS NULL OR system_id = $3)
  GROUP BY system_id, capture_datetime`;
const TOTALS_SQL = `
  SELECT k.system_id, ${G("k.g")} AS g, count(e.id)::int AS n, coalesce(max(e.id), 0)::text AS max_id
  FROM unnest($1::text[], $2::timestamptz[]) AS k(system_id, g)
  LEFT JOIN log.philips_cv_eventlog e ON e.system_id = k.system_id AND e.capture_datetime = k.g
  GROUP BY k.system_id, k.g`;
// Reconciliation (Q34): every group of the attached months.
const ALL_GROUPS_SQL = `
  SELECT system_id, ${G("capture_datetime")} AS g, count(*)::int AS n, max(id)::text AS max_id, min(id)::text AS min_id
  FROM log.philips_cv_eventlog WHERE ($1::text IS NULL OR system_id = $1)
  GROUP BY system_id, capture_datetime`;
const LIGHT_SQL = `
  SELECT id::text AS id, lod, CASE WHEN host_date IS NULL OR host_time IS NULL THEN NULL ELSE ${T("host_date", "host_time")} END AS t
  FROM log.philips_cv_eventlog WHERE system_id = $1 AND capture_datetime = $2::timestamptz`;
// One system's rows of some device days from some spans. memo is returned ONLY for the 3 memo codes on the
// Information path (Q31); for every other row the query returns NULL in its place.
const DAY_ROWS_SQL = `
  SELECT e.id::text AS id, ${G("e.capture_datetime")} AS g, ${T("e.host_date", "e.host_time")} AS t,
         e.system_id, e.host_date::text AS host_date, e.host_time::text AS host_time, e.error_type, e.num_1, e.technical_event_id,
         e.category, e.description, e.channel_id, e.module, e.source, e.line, e.message,
         CASE WHEN e.technical_event_id IN (${MEMO_CODES.join(", ")}) AND coalesce(e.error_type, 'Information') = 'Information'
              THEN e.memo END AS memo
  FROM unnest($2::timestamptz[], $3::bigint[], $4::bigint[]) AS s(g, id_lo, id_hi)
  CROSS JOIN LATERAL (
    SELECT x.id, x.capture_datetime, x.system_id, x.host_date, x.host_time, x.error_type, x.num_1, x.technical_event_id,
           x.category, x.description, x.channel_id, x.module, x.source, x.line, x.message, x.memo
    FROM log.philips_cv_eventlog x
    WHERE x.capture_datetime = s.g AND x.id BETWEEN s.id_lo AND s.id_hi AND x.system_id = $1
      AND x.host_date = ANY($5::date[]) AND x.host_time IS NOT NULL AND x.lod IS NOT TRUE) e`;
const ATTACHED_SQL = `
  SELECT pg_get_expr(c.relpartbound, c.oid) AS b FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
  WHERE i.inhparent = 'log.philips_cv_eventlog'::regclass AND NOT i.inhdetachpending
  ORDER BY 1`;
const META_SQL = `
  WITH m AS (
    SELECT m.id::text AS id, m.system_id, ${G("m.host_datetime")} AS g, m.value,
           to_char(m.host_datetime AT TIME ZONE coalesce(nullif(st.time_zone_id, ''), 'America/New_York'), 'YYYY-MM-DD"T"HH24:MI:SS') AS t
    FROM public.logfile_event_history_metadata m
    LEFT JOIN public.systems sy ON sy.id = m.system_id
    LEFT JOIN public.sites st ON st.id = sy.site_id
    WHERE m.name = 'software_version' AND m.value IS NOT NULL AND m.system_id = ANY($1::text[]))
  SELECT m.*, encode(sha256(convert_to(concat_ws(chr(31), m.system_id, m.g, m.value), 'UTF8')), 'hex') AS h FROM m`;

// ---------------------------------------------------------------- pure helpers
const gkey = (system_id, g) => `${system_id}|${g}`;

// Partition bounds -> [{ from, to }] in ms (a DEFAULT partition holds everything).
function attached_ranges(bounds) {
  return bounds.map((b) => {
    if (/DEFAULT/i.test(b)) return { from: -Infinity, to: Infinity };
    const m = /FROM \('([^']+)'\) TO \('([^']+)'\)/.exec(b);
    if (!m) throw new Error(`unreadable partition bound: ${b}`);
    const ms = (s) => Date.parse(s.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00"));
    return { from: ms(m[1]), to: ms(m[2]) };
  });
}
const is_attached = (ranges, g) => { const x = Date.parse(g); return ranges.some((r) => x >= r.from && x < r.to); };
const read_bounds = async (conn) => (await conn.any(ATTACHED_SQL)).map((r) => r.b);

// listed: [{ system_id, g, min_id, max_id }] (ids above the watermark); totals: Map key -> { n, max_id }
// (whole group); exports: Map key -> { rows_read, max_id }. -> { batches: [{ groups, watermark }], unchanged }
function plan_batches(listed, totals, exports, watermark, { batch_rows = BATCH_ROWS, max_batches = null } = {}) {
  const top = listed.reduce((m, x) => Math.max(m, Number(x.max_id)), watermark);
  const cands = [];
  let unchanged = 0;
  for (const x of listed) {
    const k = gkey(x.system_id, x.g);
    const tot = totals.get(k);
    const e = exports.get(k);
    if (e && tot && Number(e.rows_read) === tot.n && Number(e.max_id) === Number(tot.max_id)) { unchanged++; continue; }
    cands.push({ system_id: x.system_id, g: x.g, min_id: Number(x.min_id), n: tot ? tot.n : 0, reread: !!e });
  }
  cands.sort((a, b) => a.min_id - b.min_id || (a.system_id < b.system_id ? -1 : 1));
  const batches = [];
  let i = 0;
  while (i < cands.length && (max_batches == null || batches.length < max_batches)) {
    const groups = [];
    let rows = 0;
    while (i < cands.length && (groups.length === 0 || rows + cands[i].n <= batch_rows)) { rows += cands[i].n; groups.push(cands[i++]); }
    const rest = cands.slice(i);
    const wm = rest.length ? Math.min(...rest.map((c) => c.min_id)) - 1 : top;
    batches.push({ groups, rows, watermark: Math.max(watermark, wm) });
  }
  // candidates no planned batch takes (CV-5: one batch per run; the next runs take the rest)
  const left = cands.slice(i);
  return { batches, candidates: cands.length, unchanged, top, left_groups: left.length, left_rows: left.reduce((s, c) => s + c.n, 0) };
}

// The watermark after a run's batches (plan §10.4 step 2). With no candidate at all (every listed group already
// accounted for), it moves to the top listed id, as a batch that leaves nothing behind would. A one-system run
// and a reconciliation re-read never move the shared watermark.
function final_watermark(plan, W, last_batch_watermark, { system = null, override = false } = {}) {
  if (system || override) return W;
  if (!plan.candidates) return Math.max(W, plan.top);
  return last_batch_watermark;
}

// ---------------------------------------------------------------- stores
// DbStore: the real tables, inside one batch transaction t.
function db_store(t) {
  return {
    async exports(keys) {
      if (!keys.length) return new Map();
      const r = await t.any(`SELECT system_id, ${G("capture_datetime")} AS g, rows_read, max_id::text AS max_id FROM insight.philips_cv_exports
                             WHERE (system_id, capture_datetime) IN (SELECT * FROM unnest($1::text[], $2::timestamptz[]))`,
      [keys.map((k) => k.system_id), keys.map((k) => k.g)]);
      return new Map(r.map((x) => [gkey(x.system_id, x.g), x]));
    },
    async put_group(system_id, g, gp) {
      const old = await t.any(`SELECT stretch, to_char(lo, 'YYYY-MM-DD"T"HH24:MI:SS') AS lo, to_char(hi, 'YYYY-MM-DD"T"HH24:MI:SS') AS hi
                               FROM insight.philips_cv_export_spans WHERE system_id = $1 AND capture_datetime = $2::timestamptz`, [system_id, g]);
      await t.none(`INSERT INTO insight.philips_cv_exports (system_id, capture_datetime, rows_read, max_id, stretches, days_touched, skipped, rule_version, extracted_at)
                    VALUES ($1, $2::timestamptz, $3, $4, $5, $6, $7::jsonb, $8, now())
                    ON CONFLICT (system_id, capture_datetime) DO UPDATE SET rows_read = EXCLUDED.rows_read, max_id = EXCLUDED.max_id,
                      stretches = EXCLUDED.stretches, days_touched = EXCLUDED.days_touched, skipped = EXCLUDED.skipped,
                      rule_version = EXCLUDED.rule_version, extracted_at = now()`,
      [system_id, g, gp.rows_read, gp.max_id, gp.stretches, gp.days_touched.length, JSON.stringify(gp.skipped), RULE_VERSION]);
      await t.none("DELETE FROM insight.philips_cv_export_spans WHERE system_id = $1 AND capture_datetime = $2::timestamptz", [system_id, g]);
      if (gp.spans.length) {
        await t.none(`INSERT INTO insight.philips_cv_export_spans (system_id, capture_datetime, stretch, lo, hi, id_lo, id_hi)
                      SELECT $1, $2::timestamptz, * FROM unnest($3::int[], $4::timestamp[], $5::timestamp[], $6::bigint[], $7::bigint[])`,
        [system_id, g, gp.spans.map((s) => s.stretch), gp.spans.map((s) => s.lo), gp.spans.map((s) => s.hi), gp.spans.map((s) => s.id_lo), gp.spans.map((s) => s.id_hi)]);
      }
      return old;
    },
    async set_skipped(system_id, g, skipped) {
      await t.none("UPDATE insight.philips_cv_exports SET skipped = $3::jsonb WHERE system_id = $1 AND capture_datetime = $2::timestamptz",
        [system_id, g, JSON.stringify(skipped)]);
    },
    async spans(system_id, first_day, last_day) {
      const r = await t.any(`SELECT ${G("capture_datetime")} AS g, stretch, to_char(lo, 'YYYY-MM-DD"T"HH24:MI:SS') AS lo,
                                    to_char(hi, 'YYYY-MM-DD"T"HH24:MI:SS') AS hi, id_lo::text AS id_lo, id_hi::text AS id_hi
                             FROM insight.philips_cv_export_spans
                             WHERE system_id = $1 AND lo < ($3::date + 1)::timestamp AND hi >= $2::date::timestamp`, [system_id, first_day, last_day]);
      return r.map((s) => ({ ...s, id_lo: Number(s.id_lo), id_hi: Number(s.id_hi) }));
    },
    async existing(system_id, days) {
      const facts = await t.any(`SELECT id::text AS id, to_char(host_local, 'YYYY-MM-DD"T"HH24:MI:SS') AS host_local, encode(event_hash, 'hex') AS event_hash,
                                        occurrence, metric_key, dim, code_key, error_type, value_num, status, rule_version,
                                        source_id::text AS source_id, ${G("source_capture_datetime")} AS source_capture_datetime
                                 FROM insight.philips_cv_facts
                                 WHERE system_id = $1 AND host_local >= $2::date::timestamp AND host_local < ($3::date + 1)::timestamp
                                   AND host_local::date = ANY($4::date[]) AND NOT (metric_key = 'pcv.inventory' AND code_key = $5)`,
      [system_id, days[0], days[days.length - 1], days, META_CODE_KEY]);
      const drows = await t.any(`SELECT local_day::text AS local_day, frozen FROM insight.philips_cv_days WHERE system_id = $1 AND local_day = ANY($2::date[])`, [system_id, days]);
      return { facts, days: new Map(drows.map((d) => [d.local_day, d])) };
    },
    async write_day(d, built) {
      if (d.delete.length) {
        await t.none("DELETE FROM insight.philips_cv_facts WHERE id = ANY($1::bigint[]) AND host_local = ANY($2::timestamp[])",
          [d.delete.map((f) => f.id), [...new Set(d.delete.map((f) => f.host_local))]]);
      }
      for (const f of d.update) {
        await t.none(`UPDATE insight.philips_cv_facts SET code_key = $3, error_type = $4, value_num = $5, status = $6, rule_version = $7,
                        source_id = $8, source_capture_datetime = $9::timestamptz, extracted_at = now()
                      WHERE id = $1 AND host_local = $2::timestamp`,
        [f.id, f.host_local, f.code_key, f.error_type, f.value_num, f.status, f.rule_version, f.source_id, f.source_capture_datetime]);
      }
      for (let i = 0; i < d.insert.length; i += CHUNK) await t.none(pgp.helpers.insert(d.insert.slice(i, i + CHUNK).map(fact_row), FACT_CS));
      if (built) {
        const x = built.day;
        await t.none(`INSERT INTO insight.philips_cv_days (system_id, local_day, n_exact, n_resolved, n_added, n_split, n_edge, views, frozen, frozen_touches, rule_version, rebuilt_at)
                      VALUES ($1, $2::date, $3, $4, $5, $6, $7, $8, false, 0, $9, now())
                      ON CONFLICT (system_id, local_day) DO UPDATE SET n_exact = EXCLUDED.n_exact, n_resolved = EXCLUDED.n_resolved,
                        n_added = EXCLUDED.n_added, n_split = EXCLUDED.n_split, n_edge = EXCLUDED.n_edge, views = EXCLUDED.views,
                        rule_version = EXCLUDED.rule_version, rebuilt_at = now()`,
        [x.system_id, x.local_day, x.n_exact, x.n_resolved, x.n_added, x.n_split, x.n_edge, x.views, x.rule_version]);
      }
    },
    async record_pending(system_id, days) { await record_pending(t, system_id, days); },
    async frozen_touch(system_id, day) {
      await t.none(`INSERT INTO insight.philips_cv_days (system_id, local_day, frozen, frozen_touches, rule_version)
                    VALUES ($1, $2::date, true, 1, $3)
                    ON CONFLICT (system_id, local_day) DO UPDATE SET frozen = true, frozen_touches = insight.philips_cv_days.frozen_touches + 1`,
      [system_id, day, RULE_VERSION]);
    },
  };
}

const FACT_CS = new pgp.helpers.ColumnSet([
  "system_id", { name: "host_local", cast: "timestamp" }, { name: "event_hash", cast: "bytea" }, "occurrence", "metric_key", "dim", "code_key",
  "error_type", "value_num", "status", "rule_version", "source_id", { name: "source_capture_datetime", cast: "timestamptz" },
], { table: new pgp.helpers.TableName({ table: "philips_cv_facts", schema: "insight" }) });
const fact_row = (f) => ({ ...f, event_hash: Buffer.from(f.event_hash, "hex") });

// MemStore: the dry run. Starts empty (as if nothing were extracted); keeps spans and, per day, the facts'
// cells (system|metric|dim -> n) and statuses, so a later rebuild of a day replaces its numbers.
function mem_store() {
  const spans = new Map(); // system -> Map g -> [span]
  const days = new Map();  // system|day -> { cells: Map, day }
  return {
    days,
    async exports() { return new Map(); },
    async put_group(system_id, g, gp) {
      if (!spans.has(system_id)) spans.set(system_id, new Map());
      const old = spans.get(system_id).get(g) || [];
      spans.get(system_id).set(g, gp.spans.map((s) => ({ ...s, g })));
      return old;
    },
    async set_skipped() {},
    async spans(system_id, first_day, last_day) {
      const lo_end = `${next_day(last_day)}T00:00:00`;
      const hi_start = `${first_day}T00:00:00`;
      return [...(spans.get(system_id) || new Map()).values()].flat().filter((s) => s.lo < lo_end && s.hi >= hi_start);
    },
    async existing() { return { facts: [], days: new Map() }; },
    async write_day(d, built) {
      if (!built) return;
      const cells = new Map();
      for (const f of built.facts) { const k = `${f.metric_key}|${f.dim}`; cells.set(k, (cells.get(k) || 0) + 1); }
      days.set(`${built.day.system_id}|${built.day.local_day}`, { cells, day: built.day });
    },
    async record_pending() {},
    async frozen_touch() {},
  };
}

// ---------------------------------------------------------------- one batch
// groups: [{ system_id, g }]; conn: a connection or transaction for the source reads; store: db or mem.
// The attached months are read inside the batch and again after its last source read: a detach that lands
// in between fails the batch (it rolls back; the next run sees the month gone and freezes its days).
// odd-jobs' plain DETACH can't commit after that while the batch holds its read lock on the parent.
async function process_batch(conn, store, groups, { stats, log = () => {} }) {
  const bounds = await read_bounds(conn);
  const ranges = attached_ranges(bounds);
  const touched = new Map(); // system -> Set day
  const rows_by_group = new Map();
  const gps = [];
  for (const grp of groups) {
    const light = (await conn.any(LIGHT_SQL, [grp.system_id, grp.g])).map((r) => ({ id: Number(r.id), lod: r.lod === true, t: r.t }));
    const gp = group_pass(light);
    const old = await store.put_group(grp.system_id, grp.g, gp);
    if (!touched.has(grp.system_id)) touched.set(grp.system_id, new Set());
    const days = touched.get(grp.system_id);
    for (const d of gp.days_touched) days.add(d);
    for (const s of old) for (const d of span_days(s)) days.add(d);
    rows_by_group.set(gkey(grp.system_id, grp.g), gp.rows_by_day);
    gps.push({ grp, gp });
    stats.groups++; stats.rows += gp.rows_read; stats.stretches += gp.stretches; stats.spans += gp.spans.length;
    stats.max_span_days = Math.max(stats.max_span_days, ...gp.spans.map((s) => span_days(s).length), 0);
    if (old.length) stats.reread++;
  }
  for (const [system_id, set] of touched) {
    if (!set.size) continue;
    const days = [...set].sort();
    const spans = await store.spans(system_id, days[0], days[days.length - 1]);
    const cover = (d) => spans.filter((s) => s.lo < `${next_day(d)}T00:00:00` && s.hi >= `${d}T00:00:00`);
    const have = await store.existing(system_id, days);
    const live = [];
    for (const d of days) {
      // frozen once means frozen for good, even if the month comes back (Codex CV-2 P2-1)
      if (have.days.get(d)?.frozen || cover(d).some((s) => !is_attached(ranges, s.g))) {
        await store.frozen_touch(system_id, d);
        stats.frozen_touches++;
        for (const { grp, gp } of gps) if (grp.system_id === system_id && gp.rows_by_day.has(d)) gp.skipped.frozen_day += gp.rows_by_day.get(d);
      } else live.push(d);
    }
    if (!live.length) continue;
    const used = spans.filter((s) => live.some((d) => cover(d).includes(s)));
    const raw = used.length ? await conn.any(DAY_ROWS_SQL, [system_id, used.map((s) => s.g), used.map((s) => s.id_lo), used.map((s) => s.id_hi), live]) : [];
    stats.rows_read_for_days += raw.length;
    const rows = raw.map(prepare);
    const by_day = new Map(live.map((d) => [d, []]));
    for (const r of rows) by_day.get(day_of(r.t)).push(r);
    const changed = [];
    const have_by_day = new Map();
    for (const f of have.facts) { const d = day_of(f.host_local); if (!have_by_day.has(d)) have_by_day.set(d, []); have_by_day.get(d).push(f); }
    for (const d of live) {
      const rs = by_day.get(d);
      const old = have_by_day.get(d) || [];
      if (!rs.length && !old.length && !have.days.has(d)) continue; // nothing seen, nothing stored
      const built = build_day(system_id, d, cover(d), rs);
      const df = diff(old, built.facts);
      await store.write_day(df, built);
      if (df.insert.length || df.update.length || df.delete.length) changed.push(d);
      stats.days_rebuilt++; stats.facts_inserted += df.insert.length; stats.facts_updated += df.update.length;
      stats.facts_deleted += df.delete.length; stats.facts_kept += df.keep;
      for (const k of ["n_exact", "n_resolved", "n_added", "n_split", "n_edge"]) stats.seconds_rebuilt[k] += built.day[k];
    }
    if (changed.length) { await store.record_pending(system_id, changed); stats.days_pending += changed.length; }
  }
  if (JSON.stringify(await read_bounds(conn)) !== JSON.stringify(bounds)) {
    throw new Error("attached partitions changed during the batch; it is rolled back, rerun to freeze the detached days");
  }
  for (const { grp, gp } of gps) {
    await store.set_skipped(grp.system_id, grp.g, gp.skipped);
    for (const [k, v] of Object.entries(gp.skipped)) stats.skipped[k] += v;
  }
  log(`  batch: ${groups.length} groups, ${stats.rows} rows so far, ${stats.days_rebuilt} day rebuilds`);
}

function new_stats(mode) {
  return { mode, groups: 0, reread: 0, rows: 0, stretches: 0, spans: 0, max_span_days: 0, batches: 0, days_rebuilt: 0, rows_read_for_days: 0,
    facts_inserted: 0, facts_updated: 0, facts_deleted: 0, facts_kept: 0, frozen_touches: 0, days_pending: 0, skipped: new_skipped(),
    seconds_rebuilt: { n_exact: 0, n_resolved: 0, n_added: 0, n_split: 0, n_edge: 0 } };
}

// ---------------------------------------------------------------- preflight, catalog, job
async function catalog_diff(c) {
  const have = await c.any(`SELECT metric_key, category, value_kind, unit, model_specific, rule_version FROM insight.metric_catalog
                            WHERE left(metric_key, 4) = 'pcv.' ORDER BY 1`);
  const want = REGISTRY.map((r) => `${r.key}|${r.category}|${r.value_kind}|${r.unit}|${r.model_specific}|${r.version}`).sort();
  const got = have.map((r) => `${r.metric_key}|${r.category}|${r.value_kind}|${r.unit}|${r.model_specific}|${r.rule_version}`).sort();
  return { ok: JSON.stringify(want) === JSON.stringify(got), missing: want.filter((x) => !got.includes(x)), extra: got.filter((x) => !want.includes(x)) };
}

async function preflight(c, { mode }) {
  const who = await c.one(`SELECT current_user AS u, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS su,
                                  has_table_privilege('log.philips_cv_eventlog', 'SELECT') AS can_read,
                                  has_table_privilege('public.logfile_event_history_metadata', 'SELECT') AS can_meta,
                                  to_regclass('insight.philips_cv_facts') IS NOT NULL AS has_010`);
  if (!who.can_read) throw new Error(`${who.u} has no SELECT on log.philips_cv_eventlog (plan §8.2 grants): grant it first`);
  const out = { user: who.u, has_010: who.has_010, can_meta: who.can_meta };
  if (mode === "apply") {
    if (who.u !== process.env.INSIGHT_PG_USER || who.su) throw new Error(`refusing: connected as ${who.u}, expected the limited ${process.env.INSIGHT_PG_USER}`);
    const v = await c.one("SELECT coalesce(max(version), 0) AS v FROM insight.schema_migrations");
    if (v.v < MIN_SCHEMA_VERSION) throw new Error(`insight schema version ${v.v} < ${MIN_SCHEMA_VERSION}: apply migration 010 first`);
    if (!who.can_meta) throw new Error(`${who.u} has no SELECT on public.logfile_event_history_metadata (plan §8.2 grants): grant it first`);
    out.schema_version = v.v;
  }
  if (who.has_010) {
    const cat = await catalog_diff(c);
    if (!cat.ok && mode === "apply") throw new Error(`refusing: pcv.* metric_catalog differs from the registry (Q26): ${JSON.stringify(cat)}`);
    out.catalog = cat;
  }
  return out;
}

async function read_job(c) { return c.oneOrNone("SELECT watermark_id::text AS watermark_id, last_run_stats FROM insight.job_state WHERE job_name = $1", [JOB]); }

async function write_job(c, { watermark_id, run_id, started_at, status, stats }) {
  await c.none(`INSERT INTO insight.job_state (job_name, watermark_id, last_run_id, last_run_started_at, last_run_finished_at, last_run_status, last_run_stats, updated_at)
                VALUES ($1, $2, $3, $4, now(), $5, $6::jsonb, now())
                ON CONFLICT (job_name) DO UPDATE SET watermark_id = EXCLUDED.watermark_id, last_run_id = EXCLUDED.last_run_id,
                  last_run_started_at = EXCLUDED.last_run_started_at, last_run_finished_at = now(), last_run_status = EXCLUDED.last_run_status,
                  last_run_stats = EXCLUDED.last_run_stats, updated_at = now()`,
  [JOB, watermark_id, run_id, started_at, status, JSON.stringify(stats)]);
}

async function totals_of(c, listed) {
  const r = listed.length ? await c.any(TOTALS_SQL, [listed.map((x) => x.system_id), listed.map((x) => x.g)]) : [];
  return new Map(r.map((x) => [gkey(x.system_id, x.g), { n: x.n, max_id: Number(x.max_id) }]));
}

async function with_locks(db, fn) {
  return db.task(async (conn) => {
    const a = await conn.one("SELECT pg_try_advisory_lock(hashtext($1)) AS got", [LOCK_KEY]);
    if (!a.got) return { skipped: "another Philips CV extract holds the lock" };
    try {
      const b = await conn.one("SELECT pg_try_advisory_lock(hashtext($1)) AS got", [BACKFILL_LOCK]);
      if (!b.got) return { skipped: "the backfill tool holds philips_cv_backfill (Q34): try again after it" };
      try { return await fn(conn); } finally { await conn.one("SELECT pg_advisory_unlock(hashtext($1)) AS ok", [BACKFILL_LOCK]); }
    } finally {
      await conn.one("SELECT pg_advisory_unlock(hashtext($1)) AS ok", [LOCK_KEY]);
    }
  });
}

// ---------------------------------------------------------------- software version (Q19, A6)
// -> { rows, facts: [..], skipped: { outside_partitions, duplicate, existing } }
function meta_facts(rows, existing = new Set()) {
  const seen = new Set();
  const out = { rows: rows.length, facts: [], skipped: { outside_partitions: 0, duplicate: 0, existing: 0 } };
  for (const r of rows.slice().sort((a, b) => Number(a.id) - Number(b.id))) {
    const k = `${r.system_id}|${r.h}`;
    if (seen.has(k)) { out.skipped.duplicate++; continue; }
    seen.add(k);
    if (r.t < HISTORY_START || r.t >= PART_END) { out.skipped.outside_partitions++; continue; }
    if (existing.has(k)) { out.skipped.existing++; continue; }
    const dim = `sw_version=${/^[0-9]+(\.[0-9]+){0,3}$/.test(r.value) ? r.value : "other"}`;
    check_fact({ metric: "pcv.inventory", dim, value: null }, { meta: true });
    out.facts.push({ system_id: r.system_id, host_local: r.t, event_hash: r.h, occurrence: 1, metric_key: "pcv.inventory", dim, code_key: META_CODE_KEY,
      error_type: "Information", value_num: null, status: "exact", rule_version: RULE_VERSION, source_id: Number(r.id), source_capture_datetime: r.g });
  }
  return out;
}

async function run_meta(c, systems, { write }) {
  if (!systems.length) return { rows: 0, facts: [], skipped: {} };
  const rows = await c.any(META_SQL, [systems]);
  let existing = new Set();
  if (write) {
    const have = await c.any(`SELECT system_id, encode(event_hash, 'hex') AS h FROM insight.philips_cv_facts WHERE metric_key = 'pcv.inventory' AND code_key = $1`, [META_CODE_KEY]);
    existing = new Set(have.map((x) => `${x.system_id}|${x.h}`));
  }
  const m = meta_facts(rows, existing);
  if (write) {
    for (let i = 0; i < m.facts.length; i += CHUNK) await c.none(pgp.helpers.insert(m.facts.slice(i, i + CHUNK).map(fact_row), FACT_CS));
    const days = new Map();
    for (const f of m.facts) { if (!days.has(f.system_id)) days.set(f.system_id, new Set()); days.get(f.system_id).add(day_of(f.host_local)); }
    for (const [s, ds] of days) await record_pending(c, s, [...ds].sort());
  }
  return m;
}

// ---------------------------------------------------------------- apply
// Lock-free core (the caller holds both locks: run_apply / run_reconcile, or CV-5's stage, plan §10.3).
// From the watermark: plan, then one transaction per batch; then the software-version facts.
// groups_override (reconcile): re-read exactly these groups; the watermark doesn't move. max_batches bounds
// both paths (the stage: 1). stats.error is the masked message only (safe_error.js): never a PG error's detail / query,
// never a host / IP (plan §10.7, Codex CV-5 P2-1).
async function extract_step(conn, { run_id, started_at = new Date(), system = null, max_batches = null, log = () => {}, groups_override = null }) {
  const job = await read_job(conn);
  const W = job ? Number(job.watermark_id) : 0;
  const stats = new_stats("apply");
  let plan;
  if (groups_override) {
    plan = plan_batches(groups_override.map((x) => ({ ...x, max_id: 0 })), await totals_of(conn, groups_override), new Map(), W, { max_batches });
    for (const b of plan.batches) b.watermark = W;
  } else {
    const listed = await conn.any(LIST_SQL, [W, system]);
    const keys = listed.map((x) => ({ system_id: x.system_id, g: x.g }));
    const totals = await totals_of(conn, listed);
    const exp = await db_store(conn).exports(keys);
    plan = plan_batches(listed, totals, exp, W, { max_batches });
    if (system) for (const b of plan.batches) b.watermark = W; // a one-system run never moves the shared watermark
    log(`plan: watermark ${W}; ${listed.length} groups listed, ${plan.candidates} new or changed, ${plan.unchanged} unchanged; ${plan.batches.length} batches`);
  }
  let watermark = W;
  const systems_done = new Set();
  try {
    for (const b of plan.batches) {
      const next = JSON.parse(JSON.stringify(stats));
      await conn.tx(async (t) => {
        await process_batch(t, db_store(t), b.groups, { stats: next, log });
        next.batches++;
        await write_job(t, { watermark_id: b.watermark, run_id, started_at, status: "ok", stats: next });
      });
      Object.assign(stats, next);
      watermark = b.watermark;
      for (const g of b.groups) systems_done.add(g.system_id);
    }
    watermark = final_watermark(plan, W, watermark, { system, override: !!groups_override });
    const systems = (await conn.any("SELECT DISTINCT system_id FROM insight.philips_cv_exports ORDER BY 1")).map((r) => r.system_id);
    const meta = await conn.tx((t) => run_meta(t, system ? systems.filter((s) => s === system) : systems, { write: true }));
    stats.meta = { rows: meta.rows, inserted: meta.facts.length, skipped: meta.skipped };
    await conn.tx((t) => write_job(t, { watermark_id: watermark, run_id, started_at, status: "ok", stats }));
  } catch (e) {
    stats.error = safe_message(e);
    await conn.tx((t) => write_job(t, { watermark_id: watermark, run_id, started_at, status: "error", stats })).catch(() => {});
    throw e;
  }
  return { watermark_before: W, watermark, stats, behind_groups: plan.left_groups, behind_rows: plan.left_rows, systems: [...systems_done].sort() };
}

// The manual --apply: both locks, the apply preflight, then the core.
async function run_apply(db, { run_id, system = null, max_batches = null, log = () => {}, groups_override = null }) {
  const started_at = new Date();
  return with_locks(db, async (conn) => {
    const pre = await preflight(conn, { mode: "apply" });
    const r = await extract_step(conn, { run_id, started_at, system, max_batches, log, groups_override });
    return { preflight: pre, watermark_before: r.watermark_before, watermark: r.watermark, stats: r.stats };
  });
}

// ---------------------------------------------------------------- daily reconciliation (Q34, plan §10.5, Q51)
// Its own job_state row: last_run_stats = { done_on: 'YYYY-MM-DD' (the last UTC date with nothing left to repair),
// groups, differ, repaired, left }. Written by the stage and by `cli.js reconcile --apply`, under both locks.
const RECONCILE_JOB = "philips_cv_reconcile";
const utc_day = (d) => new Date(d).toISOString().slice(0, 10);

async function read_reconcile(c) {
  return c.oneOrNone("SELECT last_run_status, last_run_stats FROM insight.job_state WHERE job_name = $1", [RECONCILE_JOB]);
}
// Due unless the LAST run (stage or manual) succeeded on this UTC date and left nothing to repair: a later failed
// or partial run makes it due again, whatever date an earlier run completed (Codex CV-5 P2-2).
const reconcile_is_due = (row, today) => !(row && row.last_run_status === "ok" && row.last_run_stats
  && row.last_run_stats.done_on === today && !row.last_run_stats.left);
async function reconcile_due(c, today) { return reconcile_is_due(await read_reconcile(c), today); }

async function write_reconcile(c, { run_id, started_at, status, stats }) {
  await c.none(`INSERT INTO insight.job_state (job_name, watermark_id, last_run_id, last_run_started_at, last_run_finished_at, last_run_status, last_run_stats, updated_at)
                VALUES ($1, 0, $2, $3, now(), $4, $5::jsonb, now())
                ON CONFLICT (job_name) DO UPDATE SET last_run_id = EXCLUDED.last_run_id, last_run_started_at = EXCLUDED.last_run_started_at,
                  last_run_finished_at = now(), last_run_status = EXCLUDED.last_run_status, last_run_stats = EXCLUDED.last_run_stats, updated_at = now()`,
  [RECONCILE_JOB, run_id, started_at, status, JSON.stringify(stats)]);
}

// Lock-free core: compare every group on the attached months with its exports row; re-read at most max_batches
// batches of the differing ones; done for the UTC date of `now` only when none is left.
async function reconcile_step(conn, { run_id, started_at = new Date(), now = new Date(), max_batches = null, log = () => {},
  plan_fn = reconcile_plan, apply_fn = extract_step } = {}) {
  const today = utc_day(now);
  const prev = await read_reconcile(conn);
  const prev_done = prev && prev.last_run_stats ? prev.last_run_stats.done_on || null : null;
  const stats = { done_on: prev_done, groups: 0, differ: 0, repaired: 0, left: 0 };
  try {
    const plan = await plan_fn(conn);
    stats.groups = plan.groups;
    stats.differ = plan.differ.length;
    let left = plan.differ.length;
    if (plan.differ.length) {
      const r = await apply_fn(conn, { run_id, started_at, max_batches, log, groups_override: plan.differ });
      left = r.behind_groups;
      stats.repaired = plan.differ.length - left;
      stats.systems = r.systems;
    }
    stats.left = left;
    if (!left) stats.done_on = today;
    await conn.tx((t) => write_reconcile(t, { run_id, started_at, status: "ok", stats }));
    return { ...stats, today };
  } catch (e) {
    await conn.tx((t) => write_reconcile(t, { run_id, started_at, status: "error", stats: { ...stats, error: safe_message(e) } })).catch(() => {});
    throw e;
  }
}

// The manual `reconcile --apply`: both locks, the apply preflight, every differing group (no batch limit).
async function run_reconcile(db, { run_id, log = () => {} }) {
  const started_at = new Date();
  return with_locks(db, async (conn) => {
    const pre = await preflight(conn, { mode: "apply" });
    const r = await reconcile_step(conn, { run_id, started_at, now: started_at, max_batches: null, log });
    return { preflight: pre, ...r };
  });
}

// Reconciliation (Q34): groups of the attached months whose source (rows, max id) differs from their exports
// row, or that have none below the watermark. Read-only; `apply` re-reads them through run_apply.
async function reconcile_plan(c, { system = null } = {}) {
  const src = await c.any(ALL_GROUPS_SQL, [system]);
  const job = await read_job(c);
  const W = job ? Number(job.watermark_id) : 0;
  const exp = await c.any(`SELECT system_id, ${G("capture_datetime")} AS g, rows_read, max_id::text AS max_id FROM insight.philips_cv_exports WHERE ($1::text IS NULL OR system_id = $1)`, [system]);
  const em = new Map(exp.map((x) => [gkey(x.system_id, x.g), x]));
  const out = [];
  for (const s of src) {
    const e = em.get(gkey(s.system_id, s.g));
    if (e && Number(e.rows_read) === s.n && Number(e.max_id) === Number(s.max_id)) continue;
    if (!e && Number(s.min_id) > W) continue; // not reached yet: the regular path takes it
    out.push({ system_id: s.system_id, g: s.g, min_id: s.min_id, source_rows: s.n, stored_rows: e ? Number(e.rows_read) : null });
  }
  return { watermark: W, groups: src.length, differ: out };
}

// ---------------------------------------------------------------- dry run
// READ-ONLY: extract the groups captured in [from, to) as if nothing were extracted, in memory.
// -> per (system, metric, dim) cells, statuses, costs.
async function run_dry(c, { from, to, system = null, log = () => {} }) {
  const listed = await c.any(LIST_RANGE_SQL, [from, to, system]);
  const totals = await totals_of(c, listed);
  const plan = plan_batches(listed, totals, new Map(), 0);
  const store = mem_store();
  const stats = new_stats("dry-run");
  for (const b of plan.batches) { await process_batch(c, store, b.groups, { stats, log }); stats.batches++; }
  const cells = new Map();
  let worst = null;
  for (const { cells: cs, day } of store.days.values()) {
    for (const [k, n] of cs) { const key = `${day.system_id}|${k}`; cells.set(key, (cells.get(key) || 0) + n); }
    const secs = day.n_exact + day.n_resolved + day.n_added + day.n_split + day.n_edge;
    const share = secs ? 1 - day.n_exact / secs : 0;
    if (!worst || share > worst.share) worst = { system_id: day.system_id, local_day: day.local_day, share, seconds: secs };
  }
  const systems = [...new Set(listed.map((x) => x.system_id))].sort();
  const meta = await run_meta(c, systems, { write: false });
  for (const f of meta.facts) { const key = `${f.system_id}|${f.metric_key}|${f.dim}`; cells.set(key, (cells.get(key) || 0) + 1); }
  stats.meta = { rows: meta.rows, facts: meta.facts.length, skipped: meta.skipped };
  const day_rows = [...store.days.values()].map((x) => x.day);
  // accuracy from the final day results (stats.seconds_rebuilt counts every rebuild: work, not accuracy; Codex CV-2 P2-3)
  const seconds = Object.fromEntries(["n_exact", "n_resolved", "n_added", "n_split", "n_edge"].map((k) => [k, day_rows.reduce((a, d) => a + d[k], 0)]));
  return { plan: { groups: listed.length, batches: plan.batches.length }, stats, cells, seconds, worst_day: worst, days: store.days.size, day_rows };
}

module.exports = {
  run_apply, extract_step, final_watermark, run_dry, reconcile_plan, process_batch, plan_batches, attached_ranges, is_attached, preflight, catalog_diff, read_job, write_job,
  db_store, mem_store, meta_facts, run_meta, new_stats, with_locks, gkey,
  reconcile_step, run_reconcile, reconcile_due, reconcile_is_due, read_reconcile, write_reconcile, utc_day,
  JOB, LOCK_KEY, BACKFILL_LOCK, RECONCILE_JOB, BATCH_ROWS, MIN_SCHEMA_VERSION, LIST_SQL, LIST_RANGE_SQL, TOTALS_SQL, LIGHT_SQL, DAY_ROWS_SQL, ATTACHED_SQL, META_SQL, ALL_GROUPS_SQL, FACT_CS,
};
