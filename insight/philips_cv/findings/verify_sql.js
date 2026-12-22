"use strict";
// Independent SQL for verify-findings (PLAN-PHILIPS-CV-INSIGHTS.md §12.4, §12.6; as hhm_rpp_ge
// insight/cv/findings/verify_sql.js). Re-derives every Philips CV finding set-based, without the JS rules or
// GE's fold:
//   - covered days from the export spans (any span touching the day), the device-midnight and latest-covered
//     instants written as UTC (Q85);
//   - per covered day the residuals and named series, and the 28-day baselines (percentile_cont over the
//     covered days before; JS: median);
//   - per covered day, 7- and 28-day RANGE windows over covered days (JS: dense prefix sums), the trip days
//     (`tr`), the persistent error variant by a join over the 7-day window;
//   - windowed findings as islands of trip days: a trip more than 14 covered days after the previous one starts
//     a new finding, which resolves on the 14th covered day after its last trip (JS: a day-by-day fold);
//   - serial changes from pcv.inventory's first-seen days (JS: GE's event replay).
// Each system as of its last covered day (every run is a replay, Q79).
//
// Thresholds and code lists are written out here on purpose (not imported from rules.js / context.js), so a
// value edited in only one place shows up as a difference.

const ERROR_EXCLUDED = "'10000007','10006689','10007780','10008974','10028785','10112121','10112142','10130103','10130204','10134204','20000002',"
  + "'510032770','570000016','620000008','620000013','670000208','70000003','70000119','70000123','70000140','70000141','70000145','70049930'";
const WARNING_EXCLUDED = "'10000007','10006689','10007780','10008974','10028785','10112121','10112142','10130103','10130204','10134204','20000002',"
  + "'510032770','570000016','570000019','620000008','620000013','63001127','670000208','680000010','70000003','70000119','70000123','70000140',"
  + "'70000141','70000145','70049930','830020004','830020114','830020115'";

const FINDINGS_SQL = `
WITH
-- All in timestamp / date (spans are device wall clock), so no step depends on the session TimeZone.
cov AS (
  SELECT s.system_id, g.d::date AS d, max(least(s.hi, g.d + interval '86399 seconds')) AS b
  FROM insight.philips_cv_export_spans s
  CROSS JOIN LATERAL generate_series(date_trunc('day', s.lo), date_trunc('day', s.hi), interval '1 day') AS g(d)
  GROUP BY 1, 2
),
dd AS (
  SELECT system_id, d, (d::timestamp AT TIME ZONE 'UTC') AS start_at, (b AT TIME ZONE 'UTC') AS last_at,
         row_number() OVER (PARTITION BY system_id ORDER BY d) AS i, max(d) OVER (PARTITION BY system_id) AS max_d
  FROM cov
),
cells AS (
  SELECT y.system_id, y.local_day AS d, y.metric_key AS m, y.dim, y.n
  FROM insight.philips_cv_daily y JOIN dd ON dd.system_id = y.system_id AND dd.d = y.local_day
),
m AS (
  SELECT system_id, d,
         coalesce(sum(n) FILTER (WHERE m = 'pcv.error' AND dim NOT IN (${ERROR_EXCLUDED})), 0) AS err,
         coalesce(sum(n) FILTER (WHERE m = 'pcv.warning' AND dim NOT IN (${WARNING_EXCLUDED})), 0) AS warn,
         coalesce(sum(n) FILTER (WHERE m = 'pcv.xray_not_possible'), 0) AS xnp,
         coalesce(sum(n) FILTER (WHERE m = 'pcv.generator_fault' AND dim IN ('grid_leakage','tube_arcing','tube_adaptation_required','generator_exception')), 0) AS tg,
         coalesce(sum(n) FILTER (WHERE m = 'pcv.generator_fault' AND dim IN ('mains_undervoltage','miu_phase','adu_undervoltage')), 0) AS pw,
         coalesce(sum(n) FILTER (WHERE m = 'pcv.ippc' AND dim IN ('post_disk','image_disk','os_disk')), 0) AS disk,
         coalesce(sum(n) FILTER (WHERE m = 'pcv.connectivity' AND dim IN ('archive_job_failed','storage_commit_failed')), 0) AS arch
  FROM cells GROUP BY 1, 2
),
x AS (
  SELECT dd.system_id, dd.d, coalesce(m.err, 0) AS err, coalesce(m.warn, 0) AS warn, coalesce(m.xnp, 0) AS xnp, coalesce(m.tg, 0) AS tg,
         coalesce(m.pw, 0) AS pw, coalesce(m.disk, 0) AS disk, coalesce(m.arch, 0) AS arch
  FROM dd LEFT JOIN m USING (system_id, d)
),
b AS (
  SELECT x.*, eb.n AS err_n, eb.med AS err_med, wb.n AS warn_n, wb.med AS warn_med, xb.n AS xnp_n, xb.med AS xnp_med
  FROM x
  CROSS JOIN LATERAL (SELECT count(*) AS n, percentile_cont(0.5) WITHIN GROUP (ORDER BY y.err) AS med FROM x y WHERE y.system_id = x.system_id AND y.d BETWEEN x.d - 28 AND x.d - 1) eb
  CROSS JOIN LATERAL (SELECT count(*) AS n, percentile_cont(0.5) WITHIN GROUP (ORDER BY y.warn) AS med FROM x y WHERE y.system_id = x.system_id AND y.d BETWEEN x.d - 28 AND x.d - 1) wb
  CROSS JOIN LATERAL (SELECT count(*) AS n, percentile_cont(0.5) WITHIN GROUP (ORDER BY y.xnp) AS med FROM x y WHERE y.system_id = x.system_id AND y.d BETWEEN x.d - 28 AND x.d - 1) xb
),
f AS (
  SELECT b.*,
         (err_n >= 7 AND err >= 100 AND err >= 10 * greatest(err_med, 1)) AS es,
         (warn_n >= 7 AND warn >= 1000 AND warn >= 10 * greatest(warn_med, 1)) AS ws,
         (xnp >= 10 AND (xnp_n < 7 OR xnp >= 5 * greatest(xnp_med, 1))) AS xj
  FROM b
),
w AS (
  SELECT f.*,
         sum(es::int) OVER r7 AS es7, sum(es::int) OVER r28 AS es28, max(CASE WHEN es THEN d END) OVER r7 AS es_last,
         sum(ws::int) OVER r7 AS ws7, sum(ws::int) OVER r28 AS ws28, max(CASE WHEN ws THEN d END) OVER r7 AS ws_last,
         max(CASE WHEN xj THEN d END) OVER r7 AS xj_last,
         sum((tg > 0)::int) OVER r7 AS tgd7, sum((tg >= 20)::int) OVER r7 AS tgb7, sum((tg > 0)::int) OVER r28 AS tgd28, sum(tg) OVER r7 AS tg7,
         sum((pw > 0)::int) OVER r7 AS pwd7, sum(pw) OVER r7 AS pw7,
         sum((disk > 0)::int) OVER r7 AS diskd7,
         sum((arch > 0)::int) OVER r7 AS archd7, sum(arch) OVER r7 AS arch7
  FROM f
  WINDOW r7 AS (PARTITION BY system_id ORDER BY d RANGE BETWEEN '6 days' PRECEDING AND CURRENT ROW),
         r28 AS (PARTITION BY system_id ORDER BY d RANGE BETWEEN '27 days' PRECEDING AND CURRENT ROW)
),
ce AS (
  SELECT system_id, d, dim, sum(n) AS n FROM cells WHERE m = 'pcv.error' AND dim NOT IN (${ERROR_EXCLUDED}) GROUP BY 1, 2, 3
),
ph AS (
  SELECT dd.system_id, dd.d, ce.dim FROM dd JOIN ce ON ce.system_id = dd.system_id AND ce.d BETWEEN dd.d - 6 AND dd.d
  WHERE ce.n >= 50 GROUP BY 1, 2, 3 HAVING count(*) >= 5
),
po AS (
  SELECT ph.system_id, ph.d, sum(ce.n) AS obs FROM ph JOIN ce ON ce.system_id = ph.system_id AND ce.dim = ph.dim AND ce.d BETWEEN ph.d - 6 AND ph.d
  GROUP BY 1, 2
),
tr AS (
  SELECT w.system_id, 'pcv_error_storm' AS k, w.d, CASE WHEN w.es28 >= 3 THEN 'high' ELSE 'medium' END AS sev,
         l.err::double precision AS obs, l.err_med::double precision AS base
  FROM w JOIN f l ON l.system_id = w.system_id AND l.d = w.es_last WHERE w.es7 > 0
  UNION ALL
  SELECT w.system_id, 'pcv_error_storm', w.d, 'medium', po.obs::double precision, NULL
  FROM w JOIN po USING (system_id, d) WHERE w.es7 = 0
  UNION ALL
  SELECT w.system_id, 'pcv_warning_storm', w.d, CASE WHEN w.ws28 >= 3 THEN 'high' ELSE 'medium' END,
         l.warn::double precision, l.warn_med::double precision
  FROM w JOIN f l ON l.system_id = w.system_id AND l.d = w.ws_last WHERE w.ws7 > 0
  UNION ALL
  SELECT w.system_id, 'pcv_xray_not_possible', w.d, 'medium', l.xnp::double precision, CASE WHEN l.xnp_n >= 7 THEN l.xnp_med END::double precision
  FROM w JOIN f l ON l.system_id = w.system_id AND l.d = w.xj_last WHERE w.xj_last IS NOT NULL
  UNION ALL
  SELECT system_id, 'pcv_tube_generator_fault', d, CASE WHEN tgd28 >= 7 THEN 'high' ELSE 'medium' END, tg7::double precision, NULL
  FROM w WHERE tgd7 >= 2 OR tgb7 > 0
  UNION ALL
  SELECT system_id, 'pcv_mains_power_fault', d, 'low', pw7::double precision, NULL FROM w WHERE pwd7 >= 2
  UNION ALL
  SELECT system_id, 'pcv_ippc_disk_failures', d, 'medium', diskd7::double precision, NULL FROM w WHERE diskd7 >= 3
  UNION ALL
  SELECT system_id, 'pcv_archive_failures', d, 'low', arch7::double precision, NULL FROM w WHERE archd7 >= 3
),
t2 AS (
  SELECT tr.*, dd.i, 14 AS q, lag(dd.i) OVER (PARTITION BY tr.system_id, tr.k ORDER BY tr.d) AS prev_i
  FROM tr JOIN dd USING (system_id, d)
),
t3 AS (
  SELECT t2.*, sum(CASE WHEN prev_i IS NULL OR i - prev_i > q THEN 1 ELSE 0 END)
                 OVER (PARTITION BY system_id, k ORDER BY d ROWS UNBOUNDED PRECEDING) AS grp
  FROM t2
),
isl AS (
  SELECT system_id, k, grp, max(q) AS q, min(d) AS opened_day, max(d) AS last_trip_day, max(i) AS last_i, count(*) AS trip_days,
         (array_agg(sev ORDER BY array_position(ARRAY['info','low','medium','high'], sev) DESC))[1] AS severity,
         (array_agg(obs ORDER BY d DESC))[1] AS observed, (array_agg(base ORDER BY d DESC))[1] AS baseline
  FROM t3 GROUP BY system_id, k, grp
),
windowed AS (
  SELECT isl.system_id, isl.k AS finding_key, isl.severity, o.start_at AS opened_at, r.d AS resolved_day, r.start_at AS resolved_at,
         isl.observed, isl.baseline, ((lt.d - 6)::timestamp AT TIME ZONE 'UTC') AS window_start, ((lt.d + 1)::timestamp AT TIME ZONE 'UTC') AS window_end,
         isl.opened_day, isl.last_trip_day, isl.trip_days::int AS trip_days, coalesce(r.d, o.max_d) AS data_through
  FROM isl
  JOIN dd o ON o.system_id = isl.system_id AND o.d = isl.opened_day
  JOIN dd lt ON lt.system_id = isl.system_id AND lt.d = isl.last_trip_day
  LEFT JOIN dd r ON r.system_id = isl.system_id AND r.i = isl.last_i + isl.q
),
inv AS (
  SELECT y.system_id, split_part(y.dim, '=', 1) AS field, y.dim, min(y.local_day) AS first_d
  FROM insight.philips_cv_daily y
  JOIN (SELECT DISTINCT system_id, max_d FROM dd) mx ON mx.system_id = y.system_id AND y.local_day <= mx.max_d
  WHERE y.metric_key = 'pcv.inventory' AND split_part(y.dim, '=', 1) IN ('tube_serial', 'generator_serial')
  GROUP BY 1, 2, 3
),
ord AS (
  SELECT inv.*, row_number() OVER (PARTITION BY system_id, field ORDER BY first_d, dim) AS ordinal,
         min(first_d) OVER (PARTITION BY system_id) AS first_serial
  FROM inv
),
ev AS (
  SELECT ord.system_id, ord.field, ord.ordinal, ord.first_d,
         (SELECT min(dd.d) FROM dd WHERE dd.system_id = ord.system_id AND dd.d >= ord.first_d) AS open_d
  FROM ord WHERE ord.first_d > ord.first_serial
),
ev2 AS (
  SELECT ev.*, row_number() OVER (PARTITION BY system_id, open_d ORDER BY first_d DESC, field DESC, ordinal DESC) AS rn
  FROM ev WHERE open_d IS NOT NULL
),
ev3 AS (
  SELECT ev2.*, lead(open_d) OVER (PARTITION BY system_id ORDER BY open_d) AS next_open,
         (SELECT min(dd.d) FROM dd WHERE dd.system_id = ev2.system_id AND dd.d >= ev2.first_d + 30) AS by_days
  FROM ev2 WHERE rn = 1
),
events AS (
  SELECT ev3.system_id, 'pcv_tube_changed' AS finding_key, 'info' AS severity, o.start_at AS opened_at,
         CASE WHEN ev3.next_open IS NOT NULL AND (ev3.by_days IS NULL OR ev3.next_open < ev3.by_days) THEN ev3.next_open ELSE ev3.by_days END AS resolved_day,
         NULL::double precision AS observed, NULL::double precision AS baseline,
         o.start_at AS window_start, ((o.d + 30)::timestamp AT TIME ZONE 'UTC') AS window_end, ev3.open_d AS opened_day, o.max_d
  FROM ev3 JOIN dd o ON o.system_id = ev3.system_id AND o.d = ev3.open_d
),
alls AS (
  SELECT system_id, finding_key, severity, opened_at, resolved_day, observed, baseline, window_start, window_end, opened_day,
         last_trip_day, trip_days, data_through FROM windowed
  UNION ALL
  SELECT system_id, finding_key, severity, opened_at, resolved_day, observed, baseline, window_start, window_end, opened_day,
         NULL::date, NULL::int, coalesce(resolved_day, max_d) FROM events
)
SELECT a.system_id, a.finding_key, a.severity, a.opened_at, r.start_at AS resolved_at,
       CASE WHEN a.resolved_day IS NULL THEN 'open' ELSE 'resolved' END AS status,
       a.observed, a.baseline, a.window_start, a.window_end,
       to_char(a.opened_day, 'YYYY-MM-DD') AS opened_day, to_char(a.last_trip_day, 'YYYY-MM-DD') AS last_trip_day, a.trip_days,
       to_char(a.data_through, 'YYYY-MM-DD') AS data_through, l.last_at AS last_evaluated
FROM alls a
LEFT JOIN dd r ON r.system_id = a.system_id AND r.d = a.resolved_day
JOIN dd l ON l.system_id = a.system_id AND l.d = a.data_through
ORDER BY 1, 2, 4`;

module.exports = { FINDINGS_SQL, ERROR_EXCLUDED, WARNING_EXCLUDED };
