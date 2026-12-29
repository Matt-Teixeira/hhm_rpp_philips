"use strict";
// Philips MRI extract: independent verification (PLAN-PHILIPS-MRI-INSIGHTS.md §9.5; Codex MRI-1/2 P2-4). For a
// capture window the source is re-counted in SQL, without rules.js, mask.js or extract.js (nothing here requires
// them), and compared with what the extract built (the dry run's memory store, or the stored rows):
//   cells     per system x device day x metric x dim, for EVERY non-severity metric: pmr.trace by <I|S>|<subsystem>,
//             and the named metrics through RULES_SQL, an independent wording of the rule order on the raw line
//             (first match wins, as rules.js). Every key either side holds is compared; a stored metric that verify
//             does not know is a difference.
//   severity  per SOURCE ROW (Codex MRI round 2 P2-6): the SQL decides which in-range E / W / F rows hold a severity
//             fact (their first rule is not one of NO_SEVERITY) and of which type and closed subsystem, on which device
//             day; the extract's severity facts must be exactly those rows, one fact each. It used to compare counts
//             with the extract's own skip counts added in, so a fact removed with its skip count raised, or a fact on
//             another source row, passed. The skip counts are no longer trusted.
// NOT verified here, by design (reported as `unverified`): which family a severity fact carries within its
// subsystem (that needs the mask; rules.test.js and the mapping evidence cover it). RULES_SQL approximates the
// mask where a rule's word sits after a patient keyword, inside quotes or past 120 characters: such a line would
// show as a difference, never pass silently.
// Shared with the extract on purpose: the subsystem allow-list (reviewed data, not logic). The facts range is
// pinned here, independently of extract.js (test: verify.test.js). Reports go through vocab.js redaction (output
// only: what a difference prints, never what is compared).
// Output: counts, system ids, metric keys, closed dims, capture times and source ids only.
const SUBSYSTEMS = require("./allow_subsystems");
const { redact_cell_key, safe_system, safe_capture, safe_source_id, cell_key, cell_parts } = require("./vocab");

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
// The rules that take an E / W / F row WITHOUT a severity fact (codes plan §4: wrapped lines, dumps, the ignore list,
// console echo, crash-dump lines). Every other rule an E / W / F row can reach keeps one (named facts are counted as
// E / W / F too, and 'ewf' takes the rest).
const NO_SEVERITY = Object.freeze(new Set(["continuation", "dicom_dump", "ignore", "vx_console", "mpex_dump"]));
const SEV_KS = RULES_SQL.map(([id], k) => [id, k]).filter(([id], k) => k <= RULES_SQL.findIndex(([x]) => x === "ewf") && !NO_SEVERITY.has(id)).map(([, k]) => k);
// One row per source row that must hold a severity fact: its group, id, device day, metric and closed subsystem.
const SEV_MEMBERS_SQL = `
  SELECT system_id, ${G("capture_datetime")} AS g, id::text AS source_id, host_date::text AS day,
         CASE ${ET} WHEN 'E' THEN 'pmr.error' WHEN 'W' THEN 'pmr.warning' ELSE 'pmr.fatal' END AS metric, ${SUB} AS sub
  FROM log.philips_mri_logcurrent WHERE ${WIN} AND ${RANGE} AND ${EWF_ROW} AND (${FIRST}) IN (${SEV_KS.join(", ")})`;
// The stored side, compared in the database (a window can hold millions of rows): every source row on either side,
// with what is wrong. Only ids, capture times and fixed words leave the database.
const SEV_STORED_SQL = `
  WITH want AS (${SEV_MEMBERS_SQL}),
  got AS (
    SELECT system_id, ${G("source_capture_datetime")} AS g, source_id::text AS source_id, count(*) AS n,
           min(metric_key || '|' || split_part(dim, '|', 1) || '|' || host_local::date::text) AS v
    FROM insight.philips_mri_facts
    WHERE source_capture_datetime >= $1::timestamptz AND source_capture_datetime < $2::timestamptz AND ($3::text IS NULL OR system_id = $3)
      AND metric_key IN ('pmr.error', 'pmr.warning', 'pmr.fatal')
    GROUP BY 1, 2, 3),
  j AS (
    SELECT coalesce(w.system_id, x.system_id) AS system_id, coalesce(w.g, x.g) AS g, coalesce(w.source_id, x.source_id) AS source_id,
           CASE WHEN x.source_id IS NULL THEN 'missing' WHEN w.source_id IS NULL THEN 'unexpected' WHEN x.n > 1 THEN 'two or more'
                WHEN w.metric || '|' || w.sub || '|' || w.day <> x.v THEN 'differs' END AS why
    FROM want w FULL JOIN got x ON x.system_id = w.system_id AND x.g = w.g AND x.source_id = w.source_id)
  SELECT (SELECT count(*) FROM j)::bigint AS compared, (SELECT count(*) FROM j WHERE why IS NOT NULL)::bigint AS n_diffs,
         coalesce((SELECT json_agg(d) FROM (SELECT system_id, g, source_id, why FROM j WHERE why IS NOT NULL ORDER BY 1, 2, 3 LIMIT 30) d), '[]'::json) AS sample`;

const SEV_ET = Object.freeze({ "pmr.error": "E", "pmr.warning": "W", "pmr.fatal": "F" });
const isSev = (m) => Object.prototype.hasOwnProperty.call(SEV_ET, m);
const KNOWN = new Set(["pmr.trace", ...NAMED.map((r) => r.metric)]);

// -> { cells: Map cell_key(system, day, metric, dim) -> { n, max }, members: [SEV_MEMBERS_SQL rows] (only with members: true, the
// dry run; the stored check compares in SQL) }
async function expected(c, { from, to, system = null, members = false }) {
  const p = [from, to, system, [...SUBSYSTEMS]];
  const cells = new Map();
  const put = (k, n, max = null) => { if (Number(n) > 0) cells.set(k, { n: Number(n), max: max === null || max === undefined ? null : Number(max) }); };
  for (const r of await c.any(NAMED_SQL, p)) for (const x of NAMED) put(cell_key(r.system_id, r.day, x.metric, x.dim), r[`n${x.k}`], x.shape ? r[`m${x.k}`] : null);
  for (const r of await c.any(TRACE_SQL, p)) put(cell_key(r.system_id, r.day, "pmr.trace", `${r.et}|${r.sub}`), r.n);
  return { cells, members: members ? await c.any(SEV_MEMBERS_SQL, p) : null };
}

// got: Map cell_key(system, day, metric, dim) -> { n, max } (the extract's); want: expected().cells. Every key of both
// sides: severity keys go to the severity check (their family split counted as unverified), a metric verify does not
// know is a difference. The metric is the tuple's own (Codex MRI round 4 P2-2). Keys in the report are redacted.
function compare(got, want) {
  const diffs = [];
  const unverified = { severity_family_facts: 0 };
  const keys = new Set(want.keys());
  for (const [k, v] of got) {
    const m = cell_parts(k)[2];
    if (isSev(m)) { unverified.severity_family_facts += v.n; continue; }
    if (!KNOWN.has(m)) { diffs.push({ key: redact_cell_key(k), extract: v, sql: null, why: "metric not verified" }); continue; }
    keys.add(k);
  }
  for (const k of [...keys].sort()) {
    const a = got.get(k) || { n: 0, max: null };
    const b = want.get(k) || { n: 0, max: null };
    const same_max = a.max === b.max || (a.max !== null && b.max !== null && Math.abs(a.max - b.max) < 1e-9);
    if (a.n !== b.n || !same_max) diffs.push({ key: redact_cell_key(k), extract: a, sql: b });
  }
  return { cells: keys.size, diffs, unverified };
}

// The severity check in memory (the dry run). facts: the extract's [{ system_id, source_capture_datetime, source_id,
// metric_key, dim, host_local }]; want: SEV_MEMBERS_SQL rows. -> { compared, diffs: [{ system_id, g, source_id, why }] }
function severity_members(facts, want, limit = 30) {
  const got = new Map();
  for (const f of facts) {
    if (!isSev(f.metric_key)) continue;
    // tuple keys (Codex MRI round 3 P2-1): a '|' inside a stored system id used to shift the fields of a split key,
    // so its tail was printed as the capture time
    const k = JSON.stringify([f.system_id, f.source_capture_datetime, String(f.source_id)]);
    const v = `${f.metric_key}|${String(f.dim).split("|", 1)[0]}|${String(f.host_local).slice(0, 10)}`;
    const x = got.get(k);
    if (x) x.n++; else got.set(k, { n: 1, v });
  }
  const w = new Map(want.map((r) => [JSON.stringify([r.system_id, r.g, String(r.source_id)]), `${r.metric}|${r.sub}|${r.day}`]));
  const diffs = [];
  let n_diffs = 0;
  const keys = [...new Set([...got.keys(), ...w.keys()])].sort();
  for (const k of keys) {
    const a = got.get(k), b = w.get(k);
    const why = !a ? "missing" : b === undefined ? "unexpected" : a.n > 1 ? "two or more" : a.v !== b ? "differs" : null;
    if (!why) continue;
    n_diffs++;
    if (diffs.length < limit) { const [system_id, g, source_id] = JSON.parse(k); diffs.push({ system_id: safe_system(system_id), g: safe_capture(g), source_id: safe_source_id(source_id), why }); }
  }
  return { compared: keys.length, n_diffs, diffs };
}

// The stored side for a capture window: cells from facts + tallies; severity compared in SQL.
async function stored(c, { from, to, system = null }) {
  const p = [from, to, system];
  const W = "WHERE source_capture_datetime >= $1::timestamptz AND source_capture_datetime < $2::timestamptz AND ($3::text IS NULL OR system_id = $3)";
  const cells = new Map();
  const add = (k, n, max) => { const x = cells.get(k) || { n: 0, max: null }; x.n += Number(n); if (max !== null) x.max = x.max === null ? Number(max) : Math.max(x.max, Number(max)); cells.set(k, x); };
  for (const r of await c.any(`SELECT system_id, host_local::date::text AS day, metric_key, dim, count(*)::bigint AS n, max(value_num) AS max
                               FROM insight.philips_mri_facts ${W} GROUP BY 1, 2, 3, 4`, p)) add(cell_key(r.system_id, r.day, r.metric_key, r.dim), r.n, r.max);
  for (const r of await c.any(`SELECT system_id, local_day::text AS day, metric_key, dim, sum(n)::bigint AS n FROM insight.philips_mri_tallies
                               WHERE capture_datetime >= $1::timestamptz AND capture_datetime < $2::timestamptz AND ($3::text IS NULL OR system_id = $3)
                               GROUP BY 1, 2, 3, 4`, p)) add(cell_key(r.system_id, r.day, r.metric_key, r.dim), r.n, null);
  const g = await c.one(`SELECT count(*)::int AS n FROM insight.philips_mri_captures
    WHERE capture_datetime >= $1::timestamptz AND capture_datetime < $2::timestamptz AND ($3::text IS NULL OR system_id = $3)`, p);
  const sv = await c.one(SEV_STORED_SQL, [from, to, system, [...SUBSYSTEMS]]);
  const sample = (sv.sample || []).map((d) => ({ system_id: safe_system(d.system_id), g: safe_capture(d.g), source_id: safe_source_id(d.source_id), why: d.why }));
  return { cells, groups: g.n, severity: { compared: Number(sv.compared), n_diffs: Number(sv.n_diffs), diffs: sample } };
}

// The dry run's severity check, from its memory store.
const dry_severity = (groups, want) => severity_members(groups.flatMap((b) => b.facts), want);

// The exit status of a comparison (Codex MRI-1/2 P2-5): clean only when both checks have no difference.
const clean = (r) => r.cells.n_diffs === 0 && r.severity.n_diffs === 0;

module.exports = {
  expected, compare, severity_members, stored, dry_severity, clean,
  RULES_SQL, NAMED, NAMED_SQL, TRACE_SQL, SEV_MEMBERS_SQL, SEV_STORED_SQL, NO_SEVERITY, SEV_KS, HISTORY_START, PART_END, KNOWN, SEV_ET,
};
