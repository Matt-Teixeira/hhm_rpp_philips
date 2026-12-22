"use strict";
// Per-system evaluation context for the Philips CV findings rules (PLAN-PHILIPS-CV-INSIGHTS.md §12, CV-4).
// Pure: built from the inputs ./load.js reads (or a test fixture); never touches the database.
//
// Same shape as GE CT's context, so GE's open / resolve fold (../../findings/state.js, vendored byte-identical,
// Q81) runs on it unchanged: ctx.system_id, ctx.days [{n, day, start_at, last_at}], ctx.by_day, ctx.empty.
//
// Evaluated days (Q78) = the system's COVERED device days (coverage `full` or `partial`, i.e. any export span
// touches the day). A `no_data` day is not a day here: it never resolves a finding and never enters a
// baseline. Days are device wall-clock days ('YYYY-MM-DD') handled as integer day numbers; a window "7 d as
// of D" is D-6..D, "28 d" is D-27..D.
//
// Instants (Q85): Philips has only the device wall clock (no clock table, Q45). start_at = the device day's
// 00:00 written as UTC; last_at = the latest covered device time of that day (the export spans), written as
// UTC. Exact and reversible; the view comment says so.
//
// Inputs (one system):
//   days   [{day, last_at}]      covered device days; last_at = latest covered device time that day
//   daily  [{day, m, dim, n}]    philips_cv_daily cells of SERIES_METRICS (a cell on a day that is not covered
//                                is ignored; verify-findings checks there are none)
//
// The as-of day `today` defaults to the system's last covered day, so a run is a pure function of the data
// (Q79: every run is a replay). A smaller `today` (the rehearsal's truncated pass) ignores later days.

const DAY_MS = 24 * 3600 * 1000;
const dnum = (s) => Math.round(Date.parse(`${String(s).slice(0, 10)}T00:00:00Z`) / DAY_MS);
const dstr = (n) => new Date(n * DAY_MS).toISOString().slice(0, 10);
const iso = (t) => (t instanceof Date ? t : new Date(t)).toISOString();

// Codes plan §1: codes whose metric has its own finding, or that are data only (§12.2 "storm residual").
const CODES = {
  xray_not_possible: ["510032770"],
  generator: ["20000002", "10000007", "10008974", "10130204", "10134204", "10007780", "10112121", "10130103", "10006689", "10028785", "10112142"],
  ippc: ["70000003", "70000119", "70000123", "70000140", "70000141", "70000145", "70049930"],
  archive: ["570000016", "620000013", "670000208"],
  connectivity: ["570000019", "570000016", "620000008", "620000013", "680000010", "670000208"],
  remote_link: ["830020114", "830020115", "830020004"],
  collision: ["63001127"],
};
const DUL_CODE = "620000008"; // DICOM DUL violation: per-site network bursts, data only (Q69)
// Error storm residual: pcv.error minus the codes of rules 3-7 and 620000008 (Q69).
const ERROR_EXCLUDED = [...new Set([...CODES.xray_not_possible, ...CODES.generator, ...CODES.ippc, ...CODES.archive, DUL_CODE])].sort();
// Warning storm residual: pcv.warning minus the finding codes, connectivity, remote link and collisions (Q70).
const WARNING_EXCLUDED = [...new Set([...CODES.xray_not_possible, ...CODES.generator, ...CODES.connectivity, ...CODES.remote_link,
  ...CODES.ippc, ...CODES.collision])].sort();

// Named-metric dims counted by rules 4-7 (closed vocabularies, rules.js DIMS).
const TUBE_GENERATOR = ["generator_exception", "grid_leakage", "tube_adaptation_required", "tube_arcing"];
const MAINS_POWER = ["adu_undervoltage", "mains_undervoltage", "miu_phase"];
const IPPC_DISK = ["image_disk", "os_disk", "post_disk"];
const ARCHIVE = ["archive_job_failed", "storage_commit_failed"];
const SERIAL_FIELDS = ["generator_serial", "tube_serial"];

const SERIES_METRICS = ["pcv.connectivity", "pcv.error", "pcv.generator_fault", "pcv.inventory", "pcv.ippc", "pcv.warning", "pcv.xray_not_possible"];

class Dense {
  constructor(lo, hi) { this.lo = lo; this.hi = hi; this.v = new Float64Array(hi - lo + 1); this.p = null; }
  add(d, x) { if (d >= this.lo && d <= this.hi) { this.v[d - this.lo] += x; this.p = null; } }
  get(d) { return d >= this.lo && d <= this.hi ? this.v[d - this.lo] : 0; }
  sum(a, b) {
    if (!this.p) { this.p = new Float64Array(this.v.length + 1); for (let i = 0; i < this.v.length; i++) this.p[i + 1] = this.p[i] + this.v[i]; }
    const i = Math.max(a, this.lo) - this.lo, j = Math.min(b, this.hi) - this.lo;
    return j < i ? 0 : this.p[j + 1] - this.p[i];
  }
}

function build_context(inputs, today = null) {
  const all = inputs.days.map((d) => ({ n: dnum(d.day), day: String(d.day).slice(0, 10), last_at: iso(d.last_at) })).sort((a, b) => a.n - b.n);
  const T = today === null ? (all.length ? all[all.length - 1].n : 0) : dnum(today);
  const days = all.filter((d) => d.n <= T).map((d) => ({ n: d.n, day: d.day, start_at: `${d.day}T00:00:00.000Z`, last_at: d.last_at }));
  const ctx = { system_id: inputs.system_id, today: dstr(T), T, days, by_day: new Map(days.map((d) => [d.n, d])) };
  if (!days.length) return Object.assign(ctx, { empty: true });
  const lo = days[0].n - 35, hi = T;
  ctx.is_data = (n) => ctx.by_day.has(n);
  ctx.data_days = (a, b) => days.filter((d) => d.n >= a && d.n <= b).map((d) => d.n);

  const err_x = new Set(ERROR_EXCLUDED), warn_x = new Set(WARNING_EXCLUDED);
  const s = {};
  for (const k of ["error_residual", "warning_residual", "xray_not_possible", "tube_generator", "mains_power", "ippc_disk", "archive"]) s[k] = new Dense(lo, hi);
  // day -> Map(key -> n): residual codes (evidence, persistent variant) and the named dims (evidence)
  const per = { error_codes: new Map(), warning_codes: new Map(), tube_generator: new Map(), mains_power: new Map(), ippc_disk: new Map(), archive: new Map() };
  const bump = (m, d, k, n) => { if (!m.has(d)) m.set(d, new Map()); const x = m.get(d); x.set(k, (x.get(k) || 0) + n); };
  const serial_first = new Map(); // "field|dim" -> first device day (any day, covered or not)
  for (const c of inputs.daily) {
    const d = dnum(c.day);
    if (d > T) continue;
    const n = Number(c.n), dim = c.dim === null || c.dim === undefined ? "" : String(c.dim);
    if (c.m === "pcv.inventory") {
      const field = dim.split("=")[0];
      if (SERIAL_FIELDS.includes(field)) { const k = `${field}|${dim}`; if (!serial_first.has(k) || d < serial_first.get(k)) serial_first.set(k, d); }
      continue;
    }
    if (!ctx.by_day.has(d)) continue;
    if (c.m === "pcv.error" && !err_x.has(dim)) { s.error_residual.add(d, n); bump(per.error_codes, d, dim, n); }
    else if (c.m === "pcv.warning" && !warn_x.has(dim)) { s.warning_residual.add(d, n); bump(per.warning_codes, d, dim, n); }
    else if (c.m === "pcv.xray_not_possible") s.xray_not_possible.add(d, n);
    else if (c.m === "pcv.generator_fault" && TUBE_GENERATOR.includes(dim)) { s.tube_generator.add(d, n); bump(per.tube_generator, d, dim, n); }
    else if (c.m === "pcv.generator_fault" && MAINS_POWER.includes(dim)) { s.mains_power.add(d, n); bump(per.mains_power, d, dim, n); }
    else if (c.m === "pcv.ippc" && IPPC_DISK.includes(dim)) { s.ippc_disk.add(d, n); bump(per.ippc_disk, d, dim, n); }
    else if (c.m === "pcv.connectivity" && ARCHIVE.includes(dim)) { s.archive.add(d, n); bump(per.archive, d, dim, n); }
  }
  // Serial values per field, in first-seen order (ties by dim): the ordinal, never the hash, goes into evidence.
  ctx.serials = [];
  for (const field of SERIAL_FIELDS) {
    const vals = [...serial_first].filter(([k]) => k.startsWith(`${field}|`)).map(([k, d]) => ({ dim: k.slice(field.length + 1), d }))
      .sort((a, b) => a.d - b.d || (a.dim < b.dim ? -1 : a.dim > b.dim ? 1 : 0));
    vals.forEach((v, i) => ctx.serials.push({ field, ordinal: i + 1, first_day: v.d }));
  }
  ctx.series = s;
  ctx.per = per;
  ctx.memo = new Map();
  return ctx;
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Median of a series over the covered days in D-days..D-1; null with fewer than min_days of them.
function baseline(ctx, name, D, days = 28, min_days = 7) {
  const key = `b|${name}|${D}|${days}|${min_days}`;
  if (ctx.memo.has(key)) return ctx.memo.get(key);
  const xs = ctx.data_days(D - days, D - 1).map((n) => ctx.series[name].get(n));
  const b = xs.length >= min_days ? median(xs) : null;
  ctx.memo.set(key, b);
  return b;
}

// Summed keys of a per-day Map over the covered days a..b, largest first (ties by key), at most `top`.
function top_of(ctx, per_day, a, b, top = Infinity) {
  const t = new Map();
  for (const d of ctx.data_days(a, b)) for (const [k, n] of per_day.get(d) || []) t.set(k, (t.get(k) || 0) + n);
  return [...t].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)).slice(0, top).map(([k, n]) => ({ k, n }));
}

module.exports = {
  build_context, baseline, median, top_of, dnum, dstr, DAY_MS, CODES, DUL_CODE, ERROR_EXCLUDED, WARNING_EXCLUDED,
  TUBE_GENERATOR, MAINS_POWER, IPPC_DISK, ARCHIVE, SERIAL_FIELDS, SERIES_METRICS,
};
