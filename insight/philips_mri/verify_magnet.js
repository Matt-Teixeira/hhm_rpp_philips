"use strict";
// Philips MRI magnet extract: independent verification (PLAN-PHILIPS-MRI-INSIGHTS.md §9.3). Per source, the distinct
// contents are re-counted in SQL (SELECT DISTINCT over the content columns, the event map and time checks written in
// SQL) per system x dim x value, without magnet.js, and compared with the extract's facts (the dry run's memory, or
// insight.philips_mri_magnet_facts). Shared with the extract on purpose: the STT key list (reviewed data).
// Output: counts, system ids and fixed dims only.
const STT_KEYS = require("./stt_keys");

const EVENTS = [["01", "RT_ON"], ["02", "RT_OFF"], ["03", "HM_ON"], ["04", "HM_OFF"], ["05", "FLD_ON"], ["06", "FLD_OFF"],
  ["07", "PR_LO"], ["08", "PR_HI"], ["09", "HB_ON"], ["10", "HB_OFF"], ["11", "ERDU"]];
const EVENT_NAME = `CASE btrim(event) ${EVENTS.map(([c, n]) => `WHEN '${c}' THEN '${n}'`).join(" ")} END`;
const VALID_TIME = `year BETWEEN 1990 AND 2100 AND mo BETWEEN 1 AND 12 AND hr BETWEEN 0 AND 23 AND mn BETWEEN 0 AND 59
  AND ss BETWEEN 0 AND 59 AND hs BETWEEN 0 AND 99 AND dy >= 1
  AND dy <= CASE WHEN year BETWEEN 1990 AND 2100 AND mo BETWEEN 1 AND 12
                 THEN extract(day FROM make_date(year, mo, 1) + interval '1 month' - interval '1 day') ELSE 0 END`;

// Per system x DEVICE DAY x dim x value (the day: Codex MRI round 2 P3-1). The RMMU day is built as text from the
// validated fields (no date function on a row that could fail it).
const RMMU_DAY = "lpad(year::text, 4, '0') || '-' || lpad(mo::text, 2, '0') || '-' || lpad(dy::text, 2, '0')";
const SQL = {
  rmmu_magnet: `
    WITH d AS (SELECT DISTINCT system_id, year, mo, dy, hr, mn, ss, hs, event, data, descr FROM mag.philips_mri_rmmu_magnet)
    SELECT system_id, ${RMMU_DAY} AS day, ${EVENT_NAME} AS dim, '' AS value, count(*)::bigint AS n
    FROM d WHERE ${EVENT_NAME} IS NOT NULL AND btrim(descr) = ${EVENT_NAME} AND ${VALID_TIME}
    GROUP BY 1, 2, 3`,
  stt_magnet: `
    WITH d AS (SELECT DISTINCT system_id, host_date, host_time, header_1, header_2, category, status_value, test_result_2, test_result
               FROM log.stt_magnet WHERE btrim(test_result) IN ('Error', 'Passed') AND host_date IS NOT NULL AND host_time IS NOT NULL)
    SELECT system_id, host_date::text AS day, CASE WHEN header_2 = ANY($1::text[]) THEN header_2 ELSE 'other' END AS dim,
           CASE btrim(test_result) WHEN 'Error' THEN '1' ELSE '0' END AS value, count(*)::bigint AS n
    FROM d GROUP BY 1, 2, 3, 4`,
};
const STORED_SQL = `SELECT system_id, host_local::date::text AS day, dim, coalesce(value_num::int::text, '') AS value, count(*)::bigint AS n
  FROM insight.philips_mri_magnet_facts WHERE source = $1 GROUP BY 1, 2, 3, 4`;

// tuple keys (Codex MRI round 4 P2-2): 'S|2026-12-01' on 12-02 and 'S' on 12-01 with dim '2026-12-02|other' used to
// serialise alike
const to_map = (rows) => new Map(rows.map((r) => [require("./vocab").cell_key(r.system_id, r.day, r.dim, r.value), Number(r.n)]));
const expected = async (c, source) => to_map(await c.any(SQL[source], [[...STT_KEYS]]));
const stored = async (c, source) => to_map(await c.any(STORED_SQL, [source]));

// A difference's key as printed (Codex MRI round 2 P2-7): a stored dim or system id outside the reviewed lists is
// redacted (the event names here, the STT keys), so a broken writer's text never reaches the report.
const { safe_system, cell_parts } = require("./vocab"); // the one reviewed system-id rule (Codex MRI round 3 P2-1)
const EVENT_NAMES = new Set(EVENTS.map(([, n]) => n));
function safe_key(k) {
  const [sys, day, dim, value] = cell_parts(k);
  const ok_dim = EVENT_NAMES.has(dim) || dim === "other" || STT_KEYS.has(dim);
  return [safe_system(sys), typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : "<unreviewed>",
    ok_dim ? dim : "<unreviewed>", typeof value === "string" && /^(|0|1)$/.test(value) ? value : "<unreviewed>"].join("|");
}

// got / want: Map cell_key(system, day, dim, value) -> n
function compare(got, want) {
  const diffs = [];
  const keys = [...new Set([...got.keys(), ...want.keys()])].sort();
  for (const k of keys) if ((got.get(k) || 0) !== (want.get(k) || 0)) diffs.push({ key: safe_key(k), extract: got.get(k) || 0, sql: want.get(k) || 0 });
  return { cells: keys.length, facts: [...want.values()].reduce((a, b) => a + b, 0), diffs };
}

module.exports = { expected, stored, compare, safe_key, SQL, EVENTS };
