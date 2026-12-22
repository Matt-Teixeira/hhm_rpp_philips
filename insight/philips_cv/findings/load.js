"use strict";
// Reads one system's Philips CV findings inputs (./context.js). Read-only; works on any connection or
// transaction (the rehearsal's included).
const { SERIES_METRICS } = require("./context");

// Covered device days (Q78) from the export spans, as COVERAGE_SQL (../derived_sql.js) counts them: a day is
// covered when any span touches it (covered_seconds > 0). last_at = the latest covered device time of the
// day, written as UTC (Q85).
const DAYS_SQL = `
  SELECT to_char(d.day, 'YYYY-MM-DD') AS day, max(d.b) AT TIME ZONE 'UTC' AS last_at
  FROM (SELECT g::date AS day, least(s.hi, g + interval '1 day' - interval '1 second') AS b
        FROM insight.philips_cv_export_spans s
        CROSS JOIN LATERAL generate_series(date_trunc('day', s.lo), date_trunc('day', s.hi), interval '1 day') AS g
        WHERE s.system_id = $1) d
  GROUP BY d.day ORDER BY d.day`;

const DAILY_SQL = `
  SELECT to_char(local_day, 'YYYY-MM-DD') AS day, metric_key AS m, dim, n::int AS n
  FROM insight.philips_cv_daily WHERE system_id = $1 AND metric_key = ANY($2)`;

// Every system with export spans or daily rows.
const SYSTEMS_SQL = `SELECT system_id FROM insight.philips_cv_exports UNION SELECT DISTINCT system_id FROM insight.philips_cv_daily ORDER BY 1`;

async function load_inputs(t, system_id) {
  const [days, daily] = await Promise.all([t.any(DAYS_SQL, [system_id]), t.any(DAILY_SQL, [system_id, SERIES_METRICS])]);
  return { system_id, days, daily };
}

async function all_systems(t) {
  return (await t.any(SYSTEMS_SQL)).map((r) => r.system_id);
}

module.exports = { load_inputs, all_systems, DAYS_SQL, DAILY_SQL, SYSTEMS_SQL };
