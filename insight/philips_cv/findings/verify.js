"use strict";
// Philips CV verify-findings (PLAN-PHILIPS-CV-INSIGHTS.md §12.4, §12.6; as hhm_rpp_ge insight/cv/findings/verify.js).
// Read-only; takes any connection or transaction, so the rehearsal runs it on its own uncommitted rows.
//
// Checks:
//   1. inventory: device days with facts = days in philips_cv_daily (both ways), and every daily day covered;
//   2. findings: every source 'philips_cv' row equals the row the independent SQL (./verify_sql.js) derives,
//      field by field; none missing, none extra;
//   3. catalog: the pcv_* rows of insight.finding_catalog equal the registry (Q82);
//   4. invariants: known key and rule_version; source philips_cv; an open finding's data_through is its
//      system's last covered day; resolved_at > opened_at; at most one open finding per (system, key); no pcv_
//      key under another source;
//   5. evidence: every string in every evidence is a device day, a code, a registry key or closed-vocabulary
//      word (never a label, hash or text from the data).
const { FINDINGS_SQL } = require("./verify_sql");
const { pcv_finding_rules, pcv_catalog_rows, KEY_PREFIX, SOURCE } = require("./rules");
const { TUBE_GENERATOR, MAINS_POWER, IPPC_DISK, ARCHIVE, SERIAL_FIELDS } = require("./context");
const { DIMS } = require("../rules");

const iso = (t) => (t === null || t === undefined ? null : new Date(t).toISOString());
const keyOf = (r) => `${r.system_id}|${r.finding_key}|${iso(r.opened_at)}`;
const num_eq = (a, b) => (a === null || a === undefined ? b === null || b === undefined : b !== null && b !== undefined && Math.abs(Number(a) - Number(b)) < 1e-9);

function compare_findings(expected, actual) {
  const ex = new Map(expected.map((r) => [keyOf(r), r]));
  const ac = new Map(actual.map((r) => [keyOf(r), r]));
  const missing = [...ex.keys()].filter((k) => !ac.has(k));
  const extra = [...ac.keys()].filter((k) => !ex.has(k));
  const differ = [];
  for (const [k, e] of ex) {
    const a = ac.get(k);
    if (!a) continue;
    const ev = a.evidence || {};
    const checks = [
      ["status", e.status, a.status], ["severity", e.severity, a.severity],
      ["resolved_at", iso(e.resolved_at), iso(a.resolved_at)],
      ["window_start", iso(e.window_start), iso(a.window_start)], ["window_end", iso(e.window_end), iso(a.window_end)],
      ["data_through", e.data_through, String(a.data_through).slice(0, 10)],
      ["last_evaluated", iso(e.last_evaluated), iso(a.last_evaluated)],
      ["opened_day", e.opened_day, ev.opened_day],
      ["last_trip_day", e.last_trip_day ?? undefined, ev.last_trip_day ?? undefined],
      ["trip_days", e.trip_days ?? undefined, ev.trip_days ?? undefined],
    ];
    const bad = checks.filter(([, x, y]) => x !== y).map(([n, x, y]) => `${n} sql=${x} js=${y}`);
    if (!num_eq(e.observed, a.observed)) bad.push(`observed sql=${e.observed} js=${a.observed}`);
    if (!num_eq(e.baseline, a.baseline)) bad.push(`baseline sql=${e.baseline} js=${a.baseline}`);
    if (bad.length) differ.push(`${k}: ${bad.join("; ")}`);
  }
  return { expected: ex.size, actual: ac.size, missing, extra, differ, ok: !missing.length && !extra.length && !differ.length };
}

// Strings allowed anywhere in evidence: device days, codes (digits), closed words.
const WORDS = new Set(["spike", "persistent", "info", "low", "medium", "high", "next_replacement", "open_days",
  ...TUBE_GENERATOR, ...MAINS_POWER, ...IPPC_DISK, ...ARCHIVE, ...SERIAL_FIELDS]);
// os:<source> error / warning dims are a closed vocabulary too (../rules.js DIMS).
const SAFE = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) || /^\d{1,12}$/.test(s) || WORDS.has(s) || DIMS["pcv.error"](s);
function unsafe_strings(v, path = "") {
  if (typeof v === "string") return SAFE(v) ? [] : [`${path}=${v.length > 20 ? `${v.slice(0, 4)}…(${v.length})` : v}`];
  if (Array.isArray(v)) return v.flatMap((x, i) => unsafe_strings(x, `${path}[${i}]`));
  if (v && typeof v === "object") return Object.entries(v).flatMap(([k, x]) => [...(/^[a-z][a-z0-9_]*$/.test(k) ? [] : [`${path}.<key>`]), ...unsafe_strings(x, `${path}.${k}`)]);
  return [];
}

function invariants(rows, last_day_by_system) {
  const reg = new Map(pcv_finding_rules.map((r) => [r.key, r]));
  const bad = [];
  for (const r of rows) {
    const k = keyOf(r);
    const rule = reg.get(r.finding_key);
    if (!rule) { bad.push(`${k}: unknown finding_key`); continue; }
    if (r.rule_version !== rule.version) bad.push(`${k}: rule_version ${r.rule_version} != registry ${rule.version}`);
    if ((r.evidence || {}).rule_version !== rule.version) bad.push(`${k}: evidence.rule_version differs`);
    if (r.status === "open" && r.data_through !== last_day_by_system.get(r.system_id)) {
      bad.push(`${k}: open but data_through ${r.data_through} != last covered day ${last_day_by_system.get(r.system_id)}`);
    }
    if (r.resolved_at && !(new Date(r.resolved_at) > new Date(r.opened_at))) bad.push(`${k}: resolved_at not after opened_at`);
    if (r.source !== SOURCE) bad.push(`${k}: source ${r.source}`);
  }
  const open = new Map();
  for (const r of rows) if (r.status === "open") open.set(`${r.system_id}|${r.finding_key}`, (open.get(`${r.system_id}|${r.finding_key}`) || 0) + 1);
  for (const [k, n] of open) if (n > 1) bad.push(`${k}: ${n} open findings`);
  return bad;
}

const STORED_SQL = `
  SELECT system_id, finding_key, opened_at, source, status, severity, window_start, window_end, observed, baseline, evidence,
         rule_version, last_evaluated, resolved_at, to_char(data_through, 'YYYY-MM-DD') AS data_through
  FROM insight.findings WHERE source = 'philips_cv'`;
const FOREIGN_SQL = `SELECT system_id, finding_key, source FROM insight.findings WHERE left(finding_key, 4) = 'pcv_' AND source <> 'philips_cv'`;
// facts_only / daily_only: derive behind or lost; uncovered: a daily day no export span covers (the findings
// would ignore its cells).
const INVENTORY_SQL = `
  WITH f AS (SELECT system_id, host_local::date AS d FROM insight.philips_cv_facts GROUP BY 1, 2),
       y AS (SELECT DISTINCT system_id, local_day AS d FROM insight.philips_cv_daily),
       -- uncovered: sw_version rows come from the export metadata's host time (A6), not from the logged lines, so
       -- their day need not be in a span; no rule reads them.
       yc AS (SELECT DISTINCT system_id, local_day AS d FROM insight.philips_cv_daily
              WHERE NOT (metric_key = 'pcv.inventory' AND dim LIKE 'sw\\_version=%')),
       c AS (SELECT DISTINCT s.system_id, g.d::date AS d FROM insight.philips_cv_export_spans s
             CROSS JOIN LATERAL generate_series(date_trunc('day', s.lo), date_trunc('day', s.hi), interval '1 day') AS g(d))
  SELECT coalesce(f.system_id, y.system_id) AS system_id, to_char(coalesce(f.d, y.d), 'YYYY-MM-DD') AS day,
         CASE WHEN y.d IS NULL THEN 'facts_only' ELSE 'daily_only' END AS kind
  FROM f FULL JOIN y USING (system_id, d) WHERE f.d IS NULL OR y.d IS NULL
  UNION ALL
  SELECT yc.system_id, to_char(yc.d, 'YYYY-MM-DD'), 'uncovered' FROM yc LEFT JOIN c USING (system_id, d) WHERE c.d IS NULL
  ORDER BY 1, 2`;
const inventory_lines = (rows) => {
  const per = new Map();
  for (const r of rows) { const k = `${r.system_id} ${r.kind}`; const v = per.get(k) || { n: 0, first: r.day, last: r.day }; v.n++; v.last = r.day; per.set(k, v); }
  return [...per].map(([k, v]) => `${k}: ${v.n} days (${v.first}..${v.last})`);
};
const LAST_DAY_SQL = `SELECT system_id, to_char(max(hi)::date, 'YYYY-MM-DD') AS d FROM insight.philips_cv_export_spans GROUP BY 1`;
const CATALOG_SQL = `SELECT finding_key, label, description, category, default_severity, rule_version, customer_visible
  FROM insight.finding_catalog WHERE left(finding_key, 4) = 'pcv_'`;

async function catalog_check(t) {
  const cat = await t.any(CATALOG_SQL);
  const want = new Map(pcv_catalog_rows().map((r) => [r.finding_key, JSON.stringify(r)]));
  const have = new Map(cat.map((r) => [r.finding_key, JSON.stringify({ finding_key: r.finding_key, label: r.label, description: r.description,
    category: r.category, default_severity: r.default_severity, rule_version: r.rule_version, customer_visible: r.customer_visible })]));
  const diff = [...new Set([...want.keys(), ...have.keys()])].filter((k) => want.get(k) !== have.get(k)).sort();
  return { ok: !diff.length, line: `${have.size} ${KEY_PREFIX}* catalog rows, registry ${want.size}; differ: ${diff.length ? diff.join(", ") : "none"}` };
}

async function run_verify(t, { log = console.log } = {}) {
  const results = [];
  const check = async (name, fn) => {
    const t0 = Date.now();
    const r = await fn();
    results.push({ name, ok: r.ok, lines: r.lines });
    log(`[${r.ok ? "PASS" : "FAIL"}] ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    for (const l of r.lines) log(`       ${l}`);
  };
  const stored = await t.any(STORED_SQL);
  const last_day = new Map((await t.any(LAST_DAY_SQL)).map((r) => [r.system_id, r.d]));

  await check("inventory: fact days = daily days, every daily day covered", async () => {
    const bad = await t.any(INVENTORY_SQL);
    return { ok: !bad.length, lines: bad.length ? inventory_lines(bad) : ["every device day with facts has daily rows and none without; every daily day is covered"] };
  });

  await check("findings vs independent SQL", async () => {
    const c = compare_findings(await t.any(FINDINGS_SQL), stored);
    const lines = [`SQL ${c.expected} findings, table ${c.actual}; missing ${c.missing.length}, extra ${c.extra.length}, differ ${c.differ.length}`];
    for (const k of c.missing.slice(0, 15)) lines.push(`  missing ${k}`);
    for (const k of c.extra.slice(0, 15)) lines.push(`  extra   ${k}`);
    for (const k of c.differ.slice(0, 15)) lines.push(`  differ  ${k}`);
    for (const r of pcv_finding_rules) {
      const x = stored.filter((s) => s.finding_key === r.key);
      const sev = {};
      for (const s of x) sev[s.severity] = (sev[s.severity] || 0) + 1;
      lines.push(`  ${r.key.padEnd(26)} ${String(x.length).padStart(3)} findings, ${String(x.filter((s) => s.status === "open").length).padStart(2)} open  ${JSON.stringify(sev)}`);
    }
    return { ok: c.ok, lines };
  });

  await check(`catalog (${KEY_PREFIX}*) = registry`, async () => {
    const c = await catalog_check(t);
    return { ok: c.ok, lines: [c.line] };
  });

  await check("invariants", async () => {
    const bad = invariants(stored, last_day);
    for (const r of await t.any(FOREIGN_SQL)) bad.push(`${r.system_id}|${r.finding_key}: pcv_ key with source ${r.source}`);
    return { ok: !bad.length, lines: [`${stored.length} findings; known keys and versions, source ${SOURCE}, open = last covered day, resolved after opened, one open per key: ${bad.length ? `${bad.length} problems` : "ok"}`, ...bad.slice(0, 15)] };
  });

  await check("evidence: only days, codes and closed words", async () => {
    const bad = stored.flatMap((r) => unsafe_strings(r.evidence).map((u) => `${r.system_id}|${r.finding_key}|${iso(r.opened_at)}: ${u}`));
    return { ok: !bad.length, lines: [`${stored.length} evidence objects: ${bad.length ? `${bad.length} unsafe strings` : "ok"}`, ...bad.slice(0, 10)] };
  });
  return { ok: results.every((r) => r.ok), results, stored: stored.length };
}

module.exports = { run_verify, compare_findings, invariants, unsafe_strings, catalog_check, inventory_lines, INVENTORY_SQL, STORED_SQL, FOREIGN_SQL };
