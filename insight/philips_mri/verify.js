"use strict";
// Philips MRI extract: independent verification (PLAN-PHILIPS-MRI-INSIGHTS.md §9.5). For a capture window, the
// source is re-counted in SQL, without rules.js, mask.js or extract.js, and compared with what the extract built
// (the dry run's memory store, or the stored rows of those capture groups):
//   cells     per system x device day: pmr.trace by <I|S>|<subsystem>, and the named metrics SQL can state exactly
//             (scans, aborted scans, images, gradient lines with their daily maximum, coil, physiology, FEK);
//   identity  per capture group: the in-range E / W / F rows = the rows holding a severity fact + the group's
//             E / W / F skip counts (continuation, dump, ignore, console, spectrometer_dump): no row lost or doubled.
// Shared with the extract on purpose: the subsystem allow-list (the closed vocabulary itself, reviewed data, not
// logic) and the window. Output: counts, system ids, metric keys and closed dims only.
const SUBSYSTEMS = require("./allow_subsystems");
const { HISTORY_START, PART_END } = require("./extract");

const G = (col) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const NORM = "lower(regexp_replace(regexp_replace(coalesce(subsystem, ''), '(_win_cs)?\\.exe$', '', 'i'), '_prserver$', '', 'i'))";
const RANGE = `row_type = 'D' AND host_date IS NOT NULL AND host_time IS NOT NULL
               AND host_date >= '${HISTORY_START}'::date AND host_date < '${PART_END}'::date`;
const ET = "trim(event_type)";
const MAXNUM = "(SELECT max(x[1]::float) FROM regexp_matches(substr(message, strpos(message, ']:') + 2), '(-?\\d+(?:\\.\\d+)?)', 'g') x)";
// Named metrics, as SQL on the raw line (independent wording of codes plan §4; whitespace-tolerant).
const NAMED = [
  ["pmr.scan", "", `${NORM} = 'oc-scan-engine' AND message ~ '^\\s*SingleScan\\s+ChangesState\\s+from\\s+Measuring\\s+to\\s+AcqCompleted'`],
  ["pmr.scan_aborted", "", `${NORM} = 'oc-scan-engine' AND message ~ '^\\s*SingleScan\\s+ChangesState\\s+from\\s+\\w+\\s+to\\s+(AcqAborted|Aborted)\\M'`],
  ["pmr.image", "", `${NORM} = 'recon' AND message ~ '^\\s*\\[\\s*\\d+\\]\\s+\\d+:\\d+:\\d+\\s+Image produced: '`],
  ["pmr.gradient_temp", "hotspot", `${NORM} = 'oc-scan-engine' AND message ~ '^\\s*\\*?\\s*hotspot max temps\\[\\s*\\d+\\]: ' AND ${MAXNUM} IS NOT NULL`, true],
  ["pmr.gradient_load", "max", `${NORM} = 'oc-scan-engine' AND message ~ '^\\s*max loads\\[\\s*\\d+\\]: ' AND ${MAXNUM} IS NOT NULL`, true],
  ["pmr.coil", "receivers_not_warmed_up", "message ~ 'connected\\s+receivers\\s+NOT\\s+WARMED\\s+UP'"],
  ["pmr.physio", "battery_low", "message ~* '(battery\\s+state\\s+is\\s+low|battery\\s+(low|empty))'"],
  ["pmr.hw", "fek_powered_down", "message ~ 'while\\s+FEK\\s+is\\s+powered\\s+down'"],
];
const named_sql = (from_to_where) => `
  SELECT system_id, host_date::text AS day,
    ${NAMED.map(([, , w, val], i) => `count(*) FILTER (WHERE ${w}) AS n${i}${val ? `, max(${MAXNUM}) FILTER (WHERE ${w}) AS m${i}` : ""}`).join(",\n    ")}
  FROM log.philips_mri_logcurrent
  WHERE ${from_to_where} AND ${RANGE}
  GROUP BY 1, 2`;
const TRACE_SQL = (w) => `
  SELECT system_id, host_date::text AS day, ${ET} AS et, CASE WHEN ${NORM} = ANY($3::text[]) THEN ${NORM} ELSE 'other' END AS sub, count(*)::bigint AS n
  FROM log.philips_mri_logcurrent WHERE ${w} AND ${RANGE} AND ${ET} IN ('I', 'S')
  GROUP BY 1, 2, 3, 4`;
const EWF_SQL = (w) => `
  SELECT system_id, ${G("capture_datetime")} AS g, count(*)::bigint AS n
  FROM log.philips_mri_logcurrent WHERE ${w} AND ${RANGE} AND ${ET} IN ('E', 'W', 'F')
  GROUP BY 1, 2`;
const WIN = "capture_datetime >= $1::timestamptz AND capture_datetime < $2::timestamptz AND ($4::text IS NULL OR system_id = $4)";

// -> { cells: Map 'system|day|metric|dim' -> { n, max }, ewf: Map 'system|g' -> n }
async function expected(c, { from, to, system = null }) {
  const cells = new Map();
  const put = (k, n, max = null) => { if (Number(n) > 0) cells.set(k, { n: Number(n), max: max === null ? null : Number(max) }); };
  for (const r of await c.any(named_sql(WIN.replace(/\$4/g, "$3")), [from, to, system])) {
    NAMED.forEach(([m, dim, , val], i) => put(`${r.system_id}|${r.day}|${m}|${dim}`, r[`n${i}`], val ? r[`m${i}`] : null));
  }
  for (const r of await c.any(TRACE_SQL(WIN), [from, to, [...SUBSYSTEMS], system])) {
    const k = `${r.system_id}|${r.day}|pmr.trace|${r.et}|${r.sub}`;
    put(k, (cells.get(k)?.n || 0) + Number(r.n));
  }
  const ewf = new Map((await c.any(EWF_SQL(WIN.replace(/\$4/g, "$3")), [from, to, system])).map((r) => [`${r.system_id}|${r.g}`, Number(r.n)]));
  return { cells, ewf };
}

const NAMED_KEYS = new Set(NAMED.map(([m, d]) => `${m}|${d}`));
const comparable = (k) => { const [, , m, ...d] = k.split("|"); return m === "pmr.trace" || NAMED_KEYS.has(`${m}|${d.join("|")}`); };

// got: Map 'system|day|metric|dim' -> { n, max } (the extract's); want: expected().cells. Only the comparable keys.
function compare(got, want) {
  const keys = new Set([...[...got.keys()].filter(comparable), ...want.keys()]);
  const diffs = [];
  for (const k of [...keys].sort()) {
    const a = got.get(k) || { n: 0, max: null };
    const b = want.get(k) || { n: 0, max: null };
    const same_max = a.max === b.max || (a.max !== null && b.max !== null && Math.abs(a.max - b.max) < 1e-9);
    if (a.n !== b.n || !same_max) diffs.push({ key: k, extract: a, sql: b });
  }
  return { cells: keys.size, diffs };
}

// captures: [{ system_id, capture_datetime, skipped }]; severity_rows: Map 'system|g' -> distinct source rows with a
// severity fact; ewf: expected().ewf.
function identity(captures, severity_rows, ewf) {
  const diffs = [];
  for (const cap of captures) {
    const k = `${cap.system_id}|${cap.capture_datetime}`;
    const s = cap.skipped;
    const got = (severity_rows.get(k) || 0) + s.continuation + s.dump + s.ignore + s.console + s.spectrometer_dump;
    const want = ewf.get(k) || 0;
    if (got !== want) diffs.push({ group: k, extract: got, sql: want });
  }
  for (const k of ewf.keys()) if (!captures.some((c) => `${c.system_id}|${c.capture_datetime}` === k)) diffs.push({ group: k, extract: null, sql: ewf.get(k) });
  return { groups: captures.length, diffs };
}

// The stored side for a capture window: cells from facts + tallies, captures, severity rows per group.
async function stored(c, { from, to, system = null }) {
  const cells = new Map();
  const facts = await c.any(`
    SELECT system_id, host_local::date::text AS day, metric_key, dim, count(*)::bigint AS n, max(value_num) AS max
    FROM insight.philips_mri_facts WHERE source_capture_datetime >= $1::timestamptz AND source_capture_datetime < $2::timestamptz
      AND ($3::text IS NULL OR system_id = $3) GROUP BY 1, 2, 3, 4`, [from, to, system]);
  for (const r of facts) cells.set(`${r.system_id}|${r.day}|${r.metric_key}|${r.dim}`, { n: Number(r.n), max: r.max === null ? null : Number(r.max) });
  const tallies = await c.any(`
    SELECT system_id, local_day::text AS day, metric_key, dim, sum(n)::bigint AS n FROM insight.philips_mri_tallies
    WHERE capture_datetime >= $1::timestamptz AND capture_datetime < $2::timestamptz AND ($3::text IS NULL OR system_id = $3) GROUP BY 1, 2, 3, 4`, [from, to, system]);
  for (const r of tallies) cells.set(`${r.system_id}|${r.day}|${r.metric_key}|${r.dim}`, { n: Number(r.n), max: null });
  const captures = await c.any(`SELECT system_id, ${G("capture_datetime")} AS capture_datetime, skipped FROM insight.philips_mri_captures
    WHERE capture_datetime >= $1::timestamptz AND capture_datetime < $2::timestamptz AND ($3::text IS NULL OR system_id = $3)`, [from, to, system]);
  const sev = await c.any(`SELECT system_id, ${G("source_capture_datetime")} AS g, count(DISTINCT source_id)::bigint AS n FROM insight.philips_mri_facts
    WHERE source_capture_datetime >= $1::timestamptz AND source_capture_datetime < $2::timestamptz AND ($3::text IS NULL OR system_id = $3)
      AND metric_key IN ('pmr.error', 'pmr.warning', 'pmr.fatal') GROUP BY 1, 2`, [from, to, system]);
  return { cells, captures, severity_rows: new Map(sev.map((r) => [`${r.system_id}|${r.g}`, Number(r.n)])) };
}

// The dry run's side: severity rows per group from its memory store.
function dry_severity_rows(groups) {
  const m = new Map();
  for (const b of groups) {
    const rows = new Set(b.facts.filter((f) => ["pmr.error", "pmr.warning", "pmr.fatal"].includes(f.metric_key)).map((f) => f.source_id));
    m.set(`${b.capture.system_id}|${b.capture.capture_datetime}`, rows.size);
  }
  return m;
}

module.exports = { expected, compare, identity, stored, dry_severity_rows, comparable, NAMED, named_sql, TRACE_SQL, EWF_SQL };
