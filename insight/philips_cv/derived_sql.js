"use strict";
// Philips CV derived queries (PLAN-PHILIPS-CV-INSIGHTS.md §9.1, Q41, Q42): read-only SQL, no tables; CV-6
// turns them into api views. Parameters: $1 system_id or NULL (all), $2 / $3 first / end device day or NULL
// (coverage only). Device wall-clock times throughout (Q45). Output: ids, keys, closed dims and numbers.

// Coverage per system-day (Q41): a day's coverage is the union of its export spans (device time, whole
// seconds; a span covers lo..hi inclusive; spans one second apart join). no_data = 0 s (never a quiet
// day), full = 86,400 s (00:00:00-23:59:59) AND the device has logged past the day (a span of the system
// reaches a later device time: an unfinished day stays partial, CV-3 review P2-3), else partial. Every day
// from a system's first to its last covered day is listed, so a gap shows as no_data. With the day's
// accuracy from philips_cv_days.
const COVERAGE_SQL = `
  WITH s AS (
    SELECT system_id, lo, hi FROM insight.philips_cv_export_spans WHERE ($1::text IS NULL OR system_id = $1)),
  d AS (
    SELECT s.system_id, g::date AS day, greatest(s.lo, g) AS a, least(s.hi, g + interval '1 day' - interval '1 second') AS b
    FROM s CROSS JOIN LATERAL generate_series(date_trunc('day', s.lo), date_trunc('day', s.hi), interval '1 day') AS g),
  o AS (
    SELECT d.*, max(b) OVER (PARTITION BY system_id, day ORDER BY a, b ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prev_b FROM d),
  i AS (
    SELECT o.*, sum(CASE WHEN prev_b IS NULL OR a > prev_b + interval '1 second' THEN 1 ELSE 0 END)
                  OVER (PARTITION BY system_id, day ORDER BY a, b ROWS UNBOUNDED PRECEDING) AS island FROM o),
  u AS (SELECT system_id, day, island, min(a) AS a, max(b) AS b FROM i GROUP BY 1, 2, 3),
  c AS (SELECT system_id, day, count(*)::int AS intervals, sum(extract(epoch FROM b - a)::int + 1)::int AS covered FROM u GROUP BY 1, 2),
  cal AS (SELECT system_id, generate_series(min(day), max(day), interval '1 day')::date AS day FROM c GROUP BY 1),
  mx AS (SELECT system_id, max(hi) AS hi FROM s GROUP BY 1)
  SELECT cal.system_id, cal.day::text AS local_day, coalesce(c.covered, 0) AS covered_seconds, coalesce(c.intervals, 0) AS intervals,
         CASE WHEN c.covered IS NULL THEN 'no_data' WHEN c.covered >= 86400 AND mx.hi >= cal.day + 1 THEN 'full' ELSE 'partial' END AS state,
         dy.n_exact, dy.n_resolved, dy.n_added, dy.n_split, dy.n_edge, coalesce(dy.frozen, false) AS frozen
  FROM cal JOIN mx USING (system_id) LEFT JOIN c USING (system_id, day)
  LEFT JOIN insight.philips_cv_days dy ON dy.system_id = cal.system_id AND dy.local_day = cal.day
  WHERE ($2::date IS NULL OR cal.day >= $2::date) AND ($3::date IS NULL OR cal.day < $3::date)
  ORDER BY 1, 2`;

// Capabilities per system x metric (as MRI): which metrics a system reports, from when to when.
const CAPABILITIES_SQL = `
  SELECT system_id, metric_key, min(local_day)::text AS first_day, max(local_day)::text AS last_day,
         count(DISTINCT local_day)::int AS days, sum(n)::bigint AS n
  FROM insight.philips_cv_daily WHERE ($1::text IS NULL OR system_id = $1)
  GROUP BY 1, 2 ORDER BY 1, 2`;

// Inventory per system (from pcv.inventory's daily rows): per field (tube_type, tube_serial,
// generator_serial, sw_version) and value: first / last seen (device time), facts. current: for the hardware
// fields, seen on the field's last day (a biplane system has two current tube serials); for sw_version, the
// value(s) of the latest observation time (an upgrade the same day: only the new one; CV-3 review P2-2). The
// history is the rows with current = false (CV-4's "serial changed").
const INVENTORY_SQL = `
  WITH v AS (
    SELECT system_id, split_part(dim, '=', 1) AS field, substr(dim, strpos(dim, '=') + 1) AS value,
           min(first_at) AS first_seen, max(last_at) AS last_seen, sum(n)::bigint AS n
    FROM insight.philips_cv_daily WHERE metric_key = 'pcv.inventory' AND ($1::text IS NULL OR system_id = $1)
    GROUP BY 1, 2, 3)
  SELECT system_id, field, value, to_char(first_seen, 'YYYY-MM-DD"T"HH24:MI:SS') AS first_seen,
         to_char(last_seen, 'YYYY-MM-DD"T"HH24:MI:SS') AS last_seen, n,
         CASE WHEN field = 'sw_version' THEN last_seen = max(last_seen) OVER (PARTITION BY system_id, field)
              ELSE last_seen::date = max(last_seen::date) OVER (PARTITION BY system_id, field) END AS current
  FROM v ORDER BY 1, 2, 4, 3`;

module.exports = { COVERAGE_SQL, CAPABILITIES_SQL, INVENTORY_SQL };
