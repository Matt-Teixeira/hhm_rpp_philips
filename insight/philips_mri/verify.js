"use strict";
// Philips MRI extract: independent verification (PLAN-PHILIPS-MRI-INSIGHTS.md §9.5; Codex MRI-1/2 P2-4). For a
// capture window the source is re-counted in SQL, without rules.js, mask.js or extract.js (nothing here requires
// them), and compared with what the extract built (the dry run's memory store, or the stored rows):
//   cells     per system x device day x metric x dim, for EVERY non-severity metric: pmr.trace by <I|S>|<subsystem>,
//             and the named metrics through RULES_SQL, an independent wording of the rule order on the raw line
//             (first match wins, as rules.js). Every key either side holds is compared; a stored metric that verify
//             does not know is a difference.
//   severity  per capture group x event type x closed subsystem: the in-range E / W / F rows = the severity facts
//             of that type (E -> pmr.error, W -> pmr.warning, F -> pmr.fatal) + the extract's E / W / F skips
//             (captures.skipped.ewf), and no source row holds two severity facts.
// NOT verified here, by design (reported as `unverified`): which family a severity fact carries within its
// subsystem (that needs the mask; rules.test.js and the mapping evidence cover it). RULES_SQL approximates the
// mask where a rule's word sits after a patient keyword, inside quotes or past 120 characters: such a line would
// show as a difference, never pass silently.
// Shared with the extract on purpose: the subsystem allow-list (reviewed data, not logic). The facts range is
// pinned here, independently of extract.js (test: verify.test.js).
// Output: counts, system ids, metric keys and closed dims only.
const SUBSYSTEMS = require("./allow_subsystems");

const HISTORY_START = "2026-07-01"; // migration 013's first facts partition
const PART_END = "2029-01-01";      // the end of 013's partitions

const G = (col) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const NORM = "lower(regexp_replace(regexp_replace(coalesce(subsystem, ''), '(_win_cs)?\\.exe$', '', 'i'), '_prserver$', '', 'i'))";
const SUB = `CASE WHEN ${NORM} = ANY($4::text[]) THEN ${NORM} ELSE 'other' END`;
const ET = "btrim(event_type, E' \\t\\r\\n')";
const EWF_ROW = `${ET} IN ('E', 'W', 'F')`;
const RANGE = `row_type = 'D' AND host_date IS NOT NULL AND host_time IS NOT NULL
               AND host_date >= '${HISTORY_START}'::date AND host_date < '${PART_END}'::date`;
const WIN = "capture_datetime >= $1::timestamptz AND capture_datetime < $2::timestamptz AND ($3::text IS NULL OR system_id = $3)";
const HEAD = "^\\s*(MRLog\\(data\\):\\s*)?";
// The scanner log's unpaired quote characters (a cut value) don't separate words: the rule predicates read the
// message with " “ ” « » deleted. Paired quotes around a rule's word remain an approximation (a difference).
const MSG = "translate(message, '\"\u201c\u201d\u00ab\u00bb', '')";
const PAYLOAD = "substr(message, strpos(message, ']:') + 2)";
const NUM = "(-?\\d+(?:\\.\\d+)?)";
const TEMP4 = `'^\\s*${NUM}\\s*deg\\s+${NUM}\\s*deg\\s+${NUM}\\s*deg\\s+${NUM}\\s*deg\\s*$'`;
const LOAD3 = `'^\\s*${NUM}\\s*%\\s*${NUM}\\s*%\\s*${NUM}\\s*%\\s*$'`;
const HEXTOK = "(0x[0-9A-Fa-f]+|[0-9]*[A-Fa-f][0-9A-Fa-f]*[0-9][0-9A-Fa-f]*|[0-9]+[A-Fa-f][0-9A-Fa-f]*)";

// The rule order of codes plan §4, on the raw line: [id, predicate, metric | null, dim, value shape | undefined].
// A metric of null: the rule takes the line and keeps no named fact (severity, trace or a skip).
const RULES_SQL = [
  ["continuation", `${MSG} ~ '${HEAD}>'`, null],
  ["dicom_dump", `(${MSG} ~ '${HEAD}(${HEXTOK}\\s+${HEXTOK}\\s|\\{|\\}|-?\\d+(\\.\\d+)?\\s*$)' OR message ~ '${HEAD}("[^"]*"|''[^'']*'')\\s*$')`, null],
  ["ignore", `((${ET} = 'W' AND ${MSG} ~ '^\\s*MAOBJSY_M\\(get_resp_samples\\):\\s+could not get any RESP samples')
      OR (${NORM} = 'alertservice' AND ${MSG} ~ 'The root element is missing')
      OR ${MSG} ~ '^\\s*Philips Support Connect\\(Logs\\)'
      OR ${MSG} ~ '^\\s*IPIPCMSG_get_string:\\s+string buffer is too small'
      OR ${MSG} ~ '^\\s*Options\\(events\\):\\s+Options::SetOptions Warning:\\s+Input SW option vector empty'
      OR ${MSG} ~ '^\\s*AIBo\\(H_PCSW_AIBO_EVENT_HANDLER_AM\\):\\s+(Pressed|Released)\\s+AM Button')`, null],
  ["vx_console", `${MSG} ~ '^\\s*VXWORKS\\(CONSOLE\\)'`, null],
  ["mpex_suspended", `${MSG} ~ '^\\s*SUSPEND_MONITOR\\(DUMP\\):\\s+=+\\s+Task\\s+\\S+\\s+\\(0x[0-9A-Fa-f]+\\)\\s+is suspended'`, "pmr.spectrometer", "task_suspended"],
  ["mpex_dump", `${MSG} ~ '^\\s*SUSPEND_MONITOR\\(DUMP\\)'`, null],
  ["vx_exception", `${MSG} ~ '^\\s*VXWORKS\\(EXCEPTION\\)' AND ${EWF_ROW}`, "pmr.spectrometer", "exception"],
  ["das_hw_error", `${MSG} ~ '^\\s*DAS\\(Device\\):\\s.*Hardware\\s+Error'`, "pmr.hw", "das_hw_error"],
  ["fek_powered_down", `${MSG} ~ 'while\\s+FEK\\s+is\\s+powered\\s+down'`, "pmr.hw", "fek_powered_down"],
  ["receivers_not_warm", `${MSG} ~ 'connected\\s+receivers\\s+NOT\\s+WARMED\\s+UP'`, "pmr.coil", "receivers_not_warmed_up"],
  ["physio_battery", `${MSG} ~* '(battery\\s+state\\s+is\\s+low|battery\\s+(low|empty))'`, "pmr.physio", "battery_low"],
  ["dicom_worklist", `${EWF_ROW} AND ${MSG} ~* 'worklist'`, "pmr.connectivity", "worklist"],
  ["dicom_export", `${EWF_ROW} AND ${MSG} ~ 'DICOM\\s+:\\s+(ExportConver|FormatConver|Imageprocessor)'`, "pmr.connectivity", "dicom_export"],
  ["dicom_other", `${EWF_ROW} AND ${MSG} ~ '\\m(DICOM|Dicom)\\M.*\\m(fail|Fail|error|Error|reject|Reject|abort|Abort|timeout|Timeout)'`, "pmr.connectivity", "dicom_other"],
  ["ewf", EWF_ROW, null],
  ["scan_acq", `${NORM} = 'oc-scan-engine' AND ${MSG} ~ '^\\s*SingleScan\\s+ChangesState\\s+from\\s+Measuring\\s+to\\s+AcqCompleted'`, "pmr.scan", ""],
  ["scan_aborted", `${NORM} = 'oc-scan-engine' AND ${MSG} ~ '^\\s*SingleScan\\s+ChangesState\\s+from\\s+\\w+\\s+to\\s+(AcqAborted|Aborted)\\M'`, "pmr.scan_aborted", ""],
  ["image_produced", `${NORM} = 'recon' AND ${MSG} ~ '^\\s*\\[\\s*\\d+\\]\\s+\\d+:\\d+:\\d+\\s+Image\\s+produced:\\s'`, "pmr.image", ""],
  ["grad_temp", `${NORM} = 'oc-scan-engine' AND ${MSG} ~ '^\\s*\\*?\\s*hotspot\\s+max\\s+temps\\[\\s*\\d+\\]:\\s'`, "pmr.gradient_temp", "hotspot", TEMP4],
  ["grad_load", `${NORM} = 'oc-scan-engine' AND ${MSG} ~ '^\\s*max\\s+loads\\[\\s*\\d+\\]:\\s'`, "pmr.gradient_load", "max", LOAD3],
];
const NAMED = RULES_SQL.map(([id, , metric, dim, shape], k) => ({ id, k, metric, dim, shape })).filter((r) => r.metric);
// A named fact needs its own rule's predicate, so rows matching none of them can't hold one (the WHERE).
const ANY_NAMED = NAMED.map((r) => `(${RULES_SQL[r.k][1]})`).join("\n      OR ");
const FIRST = `CASE ${RULES_SQL.map(([, p], k) => `WHEN ${p} THEN ${k}`).join("\n      ")} ELSE -1 END`;
const VALUE = (shape) => `(SELECT greatest(m[1]::float, m[2]::float, m[3]::float, m[4]::float) FROM regexp_match(${PAYLOAD}, ${shape}) AS m)`;

const NAMED_SQL = `
  WITH x AS (
    SELECT system_id, host_date::text AS day, ${FIRST} AS k, message, subsystem, event_type
    FROM log.philips_mri_logcurrent
    WHERE ${WIN} AND ${RANGE} AND (${ANY_NAMED})
  )
  SELECT system_id, day,
    ${NAMED.map((r) => (r.shape
    ? `count(*) FILTER (WHERE k = ${r.k} AND ${PAYLOAD} ~ ${r.shape}) AS n${r.k}, max(${VALUE(r.shape)}) FILTER (WHERE k = ${r.k}) AS m${r.k}`
    : `count(*) FILTER (WHERE k = ${r.k}) AS n${r.k}`)).join(",\n    ")}
  FROM x GROUP BY 1, 2`;
const TRACE_SQL = `
  SELECT system_id, host_date::text AS day, ${ET} AS et, ${SUB} AS sub, count(*)::bigint AS n
  FROM log.philips_mri_logcurrent WHERE ${WIN} AND ${RANGE} AND ${ET} IN ('I', 'S')
  GROUP BY 1, 2, 3, 4`;
const EWF_SQL = `
  SELECT system_id, ${G("capture_datetime")} AS g, ${ET} AS et, ${SUB} AS sub, count(*)::bigint AS n
  FROM log.philips_mri_logcurrent WHERE ${WIN} AND ${RANGE} AND ${EWF_ROW}
  GROUP BY 1, 2, 3, 4`;

const SEV_ET = Object.freeze({ "pmr.error": "E", "pmr.warning": "W", "pmr.fatal": "F" });
const isSev = (m) => Object.prototype.hasOwnProperty.call(SEV_ET, m);
const KNOWN = new Set(["pmr.trace", ...NAMED.map((r) => r.metric)]);

// -> { cells: Map 'system|day|metric|dim' -> { n, max }, ewf: Map 'system|g|et|sub' -> n }
async function expected(c, { from, to, system = null }) {
  const p = [from, to, system, [...SUBSYSTEMS]];
  const cells = new Map();
  const put = (k, n, max = null) => { if (Number(n) > 0) cells.set(k, { n: Number(n), max: max === null || max === undefined ? null : Number(max) }); };
  for (const r of await c.any(NAMED_SQL, p)) for (const x of NAMED) put(`${r.system_id}|${r.day}|${x.metric}|${x.dim}`, r[`n${x.k}`], x.shape ? r[`m${x.k}`] : null);
  for (const r of await c.any(TRACE_SQL, p)) put(`${r.system_id}|${r.day}|pmr.trace|${r.et}|${r.sub}`, r.n);
  const ewf = new Map((await c.any(EWF_SQL, p)).map((r) => [`${r.system_id}|${r.g}|${r.et}|${r.sub}`, Number(r.n)]));
  return { cells, ewf };
}

// got: Map 'system|day|metric|dim' -> { n, max } (the extract's); want: expected().cells. Every key of both sides:
// severity keys go to the severity check (their family split counted as unverified), a metric verify does not know
// is a difference.
function compare(got, want) {
  const diffs = [];
  const unverified = { severity_family_facts: 0 };
  const keys = new Set(want.keys());
  for (const [k, v] of got) {
    const m = k.split("|")[2];
    if (isSev(m)) { unverified.severity_family_facts += v.n; continue; }
    if (!KNOWN.has(m)) { diffs.push({ key: k, extract: v, sql: null, why: "metric not verified" }); continue; }
    keys.add(k);
  }
  for (const k of [...keys].sort()) {
    const a = got.get(k) || { n: 0, max: null };
    const b = want.get(k) || { n: 0, max: null };
    const same_max = a.max === b.max || (a.max !== null && b.max !== null && Math.abs(a.max - b.max) < 1e-9);
    if (a.n !== b.n || !same_max) diffs.push({ key: k, extract: a, sql: b });
  }
  return { cells: keys.size, diffs, unverified };
}

// The extract side of the severity check, from facts [{ system_id, source_capture_datetime, source_id, metric_key, dim }]
// and captures [{ system_id, capture_datetime, skipped: { ewf: { 'E|sub': n } } }].
// -> { cells: Map 'system|g|et|sub' -> n, multi: [source keys with 2+ severity facts] }
function severity_side(facts, captures) {
  const cells = new Map();
  const per_source = new Map();
  const add = (k, n) => cells.set(k, (cells.get(k) || 0) + n);
  for (const f of facts) {
    if (!isSev(f.metric_key)) continue;
    add(`${f.system_id}|${f.source_capture_datetime}|${SEV_ET[f.metric_key]}|${f.dim.split("|", 1)[0]}`, 1);
    const s = `${f.system_id}|${f.source_capture_datetime}|${f.source_id}`;
    per_source.set(s, (per_source.get(s) || 0) + 1);
  }
  for (const c of captures) for (const [k, n] of Object.entries((c.skipped && c.skipped.ewf) || {})) add(`${c.system_id}|${c.capture_datetime}|${k}`, Number(n));
  return { cells, multi: [...per_source].filter(([, n]) => n > 1).map(([k]) => k) };
}

// got: severity_side(); want: expected().ewf; groups: the number of capture groups compared.
function severity(got, want, groups) {
  const diffs = [];
  for (const k of [...new Set([...got.cells.keys(), ...want.keys()])].sort()) {
    const a = got.cells.get(k) || 0, b = want.get(k) || 0;
    if (a !== b) diffs.push({ key: k, extract: a, sql: b });
  }
  for (const s of got.multi) diffs.push({ key: s, why: "a source row with 2+ severity facts" });
  return { groups, cells: got.cells.size, diffs };
}

// The stored side for a capture window: cells from facts + tallies; severity from facts + captures.
async function stored(c, { from, to, system = null }) {
  const p = [from, to, system];
  const W = "WHERE source_capture_datetime >= $1::timestamptz AND source_capture_datetime < $2::timestamptz AND ($3::text IS NULL OR system_id = $3)";
  const cells = new Map();
  const add = (k, n, max) => { const x = cells.get(k) || { n: 0, max: null }; x.n += Number(n); if (max !== null) x.max = x.max === null ? Number(max) : Math.max(x.max, Number(max)); cells.set(k, x); };
  for (const r of await c.any(`SELECT system_id, host_local::date::text AS day, metric_key, dim, count(*)::bigint AS n, max(value_num) AS max
                               FROM insight.philips_mri_facts ${W} GROUP BY 1, 2, 3, 4`, p)) add(`${r.system_id}|${r.day}|${r.metric_key}|${r.dim}`, r.n, r.max);
  for (const r of await c.any(`SELECT system_id, local_day::text AS day, metric_key, dim, sum(n)::bigint AS n FROM insight.philips_mri_tallies
                               WHERE capture_datetime >= $1::timestamptz AND capture_datetime < $2::timestamptz AND ($3::text IS NULL OR system_id = $3)
                               GROUP BY 1, 2, 3, 4`, p)) add(`${r.system_id}|${r.day}|${r.metric_key}|${r.dim}`, r.n, null);
  const captures = await c.any(`SELECT system_id, ${G("capture_datetime")} AS capture_datetime, skipped FROM insight.philips_mri_captures
    WHERE capture_datetime >= $1::timestamptz AND capture_datetime < $2::timestamptz AND ($3::text IS NULL OR system_id = $3)`, p);
  const sev = await c.any(`SELECT system_id, ${G("source_capture_datetime")} AS source_capture_datetime, source_id::text AS source_id, metric_key, dim
    FROM insight.philips_mri_facts ${W} AND metric_key IN ('pmr.error', 'pmr.warning', 'pmr.fatal')`, p);
  return { cells, groups: captures.length, severity: severity_side(sev, captures) };
}

// The dry run's side, from its memory store.
const dry_severity = (groups) => severity_side(groups.flatMap((b) => b.facts), groups.map((b) => b.capture));

// The exit status of a comparison (Codex MRI-1/2 P2-5): clean only when both checks have no difference.
const clean = (r) => r.cells.n_diffs === 0 && r.severity.n_diffs === 0;

module.exports = {
  expected, compare, severity_side, severity, stored, dry_severity, clean,
  RULES_SQL, NAMED, NAMED_SQL, TRACE_SQL, EWF_SQL, HISTORY_START, PART_END, KNOWN, SEV_ET,
};
