"use strict";
// Checks of the Philips CV derive (PLAN-PHILIPS-CV-INSIGHTS.md §9.3). Read-only; works on committed rows
// (verify-derive) or on a rehearsal's uncommitted ones (the same transaction).
//   A  daily = an independent SQL over the facts (window functions, not derive.js's array_agg), every
//      column, both directions (multisets; sums compared to 6 decimals)
//   B  codes = SQL over the facts + the category map and reviewed labels as arrays: n (distinct events),
//      systems, first / last seen, error_type (mode, ties COLLATE "C"), category, group, label, reviewed
//   C  the leak check: every label is the reviewed one or exactly "<group> code <key>"; every daily dim is
//      inside its closed vocabulary (rules.js DIMS; META_DIM for sw_version)
//   D  each derived query (derived_sql.js) = an independent JS computation from spans / daily (multisets)
const { CODE_CATEGORY } = require("./code_categories");
const { LABELS } = require("./labels_reviewed");
const { GROUP, DIMS, META_DIM, META_CODE_KEY, RULE_VERSION } = require("./rules");
const { COVERAGE_SQL, CAPABILITIES_SQL, INVENTORY_SQL } = require("./derived_sql");

const TS = (c) => `to_char(${c}, 'YYYY-MM-DD"T"HH24:MI:SS')`;

// ---------------------------------------------------------------- pure

const canon = (r) => JSON.stringify(Object.keys(r).sort().map((k) => [k, r[k] instanceof Date ? r[k].toISOString() : r[k]]));
// Multisets: diffs = sum |count_a - count_b| per distinct row.
function same_rows(a, b) {
  const m = new Map();
  for (const r of a) { const k = canon(r); m.set(k, (m.get(k) || 0) + 1); }
  for (const r of b) { const k = canon(r); m.set(k, (m.get(k) || 0) - 1); }
  let diffs = 0;
  const sample = [];
  for (const [k, n] of m) if (n) { diffs += Math.abs(n); if (sample.length < 5) sample.push({ row: JSON.parse(k), side: n > 0 ? "sql" : "js" }); }
  return { rows: a.length, diffs, sample };
}

const sec = (t) => Date.parse(`${t}Z`) / 1000; // device wall clock as if UTC: differences only
const day_add = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

// spans: [{ system_id, lo, hi }] ('YYYY-MM-DDTHH:MM:SS'); days: philips_cv_days rows { system_id, local_day, n_*, frozen }.
function coverage_js(spans, days) {
  const per = new Map(); // system|day -> [[a, b]] seconds
  for (const s of spans) {
    for (let d = s.lo.slice(0, 10); d <= s.hi.slice(0, 10); d = day_add(d, 1)) {
      const a = Math.max(sec(s.lo), sec(`${d}T00:00:00`));
      const b = Math.min(sec(s.hi), sec(`${d}T23:59:59`));
      const k = `${s.system_id}|${d}`;
      if (!per.has(k)) per.set(k, []);
      per.get(k).push([a, b]);
    }
  }
  const cov = new Map();
  const range = new Map(); // system -> [first, last]
  for (const [k, iv] of per) {
    iv.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    const merged = [];
    for (const [a, b] of iv) {
      const last = merged[merged.length - 1];
      if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b); else merged.push([a, b]);
    }
    cov.set(k, { intervals: merged.length, covered: merged.reduce((n, [a, b]) => n + b - a + 1, 0) });
    const [s, d] = k.split("|");
    const r = range.get(s);
    range.set(s, r ? [d < r[0] ? d : r[0], d > r[1] ? d : r[1]] : [d, d]);
  }
  const dmap = new Map(days.map((x) => [`${x.system_id}|${x.local_day}`, x]));
  const max_hi = new Map();
  for (const s of spans) if (!max_hi.has(s.system_id) || s.hi > max_hi.get(s.system_id)) max_hi.set(s.system_id, s.hi);
  const out = [];
  for (const [s, [first, last]] of range) {
    for (let d = first; d <= last; d = day_add(d, 1)) {
      const ended = max_hi.get(s) >= `${day_add(d, 1)}T00:00:00`; // the device logged past the day (P2-3)
      const c = cov.get(`${s}|${d}`);
      const dy = dmap.get(`${s}|${d}`);
      out.push({ system_id: s, local_day: d, covered_seconds: c ? c.covered : 0, intervals: c ? c.intervals : 0,
        state: !c ? "no_data" : c.covered >= 86400 && ended ? "full" : "partial",
        n_exact: dy ? dy.n_exact : null, n_resolved: dy ? dy.n_resolved : null, n_added: dy ? dy.n_added : null,
        n_split: dy ? dy.n_split : null, n_edge: dy ? dy.n_edge : null, frozen: dy ? dy.frozen : false });
    }
  }
  return out;
}

// daily: [{ system_id, local_day, metric_key, n }]
function capabilities_js(daily) {
  const m = new Map();
  for (const r of daily) {
    const k = `${r.system_id}|${r.metric_key}`;
    let c = m.get(k);
    if (!c) m.set(k, (c = { system_id: r.system_id, metric_key: r.metric_key, first_day: r.local_day, last_day: r.local_day, days: new Set(), n: 0 }));
    if (r.local_day < c.first_day) c.first_day = r.local_day;
    if (r.local_day > c.last_day) c.last_day = r.local_day;
    c.days.add(r.local_day);
    c.n += Number(r.n);
  }
  return [...m.values()].map((c) => ({ ...c, days: c.days.size, n: String(c.n) }));
}

// inv: pcv.inventory daily rows [{ system_id, dim, first_at, last_at, n }]
function inventory_js(inv) {
  const m = new Map();
  for (const r of inv) {
    const i = r.dim.indexOf("=");
    const field = r.dim.slice(0, i);
    const value = r.dim.slice(i + 1);
    const k = `${r.system_id}|${field}|${value}`;
    let c = m.get(k);
    if (!c) m.set(k, (c = { system_id: r.system_id, field, value, first_seen: r.first_at, last_seen: r.last_at, n: 0 }));
    if (r.first_at < c.first_seen) c.first_seen = r.first_at;
    if (r.last_at > c.last_seen) c.last_seen = r.last_at;
    c.n += Number(r.n);
  }
  const rows = [...m.values()];
  // hardware: the field's last day (biplane); sw_version: the latest observation time (P2-2)
  const mark = (r) => (r.field === "sw_version" ? r.last_seen : r.last_seen.slice(0, 10));
  const latest = new Map();
  for (const r of rows) { const k = `${r.system_id}|${r.field}`; if (!latest.has(k) || mark(r) > latest.get(k)) latest.set(k, mark(r)); }
  return rows.map((r) => ({ ...r, n: String(r.n), current: mark(r) === latest.get(`${r.system_id}|${r.field}`) }));
}

// C: one stored code / daily dim -> null (fine) or the reason.
function label_problem(c) {
  if (LABELS.has(c.code_key)) return c.label === LABELS.get(c.code_key) && c.label_reviewed === true ? null : "reviewed label differs";
  return c.label === `${c.viewer_group} code ${c.code_key}` && c.label_reviewed === false ? null : "label not in the generic form";
}
function dim_problem(metric_key, dim) {
  if (metric_key === "pcv.inventory" && dim.startsWith("sw_version=")) return META_DIM.test(dim) ? null : "sw_version dim";
  const d = DIMS[metric_key];
  if (!d) return "unknown metric";
  return (typeof d === "function" ? d(dim) : d.has(dim)) ? null : "dim outside its vocabulary";
}

// ---------------------------------------------------------------- SQL

const A_SQL = `
  WITH f AS (
    SELECT system_id, host_local::date AS d, metric_key, dim, value_num, host_local,
           row_number() OVER (PARTITION BY system_id, host_local::date, metric_key, dim ORDER BY host_local DESC, occurrence DESC, event_hash DESC) AS rn
    FROM insight.philips_cv_facts),
  w AS (
    SELECT system_id, d, metric_key, dim, count(*) AS n, round(sum(value_num)::numeric, 6) AS s, min(value_num) AS mn, max(value_num) AS mx,
           max(value_num) FILTER (WHERE rn = 1) AS lst, min(host_local) AS fa, max(host_local) AS la
    FROM f GROUP BY 1, 2, 3, 4),
  g AS (
    SELECT system_id, local_day AS d, metric_key, dim, n, round(value_sum::numeric, 6) AS s, value_min AS mn, value_max AS mx, value_last AS lst,
           first_at AS fa, last_at AS la
    FROM insight.philips_cv_daily)
  SELECT (SELECT count(*) FROM w)::int AS cells,
         (SELECT count(*) FROM (SELECT * FROM w EXCEPT ALL SELECT * FROM g) x)::int AS missing,
         (SELECT count(*) FROM (SELECT * FROM g EXCEPT ALL SELECT * FROM w) y)::int AS extra`;

// $1 / $2: the category map (keys, categories); $3 / $4: GROUP (categories, groups); $5 / $6: reviewed labels.
const B_SQL = `
  WITH e AS (SELECT DISTINCT code_key, system_id, source_capture_datetime, source_id, host_local, error_type FROM insight.philips_cv_facts),
  et AS (
    SELECT DISTINCT ON (code_key) code_key, error_type FROM (
      SELECT code_key, error_type, count(*) AS k FROM e WHERE error_type IS NOT NULL GROUP BY 1, 2) z
    ORDER BY code_key, k DESC, error_type COLLATE "C"),
  agg AS (SELECT code_key, count(*) AS n, count(DISTINCT system_id) AS systems, min(host_local) AS fs, max(host_local) AS ls FROM e GROUP BY 1),
  cm AS (SELECT * FROM unnest($1::text[], $2::text[]) AS t(code_key, category)),
  gm AS (SELECT * FROM unnest($3::text[], $4::text[]) AS t(category, viewer_group)),
  lm AS (SELECT * FROM unnest($5::text[], $6::text[]) AS t(code_key, label)),
  want AS (
    SELECT a.code_key, x.category, x.viewer_group, et.error_type,
           coalesce(lm.label, x.viewer_group || ' code ' || a.code_key) AS label, lm.label IS NOT NULL AS label_reviewed,
           a.n, a.systems, a.fs, a.ls, ${RULE_VERSION} AS rule_version
    FROM agg a
    LEFT JOIN et USING (code_key) LEFT JOIN lm USING (code_key)
    CROSS JOIN LATERAL (
      SELECT CASE WHEN a.code_key LIKE 'os:%' THEN substr(a.code_key, 4) ELSE coalesce(cm.category, 'other') END AS category,
             CASE WHEN a.code_key LIKE 'os:%' THEN 'os' ELSE coalesce(gm.viewer_group, 'other') END AS viewer_group
      FROM (SELECT 1) one LEFT JOIN cm ON cm.code_key = a.code_key LEFT JOIN gm ON gm.category = cm.category) x),
  have AS (SELECT code_key, category, viewer_group, error_type, label, label_reviewed, n, systems, first_seen AS fs, last_seen AS ls, rule_version
           FROM insight.philips_cv_codes)
  SELECT (SELECT count(*) FROM want)::int AS codes,
         -- the event key's premise: one source row = one counted event (one second, one identity)
         (SELECT count(*) FROM (SELECT 1 FROM insight.philips_cv_facts GROUP BY system_id, source_capture_datetime, source_id
                                HAVING count(DISTINCT (host_local, event_hash)) > 1) z)::int AS shared_sources,
         (SELECT count(*) FROM (SELECT * FROM want EXCEPT ALL SELECT * FROM have) x)::int AS missing,
         (SELECT count(*) FROM (SELECT * FROM have EXCEPT ALL SELECT * FROM want) y)::int AS extra`;

async function verify_derive(c) {
  const out = {};
  out.A = await c.one(A_SQL);
  const cats = [...CODE_CATEGORY];
  const groups = Object.entries(GROUP);
  const labels = [...LABELS];
  out.B = await c.one(B_SQL, [cats.map((x) => x[0]), cats.map((x) => x[1]), groups.map((x) => x[0]), groups.map((x) => x[1]),
    labels.map((x) => x[0]), labels.map((x) => x[1])]);

  const codes = await c.any("SELECT code_key, viewer_group, label, label_reviewed FROM insight.philips_cv_codes");
  const dims = await c.any("SELECT DISTINCT metric_key, dim FROM insight.philips_cv_daily");
  const bad_labels = codes.filter((x) => label_problem(x)).length;
  const bad_dims = dims.filter((x) => dim_problem(x.metric_key, x.dim)).length;
  out.C = { labels: codes.length, bad_labels, dims: dims.length, bad_dims, meta_code_in_codes: codes.some((x) => x.code_key === META_CODE_KEY) };

  const spans = await c.any(`SELECT system_id, ${TS("lo")} AS lo, ${TS("hi")} AS hi FROM insight.philips_cv_export_spans`);
  const days = await c.any("SELECT system_id, local_day::text AS local_day, n_exact, n_resolved, n_added, n_split, n_edge, frozen FROM insight.philips_cv_days");
  const daily = await c.any(`SELECT system_id, local_day::text AS local_day, metric_key, dim, n::text AS n, ${TS("first_at")} AS first_at, ${TS("last_at")} AS last_at FROM insight.philips_cv_daily`);
  out.D = {
    coverage: same_rows(await c.any(COVERAGE_SQL, [null, null, null]), coverage_js(spans, days)),
    capabilities: same_rows(await c.any(CAPABILITIES_SQL, [null]), capabilities_js(daily)),
    inventory: same_rows(await c.any(INVENTORY_SQL, [null]), inventory_js(daily.filter((r) => r.metric_key === "pcv.inventory"))),
  };
  out.ok = !out.A.missing && !out.A.extra && !out.B.missing && !out.B.extra && !out.B.shared_sources && !bad_labels && !bad_dims
    && Object.values(out.D).every((x) => !x.diffs);
  return out;
}

module.exports = { verify_derive, same_rows, coverage_js, capabilities_js, inventory_js, label_problem, dim_problem, A_SQL, B_SQL };
