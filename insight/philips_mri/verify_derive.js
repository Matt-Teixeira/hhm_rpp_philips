"use strict";
// Checks of the Philips MRI derive (PLAN-PHILIPS-MRI-INSIGHTS.md §10.4; as Philips CV verify_derive.js). Read-only;
// works on committed rows (derive-verify) or on a rehearsal's uncommitted ones (the same transaction).
//   A  daily = an independent SQL over facts, tallies and magnet facts (window functions and a separate percentile
//      per source, not derive.js's UNION of array_agg), every column, both directions (multisets; floats to 6 places)
//   B  families = SQL straight over the severity facts (not the daily rows): n, systems, first / last seen; label
//      and label_reviewed from the reviewed map, else the bare family
//   C  the leak check: every daily dim inside its closed vocabulary (severity: the family allow-list or
//      <subsystem>|other; trace: I|S x allowed subsystem or other; the fixed DIMS; RMMU event names; STT keys or
//      other); every family label reviewed or exactly the bare family
//   D  capabilities (derived_sql.js) = a JS computation from the daily rows
const { LABELS } = require("./labels_reviewed");
const { DIMS, SEVERITY } = require("./rules");
const FAMILIES = require("./allow_families");
const SUBSYSTEMS = require("./allow_subsystems");
const STT_KEYS = require("./stt_keys");
const { RMMU_EVENTS } = require("./magnet");
const { CAPABILITIES_SQL } = require("./derived_sql");
const { GAUGES } = require("./derive");

const TS = (c) => `to_char(${c}, 'YYYY-MM-DD"T"HH24:MI:SS.US')`;
const F6 = (c) => `round((${c})::numeric, 6)::text`;
const q = (xs) => xs.map((x) => `'${x}'`).join(", ");

// ---------------------------------------------------------------- pure

const canon = (r) => JSON.stringify(Object.keys(r).sort().map((k) => [k, r[k] instanceof Date ? r[k].toISOString() : r[k]]));
function same_rows(a, b) {
  const m = new Map();
  for (const r of a) { const k = canon(r); m.set(k, (m.get(k) || 0) + 1); }
  for (const r of b) { const k = canon(r); m.set(k, (m.get(k) || 0) - 1); }
  let diffs = 0;
  const sample = [];
  for (const [k, n] of m) if (n) { diffs += Math.abs(n); if (sample.length < 5) sample.push({ row: JSON.parse(k), side: n > 0 ? "first" : "second" }); }
  return { rows: a.length, diffs, sample };
}

const RMMU_NAMES = new Set(Object.values(RMMU_EVENTS));
// metric, dim -> inside the closed vocabulary?
function dim_ok(metric, dim) {
  if (SEVERITY.has(metric)) {
    if (FAMILIES.has(dim)) return true;
    const [sub, rest] = [dim.slice(0, dim.indexOf("|")), dim.slice(dim.indexOf("|") + 1)];
    return dim.includes("|") && rest === "other" && (sub === "other" || SUBSYSTEMS.has(sub));
  }
  if (metric === "pmr.trace") {
    const m = /^([IS])\|(.+)$/.exec(dim);
    return !!m && (m[2] === "other" || SUBSYSTEMS.has(m[2]));
  }
  if (metric === "pmr.magnet_event") return RMMU_NAMES.has(dim);
  if (metric === "pmr.magnet_selftest") return dim === "other" || STT_KEYS.has(dim);
  return !!DIMS[metric] && DIMS[metric].includes(dim);
}

function label_ok(f, labels = LABELS) {
  if (labels.has(f.dim_key)) return f.label_reviewed === true && f.label === labels.get(f.dim_key);
  return f.label_reviewed === false && f.label === f.dim_key.slice(f.dim_key.indexOf("|") + 1);
}

// daily rows -> capabilities rows (as CAPABILITIES_SQL)
function capabilities_js(daily) {
  const by = new Map();
  for (const r of daily) {
    const k = `${r.system_id}|${r.metric_key}`;
    let c = by.get(k);
    if (!c) by.set(k, (c = { system_id: r.system_id, metric_key: r.metric_key, days: new Set(), n: 0 }));
    c.days.add(r.local_day); c.n += Number(r.n);
  }
  return [...by.values()].map((c) => {
    const d = [...c.days].sort();
    return { system_id: c.system_id, metric_key: c.metric_key, first_day: d[0], last_day: d[d.length - 1], days: d.length, n: String(c.n) };
  });
}

// ---------------------------------------------------------------- SQL

const DAILY_STORED_SQL = `
  SELECT system_id, local_day::text AS local_day, metric_key, dim, n::text AS n, ${F6("value_sum")} AS value_sum, ${F6("value_min")} AS value_min,
         ${F6("value_max")} AS value_max, ${F6("value_p95")} AS value_p95, ${F6("value_last")} AS value_last, ${TS("first_at")} AS first_at, ${TS("last_at")} AS last_at
  FROM insight.philips_mri_daily`;

// Independent: per source, the day's last value by a window (row_number), the percentile in its own sub-select.
const DAILY_EXPECTED_SQL = `
  WITH f AS (
    SELECT system_id, host_local::date AS local_day, metric_key, dim, value_num, host_local,
           row_number() OVER (PARTITION BY system_id, host_local::date, metric_key, dim ORDER BY host_local DESC, source_capture_datetime DESC, source_id DESC) AS rn
    FROM insight.philips_mri_facts),
  fa AS (
    SELECT system_id, local_day, metric_key, dim, count(*) AS n, sum(value_num) AS s, min(value_num) AS lo, max(value_num) AS hi,
           max(value_num) FILTER (WHERE rn = 1) AS last_v, bool_or(rn = 1 AND value_num IS NOT NULL) AS has_last,
           min(host_local) AS a, max(host_local) AS b
    FROM f GROUP BY 1, 2, 3, 4),
  fp AS (
    SELECT system_id, host_local::date AS local_day, metric_key, dim, percentile_cont(0.95) WITHIN GROUP (ORDER BY value_num) AS p95
    FROM insight.philips_mri_facts WHERE metric_key IN (${q(GAUGES)}) GROUP BY 1, 2, 3, 4),
  m AS (
    SELECT system_id, host_local::date AS local_day, metric_key, dim, value_num, host_local,
           row_number() OVER (PARTITION BY system_id, host_local::date, metric_key, dim ORDER BY host_local DESC, event_hash DESC) AS rn
    FROM insight.philips_mri_magnet_facts)
  SELECT fa.system_id, fa.local_day::text AS local_day, fa.metric_key, fa.dim, fa.n::text AS n, ${F6("fa.s")} AS value_sum, ${F6("fa.lo")} AS value_min,
         ${F6("fa.hi")} AS value_max, ${F6("fp.p95")} AS value_p95, ${F6("CASE WHEN fa.has_last THEN fa.last_v END")} AS value_last, ${TS("fa.a")} AS first_at, ${TS("fa.b")} AS last_at
  FROM fa LEFT JOIN fp USING (system_id, local_day, metric_key, dim)
  UNION ALL
  SELECT system_id, local_day::text, metric_key, dim, sum(n)::text, NULL, NULL, NULL, NULL, NULL, NULL, NULL
  FROM insight.philips_mri_tallies GROUP BY system_id, local_day, metric_key, dim
  UNION ALL
  SELECT system_id, local_day::text, metric_key, dim, count(*)::text, ${F6("sum(value_num)")}, ${F6("min(value_num)")}, ${F6("max(value_num)")}, NULL,
         ${F6("max(value_num) FILTER (WHERE rn = 1)")}, ${TS("min(host_local)")}, ${TS("max(host_local)")}
  FROM m GROUP BY system_id, local_day, metric_key, dim`;

const FAMILIES_STORED_SQL = `
  SELECT dim_key, label, label_reviewed, n::text AS n, systems, ${TS("first_seen")} AS first_seen, ${TS("last_seen")} AS last_seen FROM insight.philips_mri_families`;
const FAMILIES_EXPECTED_SQL = `
  SELECT dim AS dim_key, count(*)::text AS n, count(DISTINCT system_id)::int AS systems, ${TS("min(host_local)")} AS first_seen, ${TS("max(host_local)")} AS last_seen
  FROM insight.philips_mri_facts WHERE metric_key IN ('pmr.error', 'pmr.warning', 'pmr.fatal') GROUP BY 1`;

// ---------------------------------------------------------------- run

async function verify_derive(t) {
  const stored = await t.any(DAILY_STORED_SQL);
  const A = same_rows(stored, await t.any(DAILY_EXPECTED_SQL));
  const fam = await t.any(FAMILIES_STORED_SQL);
  const famx = (await t.any(FAMILIES_EXPECTED_SQL)).map((r) => {
    const reviewed = LABELS.has(r.dim_key);
    return { ...r, label: reviewed ? LABELS.get(r.dim_key) : r.dim_key.slice(r.dim_key.indexOf("|") + 1), label_reviewed: reviewed };
  });
  const B = same_rows(fam, famx);
  const bad_dims = stored.filter((r) => !dim_ok(r.metric_key, r.dim));
  const bad_labels = fam.filter((f) => !label_ok(f));
  const C = { daily_dims_outside: bad_dims.length, sample: bad_dims.slice(0, 5).map((r) => ({ metric_key: r.metric_key, dim: r.dim })), labels_outside: bad_labels.length };
  const caps = (await t.any(CAPABILITIES_SQL, [null])).map((r) => ({ ...r, n: String(r.n) }));
  const D = same_rows(caps, capabilities_js(stored));
  return { daily: A, families: B, leak: C, capabilities: D, clean: A.diffs === 0 && B.diffs === 0 && !bad_dims.length && !bad_labels.length && D.diffs === 0 };
}

module.exports = { verify_derive, same_rows, dim_ok, label_ok, capabilities_js, DAILY_STORED_SQL, DAILY_EXPECTED_SQL, FAMILIES_STORED_SQL, FAMILIES_EXPECTED_SQL };
