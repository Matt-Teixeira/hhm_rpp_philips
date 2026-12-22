"use strict";
// Philips CV findings registry (PLAN-PHILIPS-CV-INSIGHTS.md §12.2; Q68-Q86 AGREED 2026-12-22). As GE's rules
// (hhm_rpp_ge insight/cv/findings/rules.js), each windowed rule is a pure function
//   evaluate(ctx, D) -> { severity, observed, baseline, from, evidence } | null
// of the system's context (./context.js) and an as-of covered day D (a day number); the event rule gives
//   events(ctx) -> [{ day, severity, observed, baseline, evidence }]
// and GE's fold (../../findings/state.js) opens / resolves them.
//
// Windows: 7 d = D-6..D, 28 d = D-27..D, over covered days. A baseline is the median over the covered days in
// D-28..D-1 and needs >= 7 of them. Every windowed rule resolves after QUIET_DAYS evaluated days without a
// trip (Q80). Severity never falls (the fold).
//
// Evidence holds codes, closed-vocabulary dims, counts, device days, thresholds, and for a serial change the
// field and its ordinal: never a label from the data, a serial or unit hash, or text (verify-findings checks
// every string). customer_visible is false for every rule (Q80). The pcv_* rows of insight.finding_catalog
// come from the CV-4 migration (Q82): the runtime never writes the catalog, verify checks catalog = registry.
// Bump `version` when a rule's logic or thresholds change (and the catalog row, by migration).
const { validate_finding_rules } = require("../../findings/rules");
const { baseline, top_of, dstr, ERROR_EXCLUDED, WARNING_EXCLUDED, TUBE_GENERATOR, MAINS_POWER, IPPC_DISK, ARCHIVE } = require("./context");

const QUIET_DAYS = 14;
const KEY_PREFIX = "pcv_";
const SOURCE = "philips_cv";
const BASE = { baseline_days: 28, min_baseline_days: 7 };

const memo = (ctx, key, f) => { if (!ctx.memo.has(key)) ctx.memo.set(key, f()); return ctx.memo.get(key); };
const codes_of = (ctx, per, a, b, top) => top_of(ctx, per, a, b, top).map(({ k, n }) => ({ code: k, n }));
const dims_of = (ctx, per, a, b) => top_of(ctx, per, a, b).map(({ k, n }) => ({ dim: k, n }));
const days_with = (ctx, name, a, b) => ctx.data_days(a, b).filter((n) => ctx.series[name].get(n) > 0);
const sum_on = (ctx, name, ns) => ns.reduce((a, n) => a + ctx.series[name].get(n), 0);

// ---------------------------------------------------------------- spike helpers (rules 1-3)
// A spike day: value >= floor and >= factor x max(baseline, 1). With `need_baseline` a day without a baseline
// is never a spike (rules 1, 2); without it the floor alone decides until there is one (rule 3).
function spike_day(ctx, name, n, { floor, factor, need_baseline }) {
  return memo(ctx, `spike|${name}|${n}`, () => {
    if (!ctx.is_data(n)) return false;
    const v = ctx.series[name].get(n);
    if (v < floor) return false;
    const b = baseline(ctx, name, n, BASE.baseline_days, BASE.min_baseline_days);
    if (b === null) return !need_baseline;
    return v >= factor * Math.max(b, 1);
  });
}

// ---------------------------------------------------------------- rule 1
const ERROR_STORM = { floor: 100, factor: 10, ...BASE, high_storm_days_28d: 3, need_baseline: true,
  persistent_per_day: 50, persistent_days_7d: 5, excluded_codes: ERROR_EXCLUDED };
const err_day = (ctx, n) => spike_day(ctx, "error_residual", n, ERROR_STORM);
// Persistent variant: residual codes at >= persistent_per_day on >= persistent_days_7d covered days of D-6..D.
function persistent_codes(ctx, D) {
  const days = new Map();
  for (const n of ctx.data_days(D - 6, D)) for (const [code, x] of ctx.per.error_codes.get(n) || []) if (x >= ERROR_STORM.persistent_per_day) days.set(code, (days.get(code) || 0) + 1);
  return [...days].filter(([, c]) => c >= ERROR_STORM.persistent_days_7d).map(([code, c]) => ({ code, days: c }))
    .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
}
const pcv_error_storm = {
  key: "pcv_error_storm", version: 1, category: "reliability", default_severity: "medium", quiet_days: QUIET_DAYS, customer_visible: false,
  label: "Philips CV error storm",
  description: "Errors not explained by another Philips CV finding (pcv.error minus X-ray not possible, generator, IP-PC and archive codes, and minus 620000008 DICOM DUL violations). Spike: a covered day with >= 100 such errors and >= 10x the median of the 28 days before (needs >= 7 covered days) in the last 7; high with >= 3 such days in the last 28. Persistent: one such code at >= 50 a day on >= 5 of the last 7 covered days (medium).",
  thresholds: ERROR_STORM,
  evaluate(ctx, D) {
    const sd = ctx.data_days(D - 6, D).filter((n) => err_day(ctx, n));
    const b = (n) => baseline(ctx, "error_residual", n, BASE.baseline_days, BASE.min_baseline_days);
    if (sd.length) {
      const n28 = ctx.data_days(D - 27, D).filter((n) => err_day(ctx, n)).length;
      const last = sd[sd.length - 1];
      return {
        severity: n28 >= ERROR_STORM.high_storm_days_28d ? "high" : "medium", observed: ctx.series.error_residual.get(last), baseline: b(last), from: D - 6,
        evidence: { variant: "spike", storm_days: sd.map((n) => ({ day: dstr(n), residual: ctx.series.error_residual.get(n), baseline: b(n) })),
          storm_days_28d: n28, top_codes: codes_of(ctx, ctx.per.error_codes, D - 6, D, 5) },
      };
    }
    const hit = persistent_codes(ctx, D);
    if (!hit.length) return null;
    const set = new Set(hit.map((h) => h.code));
    const observed = ctx.data_days(D - 6, D).reduce((a, n) => a + [...(ctx.per.error_codes.get(n) || [])].filter(([k]) => set.has(k)).reduce((x, [, v]) => x + v, 0), 0);
    return { severity: "medium", observed, baseline: null, from: D - 6, evidence: { variant: "persistent", codes: hit } };
  },
};

// ---------------------------------------------------------------- rule 2
const WARNING_STORM = { floor: 1000, factor: 10, ...BASE, high_storm_days_28d: 3, need_baseline: true, excluded_codes: WARNING_EXCLUDED };
const warn_day = (ctx, n) => spike_day(ctx, "warning_residual", n, WARNING_STORM);
const pcv_warning_storm = {
  key: "pcv_warning_storm", version: 1, category: "reliability", default_severity: "medium", quiet_days: QUIET_DAYS, customer_visible: false,
  label: "Philips CV warning storm",
  description: "Warnings not explained by another Philips CV finding or by connectivity, remote link or collisions: a covered day with >= 1,000 such warnings and >= 10x the median of the 28 days before (needs >= 7 covered days) in the last 7; high with >= 3 such days in the last 28.",
  thresholds: WARNING_STORM,
  evaluate(ctx, D) {
    const sd = ctx.data_days(D - 6, D).filter((n) => warn_day(ctx, n));
    if (!sd.length) return null;
    const n28 = ctx.data_days(D - 27, D).filter((n) => warn_day(ctx, n)).length;
    const last = sd[sd.length - 1];
    const b = (n) => baseline(ctx, "warning_residual", n, BASE.baseline_days, BASE.min_baseline_days);
    return {
      severity: n28 >= WARNING_STORM.high_storm_days_28d ? "high" : "medium", observed: ctx.series.warning_residual.get(last), baseline: b(last), from: D - 6,
      evidence: { storm_days: sd.map((n) => ({ day: dstr(n), residual: ctx.series.warning_residual.get(n), baseline: b(n) })),
        storm_days_28d: n28, top_codes: codes_of(ctx, ctx.per.warning_codes, D - 6, D, 5) },
    };
  },
};

// ---------------------------------------------------------------- rule 3
const XRAY_NOT_POSSIBLE = { floor: 10, factor: 5, ...BASE, need_baseline: false, code: "510032770" };
const xnp_day = (ctx, n) => spike_day(ctx, "xray_not_possible", n, XRAY_NOT_POSSIBLE);
const pcv_xray_not_possible = {
  key: "pcv_xray_not_possible", version: 1, category: "reliability", default_severity: "medium", quiet_days: QUIET_DAYS, customer_visible: false,
  label: "Philips CV X-ray not possible: jump",
  description: "A covered day with >= 10 \"X-ray not possible\" (510032770) and >= 5x the median of the 28 days before (the absolute threshold alone while there are fewer than 7 covered days before), in the last 7.",
  thresholds: XRAY_NOT_POSSIBLE,
  evaluate(ctx, D) {
    const sd = ctx.data_days(D - 6, D).filter((n) => xnp_day(ctx, n));
    if (!sd.length) return null;
    const last = sd[sd.length - 1];
    const b = (n) => baseline(ctx, "xray_not_possible", n, BASE.baseline_days, BASE.min_baseline_days);
    return { severity: "medium", observed: ctx.series.xray_not_possible.get(last), baseline: b(last), from: D - 6,
      evidence: { jump_days: sd.map((n) => ({ day: dstr(n), n: ctx.series.xray_not_possible.get(n), baseline: b(n) })) } };
  },
};

// ---------------------------------------------------------------- rule 4
const TUBE_GEN = { min_days_7d: 2, burst_per_day: 20, high_days_28d: 7, dims: TUBE_GENERATOR };
const pcv_tube_generator_fault = {
  key: "pcv_tube_generator_fault", version: 1, category: "reliability", default_severity: "medium", quiet_days: QUIET_DAYS, customer_visible: false,
  label: "Philips CV tube / generator fault",
  description: "Grid leakage, tube arcing, tube adaptation required or generator exception on >= 2 of the last 7 covered days, or >= 20 on one of them; high with >= 7 such days in the last 28.",
  thresholds: TUBE_GEN,
  evaluate(ctx, D) {
    const days = days_with(ctx, "tube_generator", D - 6, D);
    const burst = days.some((n) => ctx.series.tube_generator.get(n) >= TUBE_GEN.burst_per_day);
    if (days.length < TUBE_GEN.min_days_7d && !burst) return null;
    const d28 = days_with(ctx, "tube_generator", D - 27, D).length;
    return { severity: d28 >= TUBE_GEN.high_days_28d ? "high" : "medium", observed: sum_on(ctx, "tube_generator", days), baseline: null, from: D - 6,
      evidence: { days: days.map((n) => ({ day: dstr(n), n: ctx.series.tube_generator.get(n) })), days_28d: d28, kinds: dims_of(ctx, ctx.per.tube_generator, D - 6, D) } };
  },
};

// ---------------------------------------------------------------- rules 5-7: "on >= k of the last 7 covered days"
function days_rule({ key, label, description, severity, category, series, min_days_7d, dims, observed_is_days = false }) {
  const thresholds = { min_days_7d, dims };
  return {
    key, version: 1, category, default_severity: severity, quiet_days: QUIET_DAYS, customer_visible: false, label, description, thresholds,
    evaluate(ctx, D) {
      const days = days_with(ctx, series, D - 6, D);
      if (days.length < min_days_7d) return null;
      return { severity, observed: observed_is_days ? days.length : sum_on(ctx, series, days), baseline: null, from: D - 6,
        evidence: { days: days.map((n) => ({ day: dstr(n), n: ctx.series[series].get(n) })), kinds: dims_of(ctx, ctx.per[series], D - 6, D) } };
    },
  };
}
const pcv_mains_power_fault = days_rule({
  key: "pcv_mains_power_fault", label: "Philips CV generator: mains power", severity: "low", category: "environment", series: "mains_power",
  min_days_7d: 2, dims: MAINS_POWER,
  description: "Mains undervoltage, MIU phase or ADU undervoltage reported by the generator on >= 2 of the last 7 covered days (low; site power, often several systems of one site the same day).",
});
const pcv_ippc_disk_failures = days_rule({
  key: "pcv_ippc_disk_failures", label: "Philips CV IP-PC disk failures", severity: "medium", category: "reliability", series: "ippc_disk",
  min_days_7d: 3, dims: IPPC_DISK, observed_is_days: true,
  description: "An IP-PC disk failure (POST disk, image disk or OS disk) on >= 3 of the last 7 covered days. Observed = the number of such days.",
});
const pcv_archive_failures = days_rule({
  key: "pcv_archive_failures", label: "Philips CV archive failures", severity: "low", category: "reliability", series: "archive",
  min_days_7d: 3, dims: ARCHIVE,
  description: "Archive job failed or storage commit failed on >= 3 of the last 7 covered days (low).",
});

// ---------------------------------------------------------------- rule 8 (event)
// A tube or generator serial first seen after the system's first serial report (its first day with any serial):
// opens on that day (the first covered day on or after it), resolves 30 days later or at the next change
// (GE CT tube_replaced). A biplane reports two serials from day 1: neither is a change. Counter resets are not
// used (they glitch to 0 for a day, Q76).
const TUBE_CHANGED = { open_days: 30, fields: ["generator_serial", "tube_serial"] };
const pcv_tube_changed = {
  key: "pcv_tube_changed", version: 1, kind: "event", category: "tube", default_severity: "info", open_days: TUBE_CHANGED.open_days, customer_visible: false,
  label: "Philips CV tube or generator changed",
  description: "A tube or generator serial first reported after the system's first serial report: opens on that device day, resolves 30 days later or at the next change. Evidence: the field and the serial's ordinal, never the serial.",
  thresholds: TUBE_CHANGED,
  events(ctx) {
    if (!ctx.serials.length) return [];
    const first = Math.min(...ctx.serials.map((s) => s.first_day));
    return ctx.serials.filter((s) => s.first_day > first)
      .sort((a, b) => a.first_day - b.first_day || (a.field < b.field ? -1 : a.field > b.field ? 1 : 0) || a.ordinal - b.ordinal)
      .map((s) => ({ day: s.first_day, severity: "info", observed: null, baseline: null,
        evidence: { field: s.field, ordinal: s.ordinal, first_seen_day: dstr(s.first_day), first_serial_day: dstr(first) } }));
  },
};

const pcv_finding_rules = [pcv_error_storm, pcv_warning_storm, pcv_xray_not_possible, pcv_tube_generator_fault, pcv_mains_power_fault,
  pcv_ippc_disk_failures, pcv_archive_failures, pcv_tube_changed];

function validate_pcv_finding_rules(rs = pcv_finding_rules) {
  const errs = validate_finding_rules(rs);
  for (const r of rs) {
    if (!r.key.startsWith(KEY_PREFIX)) errs.push(`${r.key}: Philips CV finding keys start with ${KEY_PREFIX}`);
    if (r.customer_visible !== false) errs.push(`${r.key}: Philips CV v1 findings are internal (customer_visible false)`);
    if (r.kind === "event" && !(r.open_days > 0)) errs.push(`${r.key}: an event rule needs open_days`);
  }
  return errs;
}

const pcv_catalog_rows = (rs = pcv_finding_rules) => rs.map((r) => ({
  finding_key: r.key, label: r.label, description: r.description, category: r.category,
  default_severity: r.default_severity, rule_version: r.version, customer_visible: r.customer_visible !== false,
}));

module.exports = {
  pcv_finding_rules, pcv_catalog_rows, validate_pcv_finding_rules, err_day, warn_day, xnp_day, persistent_codes,
  QUIET_DAYS, KEY_PREFIX, SOURCE, ERROR_STORM, WARNING_STORM, XRAY_NOT_POSSIBLE, TUBE_GEN, TUBE_CHANGED,
};
