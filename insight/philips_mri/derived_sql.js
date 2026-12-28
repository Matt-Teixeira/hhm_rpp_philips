"use strict";
// Philips MRI derived queries (PLAN-PHILIPS-MRI-INSIGHTS.md §10.3; as Philips CV derived_sql.js): read-only SQL, no
// tables; MRI-6 turns them into api views. Parameters: $1 system_id or NULL (all), $2 / $3 first / end device day or
// NULL (coverage only). Device wall-clock times throughout (Q7). Output: ids, keys, closed dims and numbers.

// Coverage per system-day (Codex MRI round 2 P2-8). Three states, none of which claims the device was off:
//   logged    the day has counted lines (pmr.trace I / S lines plus severity facts): rows were observed that day
//   silent    no counted line, but inside a capture group's span [lo, hi]: the log was read continuously across the
//             day and held nothing it counts. An inference from contiguous byte offsets, not an observation: a file
//             replaced by a larger one can lose its start unseen (replacement detection is deferred, plan §7), and
//             lines the rules skip (dumps, the ignore list) are not counted
//   unknown   no capture span touches the day: nothing was collected; the device may have been off, or collection
//             may have failed, and the pipeline cannot tell which
// Every day from a system's first to its last spanned day is listed. captures = the groups whose span touches the
// day; first_at / last_at = the earliest / latest device time any span holds that day.
const COVERAGE_SQL = `
  WITH s AS (
    SELECT system_id, lo, hi FROM insight.philips_mri_captures WHERE lo IS NOT NULL AND ($1::text IS NULL OR system_id = $1)),
  d AS (
    SELECT s.system_id, g::date AS day, greatest(s.lo, g) AS a, least(s.hi, g + interval '1 day' - interval '1 microsecond') AS b
    FROM s CROSS JOIN LATERAL generate_series(date_trunc('day', s.lo), date_trunc('day', s.hi), interval '1 day') AS g),
  c AS (SELECT system_id, day, count(*)::int AS captures, min(a) AS first_at, max(b) AS last_at FROM d GROUP BY 1, 2),
  cal AS (SELECT system_id, generate_series(min(day), max(day), interval '1 day')::date AS day FROM c GROUP BY 1),
  l AS (
    SELECT system_id, local_day AS day, sum(n)::bigint AS lines FROM insight.philips_mri_daily
    WHERE metric_key IN ('pmr.trace', 'pmr.error', 'pmr.warning', 'pmr.fatal') AND ($1::text IS NULL OR system_id = $1) GROUP BY 1, 2)
  SELECT cal.system_id, cal.day::text AS local_day, coalesce(c.captures, 0) AS captures,
         to_char(c.first_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS first_at, to_char(c.last_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS last_at,
         coalesce(l.lines, 0)::bigint AS lines,
         CASE WHEN coalesce(l.lines, 0) > 0 THEN 'logged' WHEN c.captures IS NOT NULL THEN 'silent' ELSE 'unknown' END AS state
  FROM cal LEFT JOIN c USING (system_id, day) LEFT JOIN l USING (system_id, day)
  WHERE ($2::date IS NULL OR cal.day >= $2::date) AND ($3::date IS NULL OR cal.day < $3::date)
  ORDER BY 1, 2`;

// Capabilities per system x metric (as CV): which metrics a system reports, from when to when.
const CAPABILITIES_SQL = `
  SELECT system_id, metric_key, min(local_day)::text AS first_day, max(local_day)::text AS last_day,
         count(DISTINCT local_day)::int AS days, sum(n)::bigint AS n
  FROM insight.philips_mri_daily WHERE ($1::text IS NULL OR system_id = $1)
  GROUP BY 1, 2 ORDER BY 1, 2`;

// Inventory per system: what the pipeline holds for it (no serials or models: the MRI sources carry none it reads).
// Capture groups and their first / last capture (UTC), logged device days, and per magnet source the facts and
// first / last device time.
const INVENTORY_SQL = `
  WITH sys AS (
    SELECT system_id FROM insight.philips_mri_captures UNION SELECT system_id FROM insight.philips_mri_magnet_facts),
  c AS (SELECT system_id, count(*)::int AS captures, min(capture_datetime) AS first_capture, max(capture_datetime) AS last_capture,
               min(lo)::date AS first_day, max(hi)::date AS last_day FROM insight.philips_mri_captures GROUP BY 1),
  m AS (SELECT system_id, source, count(*)::bigint AS n, min(host_local) AS first_at, max(host_local) AS last_at
        FROM insight.philips_mri_magnet_facts GROUP BY 1, 2)
  SELECT sys.system_id, coalesce(c.captures, 0) AS captures,
         to_char(c.first_capture AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS first_capture,
         to_char(c.last_capture AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS last_capture,
         c.first_day::text AS first_day, c.last_day::text AS last_day,
         coalesce(r.n, 0)::bigint AS rmmu_events, to_char(r.first_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS rmmu_first, to_char(r.last_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS rmmu_last,
         coalesce(t.n, 0)::bigint AS selftests, to_char(t.first_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS selftest_first, to_char(t.last_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS selftest_last
  FROM sys LEFT JOIN c USING (system_id)
  LEFT JOIN m r ON r.system_id = sys.system_id AND r.source = 'rmmu_magnet'
  LEFT JOIN m t ON t.system_id = sys.system_id AND t.source = 'stt_magnet'
  WHERE ($1::text IS NULL OR sys.system_id = $1)
  ORDER BY 1`;

module.exports = { COVERAGE_SQL, CAPABILITIES_SQL, INVENTORY_SQL };
