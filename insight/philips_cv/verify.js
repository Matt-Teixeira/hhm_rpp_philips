"use strict";
// Independent check of the Philips CV extract (PLAN-PHILIPS-CV-INSIGHTS.md §8.5 "Independent SQL"),
// grown from ~/philips_cv_evidence/sql/65. Everything is recomputed in SQL from the source rows of a scope
// of export groups: its own normalisation and identity (md5), stretches by lag(), views, statuses, counts,
// memo reports (a recursive CTE), and its own classifier whose code lists come from the codes plan
// (verify_lists.js, generated from PLAN-PHILIPS-CV-INSIGHTS-CODES.md) and are typed below, never from
// rules.js. The procedure allow-list (Q23) is the one shared artifact.
// Output: facts per (system, metric, dim) and seconds per (system, day, status); counts only. memo is read
// only for the 3 memo codes on the Information path and never leaves the server.
//
// Known difference by construction: report grouping orders outputs of equal size by their jsonb text here
// and by their JSON key in identity.js; they can group differently only when one identity's second holds
// 3+ distinct, partly overlapping memo outputs (counted as multi_output_seconds).
const PROCEDURE_ALLOW = require("./procedure_allow");
const L = require("./verify_lists");

// Typed from the codes plan §1 and Q18 (not from rules.js).
const AXES = ["FrtLong", "FrtProp", "FrtCarc", "FrtLat", "FrtZRot", "FrtIDS"];
const COUNTERS = ["SwitchOnCounter", "UpTime", "StandByTime", "ArcingCounter", "AdaptationCounter", "PreparationCounter",
  "ExposureCounterLargeFocus", "ExposureCounterSmallFocus", "ExposureTimeLargeFocus", "ExposureTimeSmallFocus",
  "FluoroscopyTimeLargeFocus", "FluoroscopyTimeSmallFocus", "PreparationTimeLargeFocus", "PreparationTimeSmallFocus",
  "LoadUnitCounterActualTube", "LoadUnitCounterTotal", "TotalFilamentWearLargeFocus", "TotalFilamentWearSmallFocus", "Energy"];

const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;
const arr_t = (a) => `ARRAY[${a.map(lit).join(", ")}]::text[]`;
const arr_i = (a) => `ARRAY[${a.join(", ")}]::bigint[]`;
const NORM = (c) => `btrim(regexp_replace(regexp_replace(regexp_replace(coalesce(${c}, ''), '[\\t\\r\\n\\f\\v]', ' ', 'g'), '[^ -~]', '?', 'g'), ' +', ' ', 'g'))`;
const NCAT = (c) => `regexp_replace(regexp_replace(regexp_replace(coalesce(${c}, ''), '^\\s+|\\s+$', '', 'g'), '\\s*&\\s*', ' and ', 'g'), '\\s+', ' ', 'g')`;
const FIELD = (name) => `substring(r.memo from '\\y${name}\\s*[=:]\\s*([^\\s;,\\[\\]]+)')`;
const H10 = (v) => `left(encode(sha256(convert_to(${v}, 'UTF8')), 'hex'), 10)`;

// $1 system ids, $2 capture times (the scope's groups); $3 / $4 excluded (system, device day) pairs.
const VERIFY_SQL = `
WITH scope AS (SELECT * FROM unnest($1::text[], $2::timestamptz[]) AS s(system_id, g)),
ex AS (SELECT * FROM unnest($3::text[], $4::date[]) AS x(system_id, d)),
b AS MATERIALIZED (
  SELECT e.id, e.system_id, e.capture_datetime AS g, date_trunc('second', e.host_date + e.host_time) AS t,
         e.error_type, e.technical_event_id AS code, e.num_1, e.channel_id, e.module, e.source, e.line,
         ${NCAT("e.category")} AS cat, ${NORM("e.description")} AS nd, ${NORM("e.message")} AS nm,
         CASE WHEN e.technical_event_id IN (10000012, 10000013, 10000015) AND coalesce(e.error_type, 'Information') = 'Information' THEN e.memo END AS memo
  FROM scope s JOIN log.philips_cv_eventlog e ON e.system_id = s.system_id AND e.capture_datetime = s.g
  WHERE e.lod IS NOT TRUE AND e.host_date IS NOT NULL AND e.host_time IS NOT NULL),
k AS MATERIALIZED (
  SELECT id, system_id, g, t, sum(rise) OVER (PARTITION BY system_id, g ORDER BY id) AS st
  FROM (SELECT id, system_id, g, t, CASE WHEN t > lag(t) OVER (PARTITION BY system_id, g ORDER BY id) THEN 1 ELSE 0 END AS rise FROM b) z),
sp AS MATERIALIZED (
  SELECT system_id, g, st, greatest(min(t), timestamp '2026-05-01') AS lo, max(t) AS hi FROM k GROUP BY 1, 2, 3
  HAVING max(t) >= timestamp '2026-05-01'),
r AS MATERIALIZED (
  SELECT b.*, k.st, coalesce(b.error_type, 'Information') AS et, CASE WHEN b.code IS NULL THEN b.nm ELSE b.nd END AS x,
         (b.code IS NOT NULL AND b.code <> ALL(${arr_i(L.IGNORE_CODES)}) AND coalesce(b.error_type, 'Information') NOT IN ('Error', 'Warning')) AS info,
         md5(concat_ws(chr(31), coalesce(b.error_type, chr(30)), coalesce(b.num_1::text, chr(30)), coalesce(b.code::text, chr(30)), b.cat, b.nd,
             coalesce(b.channel_id, chr(30)), coalesce(b.module, chr(30)), coalesce(b.source, chr(30)), coalesce(b.line::text, chr(30)),
             CASE WHEN b.code IS NULL THEN b.nm ELSE '' END)) AS h
  FROM b JOIN k USING (id, system_id, g, t)
  WHERE b.t >= timestamp '2026-05-01' AND b.t < timestamp '2029-01-01'
    AND NOT EXISTS (SELECT 1 FROM ex WHERE ex.system_id = b.system_id AND ex.d = b.t::date)),
-- the classifier (codes plan §1, §3-§6): own facts of a row (not the memo output)
cls AS (
  SELECT r.id, r.g, r.system_id, r.t, r.h, f.metric, f.dim FROM r CROSS JOIN LATERAL (VALUES
    (CASE WHEN r.code IS NULL AND r.cat <> ALL(${arr_t(L.IGNORE_SOURCES)}) AND r.et IN ('Error', 'Warning')
          THEN CASE r.et WHEN 'Error' THEN 'pcv.error' ELSE 'pcv.warning' END END,
     'os:' || CASE WHEN r.cat = ANY(${arr_t(L.OS_SOURCES)}) THEN r.cat ELSE 'other' END),
    (CASE WHEN r.code IS NULL AND r.cat <> ALL(${arr_t(L.IGNORE_SOURCES)}) AND r.et NOT IN ('Error', 'Warning')
               AND r.cat = 'Windows Error Reporting' AND r.x ~ 'Event Name: (APPCRASH|BEX|AppHangB1|MoAppCrash)' THEN 'pcv.event' END, 'os_app_crash'),
    (CASE WHEN r.code IS NOT NULL AND r.code <> ALL(${arr_i(L.IGNORE_CODES)}) AND r.et IN ('Error', 'Warning')
          THEN CASE r.et WHEN 'Error' THEN 'pcv.error' ELSE 'pcv.warning' END END, r.code::text),
    ((${lit(JSON.stringify(L.NAMED))}::jsonb -> r.code::text) ->> 0, (${lit(JSON.stringify(L.NAMED))}::jsonb -> r.code::text) ->> 1),
    (CASE WHEN r.code = 680000010 THEN 'pcv.connectivity' END,
     CASE r.et WHEN 'Error' THEN 'dicom_assoc_error' WHEN 'Warning' THEN 'dicom_assoc_warning' ELSE 'dicom_assoc_info' END),
    (CASE WHEN r.code = 63001127 THEN 'pcv.collision' END,
     CASE WHEN substring(r.x from '\\[axis=(\\w+)\\]') IS NULL THEN 'unknown'
          WHEN substring(r.x from '\\[axis=(\\w+)\\]') = ANY(${arr_t(AXES)}) THEN substring(r.x from '\\[axis=(\\w+)\\]') ELSE 'other' END),
    (CASE WHEN r.code = 70000003 AND r.et = 'Error' THEN 'pcv.ippc' END,
     CASE WHEN r.x ~* 'disk' THEN 'post_disk' WHEN r.x ~* 'fan' THEN 'post_fan' ELSE 'post_other' END),
    (CASE WHEN r.info AND r.code = 510020541 THEN CASE WHEN r.x ~ '^X-Ray started at' THEN 'pcv.run' WHEN r.x ~ '^X-Ray duration Exposure' THEN 'pcv.exposure_run' END END, ''),
    (CASE WHEN r.info AND r.code = 510999921 AND r.x ~ '^Command: StartFluoroscopy$' THEN 'pcv.fluoro_start' END, ''),
    (CASE WHEN r.info AND r.code = 510020540 THEN 'pcv.procedure' END,
     CASE WHEN substring(r.x from 'Application name = (.+?) Application ID') IS NULL THEN 'unknown'
          WHEN regexp_replace(btrim(substring(r.x from 'Application name = (.+?) Application ID')), '[0-9]+', '#', 'g') = ANY(${arr_t([...PROCEDURE_ALLOW])})
          THEN regexp_replace(btrim(substring(r.x from 'Application name = (.+?) Application ID')), '[0-9]+', '#', 'g') ELSE 'other' END),
    (CASE WHEN r.info AND r.code = 50001060 AND r.x ~ ': (-?[0-9]+)$' AND r.x ~ '^(Detector|Ambient) temperature' THEN 'pcv.temperature' END,
     CASE WHEN r.x ~ '^Detector temperature' THEN 'detector' ELSE 'ambient' END),
    (CASE WHEN r.info AND r.code IN (580009920, 60009920) AND r.x ~ 'Geometry movements partly available' THEN 'pcv.user_msg' END, 'geometry_partly_available'),
    (CASE WHEN r.info AND r.code = 510999920 AND (r.x ~* 'not possible' OR r.x ~* '(defect|failure|failed|error)') THEN 'pcv.user_msg' END,
     CASE WHEN r.x ~* 'not possible' THEN 'xray_not_possible' ELSE 'fault' END),
    (CASE WHEN r.info AND r.code <> ALL(${arr_i(L.EXPLICIT)})
               AND NOT (r.x ~ '^PERF[-_ ]EVENT' OR r.x ~* '^POST .*\\y(Passed|Done/Passed|succeeded)\\.?$' OR r.x ~ '^(Command: |Execute command: |Confirmation command )')
          THEN 'pcv.event' END, r.code::text)
  ) AS f(metric, dim)
  WHERE f.metric IS NOT NULL AND (r.code IS NULL OR r.code <> ALL(${arr_i(L.IGNORE_CODES)}))),
-- §4 "event" codes: an Information row with no other fact counts as pcv.event
own AS (
  SELECT system_id, t, h, metric, dim FROM cls
  UNION
  SELECT r.system_id, r.t, r.h, 'pcv.event', r.code::text FROM r
  WHERE r.info AND r.code = ANY(${arr_i(L.EVENT_CAT)}) AND NOT EXISTS (SELECT 1 FROM cls c WHERE c.id = r.id AND c.g = r.g)),
-- memo output per row of the 3 memo codes: slot -> value (inventory: the whole dim; counters: the number)
mrow AS (SELECT * FROM r WHERE r.info AND r.code IN (10000012, 10000013, 10000015)),
mf AS (
  SELECT r.id, r.g, 'pcv.inventory|tube_type' AS slot,
         to_jsonb('tube_type=' || CASE WHEN ${FIELD("TubeType")} ~ '^[A-Za-z0-9._-]{1,40}$' THEN ${FIELD("TubeType")} ELSE 'other' END) AS val
  FROM mrow r WHERE r.code = 10000012 AND ${FIELD("TubeType")} IS NOT NULL
  UNION ALL
  SELECT r.id, r.g, 'pcv.inventory|tube_serial', to_jsonb('tube_serial=' || ${H10(FIELD("TubeSerialNumber"))})
  FROM mrow r WHERE r.code = 10000013 AND ${FIELD("TubeSerialNumber")} IS NOT NULL
  UNION ALL
  SELECT r.id, r.g, 'pcv.inventory|generator_serial', to_jsonb('generator_serial=' || ${H10(FIELD("GeneratorSerialNumber"))})
  FROM mrow r WHERE r.code = 10000013 AND ${FIELD("GeneratorSerialNumber")} IS NOT NULL
  UNION ALL
  SELECT r.id, r.g, 'pcv.tube_counter|' || ${H10(FIELD("UnitSerialNumber"))} || '/' || c.name, to_jsonb(c.v::numeric)
  FROM mrow r
  CROSS JOIN LATERAL (SELECT n.name, substring(r.memo from '\\y' || n.name || '\\s*[=:]\\s*([^\\s;,\\[\\]]+)') AS v FROM unnest(${arr_t(COUNTERS)}) AS n(name)) c
  WHERE r.code = 10000015 AND ${FIELD("UnitSerialNumber")} IS NOT NULL AND c.v ~ '^-?[0-9]+(\\.[0-9]+)?$'
    AND EXISTS (SELECT 1 FROM unnest(${arr_t(COUNTERS)}) AS n2(name)
                WHERE substring(r.memo from '\\y' || n2.name || '\\s*[=:]\\s*([^\\s;,\\[\\]]+)') ~ '^-?[0-9]+(\\.[0-9]+)?$'
                  AND substring(r.memo from '\\y' || n2.name || '\\s*[=:]\\s*([^\\s;,\\[\\]]+)')::numeric <> 0)),
mo AS (
  SELECT m.id, m.g, m.system_id, m.t, m.h, coalesce((SELECT jsonb_object_agg(slot, val) FROM mf WHERE mf.id = m.id AND mf.g = m.g), '{}'::jsonb) AS out
  FROM mrow m),
od AS (
  SELECT system_id, t, h, out, row_number() OVER (PARTITION BY system_id, t, h ORDER BY (SELECT count(*) FROM jsonb_object_keys(out)) DESC, out::text) AS rn
  FROM (SELECT DISTINCT system_id, t, h, out FROM mo) d),
rep AS (
  WITH RECURSIVE w(system_id, t, h, rn, reps, out, idx) AS (
    SELECT system_id, t, h, rn, jsonb_build_array(out), out, 0 FROM od WHERE rn = 1
    UNION ALL
    SELECT o.system_id, o.t, o.h, o.rn,
           CASE WHEN x.i IS NULL THEN p.reps || jsonb_build_array(o.out) ELSE jsonb_set(p.reps, ARRAY[x.i::text], (p.reps -> x.i) || o.out) END,
           o.out, coalesce(x.i, jsonb_array_length(p.reps))
    FROM w p JOIN od o ON o.system_id = p.system_id AND o.t = p.t AND o.h = p.h AND o.rn = p.rn + 1
    LEFT JOIN LATERAL (
      SELECT (e.ord - 1)::int AS i FROM jsonb_array_elements(p.reps) WITH ORDINALITY AS e(rp, ord)
      WHERE o.out = '{}'::jsonb
         OR (NOT EXISTS (SELECT 1 FROM jsonb_each(o.out) kv WHERE e.rp ? kv.key AND e.rp -> kv.key <> kv.value)
             AND EXISTS (SELECT 1 FROM jsonb_each(o.out) kv WHERE e.rp ? kv.key))
      ORDER BY e.ord LIMIT 1) x ON true)
  SELECT * FROM w),
rep_final AS (SELECT DISTINCT ON (system_id, t, h) system_id, t, h, reps FROM rep ORDER BY system_id, t, h, rn DESC),
rep_facts AS (
  SELECT f.system_id, f.t, f.h, (e.ord - 1)::int AS idx, split_part(kv.key, '|', 1) AS metric,
         CASE WHEN split_part(kv.key, '|', 1) = 'pcv.inventory' THEN kv.value #>> '{}' ELSE split_part(kv.key, '|', 2) END AS dim
  FROM rep_final f CROSS JOIN LATERAL jsonb_array_elements(f.reps) WITH ORDINALITY AS e(rp, ord) CROSS JOIN LATERAL jsonb_each(e.rp) AS kv),
-- elements: identity + report
el AS (
  SELECT r.system_id, r.g, r.st, r.t, r.h, coalesce(w.idx, 0) AS idx
  FROM r LEFT JOIN mo ON mo.id = r.id AND mo.g = r.g
  LEFT JOIN (SELECT DISTINCT system_id, t, h, out, idx FROM rep) w ON w.system_id = r.system_id AND w.t = r.t AND w.h = r.h AND w.out = mo.out),
m AS (SELECT system_id, t, g, st, h || '#' || idx AS e, h, idx, count(*) AS n FROM el GROUP BY 1, 2, 3, 4, 5, 6, 7),
sec AS (SELECT DISTINCT system_id, t FROM m),
v AS (SELECT s.system_id, s.t, sp.g, sp.st, (sp.lo < s.t AND s.t < sp.hi) AS whole
      FROM sec s JOIN sp ON sp.system_id = s.system_id AND s.t BETWEEN sp.lo AND sp.hi),
nv AS (SELECT system_id, t, count(*) AS n_views, bool_or(whole) AS any_whole FROM v GROUP BY 1, 2),
c1 AS (SELECT m.system_id, m.t, m.e, m.h, m.idx, m.n AS cnt FROM m JOIN nv USING (system_id, t) WHERE nv.n_views = 1),
occ AS (SELECT m.system_id, m.t, m.g, m.st, m.e || ':' || gs AS x FROM m JOIN nv USING (system_id, t) CROSS JOIN generate_series(1, m.n::int) gs WHERE nv.n_views > 1),
arr AS (SELECT system_id, t, g, st, array_agg(x ORDER BY x) AS a FROM occ GROUP BY 1, 2, 3, 4),
mv AS (SELECT v.system_id, v.t, v.g, v.st, v.whole, coalesce(arr.a, '{}'::text[]) AS a
       FROM v JOIN nv USING (system_id, t) LEFT JOIN arr USING (system_id, t, g, st) WHERE nv.n_views > 1),
dw AS (SELECT DISTINCT system_id, t, a FROM mv WHERE whole),
mx AS (SELECT d.system_id, d.t, d.a FROM dw d
       WHERE NOT EXISTS (SELECT 1 FROM dw o WHERE o.system_id = d.system_id AND o.t = d.t AND o.a @> d.a AND NOT d.a @> o.a)),
-- statuses (as sql/65)
px AS (SELECT x.system_id, x.t, x.g, x.st, x.whole, x.a,
              bool_or(y.whole AND y.a @> x.a) AS sub_of_whole, bool_or(y.g = x.g) AS same_group_other
       FROM mv x JOIN mv y ON y.system_id = x.system_id AND y.t = x.t AND (y.g, y.st) <> (x.g, x.st) GROUP BY 1, 2, 3, 4, 5, 6),
ms AS (SELECT system_id, t, bool_or(NOT whole AND same_group_other) AS split_same,
              bool_or(NOT whole AND NOT coalesce(sub_of_whole, false)) AS edge_extra FROM px GROUP BY 1, 2),
nmx AS (SELECT system_id, t, count(*) AS n_max FROM mx GROUP BY 1, 2),
ndw AS (SELECT system_id, t, count(*) AS n_dist FROM dw GROUP BY 1, 2),
st AS (SELECT nv.system_id, nv.t,
              CASE WHEN NOT nv.any_whole THEN 'edge' WHEN nv.n_views = 1 THEN 'exact'
                   WHEN ms.split_same OR ms.edge_extra THEN 'split' WHEN coalesce(nmx.n_max, 0) > 1 THEN 'added'
                   WHEN coalesce(ndw.n_dist, 0) > 1 THEN 'resolved' ELSE 'exact' END AS status
       FROM nv LEFT JOIN ms USING (system_id, t) LEFT JOIN nmx USING (system_id, t) LEFT JOIN ndw USING (system_id, t)),
sm AS (SELECT mx.system_id, mx.t, regexp_replace(x, ':[0-9]+$', '') AS e, count(*) AS s FROM mx CROSS JOIN unnest(mx.a) AS x GROUP BY 1, 2, 3),
em AS (SELECT m.system_id, m.t, m.e, max(m.n) AS n FROM m JOIN mv ON mv.system_id = m.system_id AND mv.t = m.t AND mv.g = m.g AND mv.st = m.st AND NOT mv.whole GROUP BY 1, 2, 3),
am AS (SELECT system_id, t, e, max(n) AS n FROM m GROUP BY 1, 2, 3),
-- a split second counts the largest content of any view (Q36); else max(sum of maximal wholes, largest edge)
c2 AS (SELECT u.system_id, u.t, u.e, split_part(u.e, '#', 1) AS h, split_part(u.e, '#', 2)::int AS idx,
              CASE WHEN st.status = 'split' THEN am.n ELSE greatest(coalesce(sm.s, 0), coalesce(em.n, 0)) END AS cnt
       FROM (SELECT DISTINCT m.system_id, m.t, m.e FROM m JOIN nv USING (system_id, t) WHERE nv.n_views > 1) u
       JOIN st USING (system_id, t) JOIN am USING (system_id, t, e)
       LEFT JOIN sm USING (system_id, t, e) LEFT JOIN em USING (system_id, t, e)),
cnt AS (SELECT system_id, t, h, idx, cnt FROM c1 UNION ALL SELECT system_id, t, h, idx, cnt FROM c2),
facts AS (
  SELECT c.system_id, o.metric, o.dim, sum(c.cnt) AS n FROM cnt c JOIN own o USING (system_id, t, h) GROUP BY 1, 2, 3
  UNION ALL
  SELECT c.system_id, f.metric, f.dim, sum(c.cnt) FROM cnt c JOIN rep_facts f USING (system_id, t, h, idx) GROUP BY 1, 2, 3)
SELECT 'fact' AS kind, system_id, metric AS a, dim AS b, sum(n)::bigint AS n FROM facts GROUP BY 1, 2, 3, 4
UNION ALL
SELECT 'status', system_id, t::date::text, status, count(*) FROM st GROUP BY 1, 2, 3, 4
UNION ALL
SELECT 'multi_output_seconds', '', '', '', count(*) FROM (SELECT 1 FROM od GROUP BY system_id, t, h HAVING count(*) > 2) z`;

// The software-version observations (Q19): distinct (system, host_datetime, value) in range, per dim.
const META_VERIFY_SQL = `
  SELECT m.system_id, 'sw_version=' || CASE WHEN m.value ~ '^[0-9]+(\\.[0-9]+){0,3}$' THEN m.value ELSE 'other' END AS dim, count(*)::bigint AS n
  FROM (SELECT DISTINCT m.system_id, m.host_datetime, m.value,
               (m.host_datetime AT TIME ZONE coalesce(nullif(st.time_zone_id, ''), 'America/New_York')) AS t
        FROM public.logfile_event_history_metadata m
        LEFT JOIN public.systems sy ON sy.id = m.system_id LEFT JOIN public.sites st ON st.id = sy.site_id
        WHERE m.name = 'software_version' AND m.value IS NOT NULL AND m.system_id = ANY($1::text[])) m
  WHERE m.t >= timestamp '2026-05-01' AND m.t < timestamp '2029-01-01'
  GROUP BY 1, 2`;

// The CTEs' row estimates are guesses: without this the planner can pick nested loops over CTEs of
// millions of rows. SET LOCAL is allowed in a read-only transaction and ends with it.
async function expected(c, { groups, exclude = [], systems = null }) {
  const rows = await c.tx(async (t) => {
    await t.none("SET LOCAL enable_nestloop = off");
    return t.any(VERIFY_SQL, [groups.map((g) => g.system_id), groups.map((g) => g.g), exclude.map((x) => x.system_id), exclude.map((x) => x.d)]);
  });
  const facts = new Map();
  const status = new Map();
  let multi = 0;
  for (const r of rows) {
    if (r.kind === "fact") facts.set(`${r.system_id}|${r.a}|${r.b}`, Number(r.n));
    else if (r.kind === "status") status.set(`${r.system_id}|${r.a}|${r.b}`, Number(r.n));
    else multi = Number(r.n);
  }
  const sys = systems || [...new Set(groups.map((g) => g.system_id))];
  for (const r of await c.any(META_VERIFY_SQL, [sys])) facts.set(`${r.system_id}|pcv.inventory|${r.dim}`, Number(r.n));
  return { facts, status, multi_output_seconds: multi };
}

// a, b: Map key -> n -> { cells, diffs }
function compare(a, b) {
  const keys = new Set([...a.keys(), ...b.keys()]);
  const diffs = [...keys].filter((k) => (a.get(k) || 0) !== (b.get(k) || 0)).sort().map((k) => ({ k, extract: a.get(k) || 0, sql: b.get(k) || 0 }));
  return { cells: keys.size, diffs };
}

// After --apply: the stored facts and days of every extracted group on attached months against the SQL.
// Days covered by a span of a detached group are left out of both sides.
async function verify_stored(c, { system = null } = {}) {
  const { attached_ranges, is_attached, ATTACHED_SQL } = require("./load");
  const ranges = attached_ranges((await c.any(ATTACHED_SQL)).map((r) => r.b));
  const G = `to_char(capture_datetime AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
  const groups = await c.any(`SELECT system_id, ${G} AS g FROM insight.philips_cv_exports WHERE ($1::text IS NULL OR system_id = $1)`, [system]);
  const live = groups.filter((g) => is_attached(ranges, g.g));
  const dead = groups.filter((g) => !is_attached(ranges, g.g));
  const exclude = dead.length ? await c.any(`
    SELECT DISTINCT s.system_id, d::date::text AS d FROM insight.philips_cv_export_spans s
    JOIN unnest($1::text[], $2::timestamptz[]) AS k(system_id, g) ON k.system_id = s.system_id AND k.g = s.capture_datetime
    CROSS JOIN generate_series(s.lo::date, least(s.hi, timestamp '2028-12-31')::date, interval '1 day') d`,
  [dead.map((g) => g.system_id), dead.map((g) => g.g)]) : [];
  const ex = new Set(exclude.map((x) => `${x.system_id}|${x.d}`));
  const want = await expected(c, { groups: live, exclude, systems: [...new Set(groups.map((g) => g.system_id))] });
  const have = new Map();
  for (const r of await c.any(`SELECT system_id, metric_key, dim, host_local::date::text AS d, count(*)::bigint AS n FROM insight.philips_cv_facts
                               WHERE ($1::text IS NULL OR system_id = $1) GROUP BY 1, 2, 3, 4`, [system])) {
    if (ex.has(`${r.system_id}|${r.d}`) && !(r.metric_key === "pcv.inventory" && r.dim.startsWith("sw_version="))) continue;
    const k = `${r.system_id}|${r.metric_key}|${r.dim}`;
    have.set(k, (have.get(k) || 0) + Number(r.n));
  }
  const days = new Map();
  for (const r of await c.any(`SELECT system_id, local_day::text AS d, n_exact, n_resolved, n_added, n_split, n_edge FROM insight.philips_cv_days
                               WHERE NOT frozen AND ($1::text IS NULL OR system_id = $1)`, [system])) {
    if (ex.has(`${r.system_id}|${r.d}`)) continue;
    for (const s of ["exact", "resolved", "added", "split", "edge"]) if (r[`n_${s}`]) days.set(`${r.system_id}|${r.d}|${s}`, r[`n_${s}`]);
  }
  const facts = compare(have, want.facts);
  const status = compare(days, want.status);
  const total = [...have.values()].reduce((s, n) => s + n, 0);
  return { groups: groups.length, detached_groups: dead.length, excluded_days: ex.size, total, multi_output_seconds: want.multi_output_seconds,
    facts: { cells: facts.cells, diffs: facts.diffs.slice(0, 30), n_diffs: facts.diffs.length },
    status: { cells: status.cells, diffs: status.diffs.slice(0, 30), n_diffs: status.diffs.length },
    ok: !facts.diffs.length && !status.diffs.length };
}

module.exports = { VERIFY_SQL, META_VERIFY_SQL, expected, compare, verify_stored, AXES, COUNTERS };
