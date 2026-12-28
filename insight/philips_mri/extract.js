"use strict";
// Philips MRI extract: the pure step (PLAN-PHILIPS-MRI-INSIGHTS.md §8.2, §9). One capture group of
// log.philips_mri_logcurrent comes in as two reads (load.js):
//   aggs: the group's rows counted by (host day, event type, raw subsystem, row type), with min / max id and
//         min / max device time per cell (no message text);
//   rows: the prefiltered rows (rules.passes_prefilter, done in SQL): id, device time, event type, subsystem, message.
// -> { capture, tallies, facts }: the philips_mri_captures row, the tallies (pmr.trace from aggs, pmr.image from
//    rows), the facts. The message text stays inside classify() (Q21).
const { RULE_VERSION, classify, check_fact, trace_dim, close_sub, normSub, norm_et, TALLIED, SEVERITY, SEVERE_TYPES, passes_prefilter } = require("./rules");

const HISTORY_START = "2026-07-01"; // Q9; the first facts partition
const PART_END = "2029-01-01";      // the end of 013's partitions

// Device day of a device time 'YYYY-MM-DDTHH:MI:SS[.ffffff]'.
const day_of = (t) => t.slice(0, 10);

// Skip reasons (philips_mri_captures.skipped), counts of rows. The rule categories count the in-range E / W / F
// rows that keep no severity fact, by the category of the rule that took them (spectrometer_dump: the lines of a
// spectrometer dump after its head), so that per group: E / W / F rows = rows with a severity fact + those counts
// (verify.js checks it against the source). skipped.ewf holds the same skips by '<E|W|F>|<closed subsystem>', so verify
// can check every type x subsystem: rows = severity facts + skips (Codex MRI-1/2 P2-4).
const new_skipped = () => ({ no_time: 0, row_type: 0, before_history: 0, outside_partitions: 0,
  continuation: 0, dump: 0, ignore: 0, console: 0, spectrometer_dump: 0, gradient_unparsed: 0, prefilter_extra: 0 });
const EWF_SKIP = { continuation: "continuation", dump: "dump", ignore: "ignore", console: "console", trace: "spectrometer_dump" };

// in range = a dated 'D' row whose device day is inside the facts partitions
function cell_class(a) {
  if (a.row_type !== "D") return "row_type";
  if (!a.day) return "no_time";
  if (a.day < HISTORY_START) return "before_history";
  if (a.day >= PART_END) return "outside_partitions";
  return null;
}

// aggs: [{ day, event_type, subsystem, row_type, n, min_id, max_id, lo, hi }]; rows: [{ id, t, event_type, subsystem, message }]
function build_group(system_id, g, aggs, rows) {
  const skipped = new_skipped();
  let n = 0, min_id = Infinity, max_id = -Infinity, lo = null, hi = null, in_range = 0;
  const tally = new Map(); // JSON [day, metric, dim] -> tally row
  const add = (day, metric, dim, k) => {
    const key = JSON.stringify([day, metric, dim]);
    const x = tally.get(key);
    if (x) x.n += k; else tally.set(key, { system_id, capture_datetime: g, local_day: day, metric_key: metric, dim, n: k });
  };
  for (const a of aggs) {
    n += a.n;
    min_id = Math.min(min_id, Number(a.min_id));
    max_id = Math.max(max_id, Number(a.max_id));
    const why = cell_class(a);
    if (why) { skipped[why] += a.n; continue; }
    in_range += a.n;
    if (lo === null || a.lo < lo) lo = a.lo;
    if (hi === null || a.hi > hi) hi = a.hi;
    if (a.event_type === "I" || a.event_type === "S") add(a.day, "pmr.trace", trace_dim(a.event_type, a.subsystem), a.n);
  }
  const facts = [];
  const ewf = {};
  for (const r of rows) {
    // the SQL prefilter returns in-range 'D' rows only; a row outside it is a bug in one of the two
    if (!r.t || day_of(r.t) < HISTORY_START || day_of(r.t) >= PART_END) throw new Error("pmr: a prefiltered row outside the facts range");
    const et = norm_et(r.event_type);
    if (!passes_prefilter(et, r.message)) { skipped.prefilter_extra++; continue; }
    const c = classify(r);
    if (SEVERE_TYPES.includes(et) && !c.facts.some((f) => SEVERITY.has(f.metric))) {
      const why = EWF_SKIP[c.cat];
      if (!why) throw new Error(`pmr: an E / W / F row kept no severity fact under rule category ${c.cat}`);
      skipped[why]++;
      const k = `${et}|${close_sub(normSub(r.subsystem))}`;
      ewf[k] = (ewf[k] || 0) + 1;
    }
    if (c.unparsed) skipped.gradient_unparsed++;
    for (const f of c.facts) {
      check_fact(f);
      if (TALLIED.has(f.metric)) { add(day_of(r.t), f.metric, f.dim, 1); continue; }
      facts.push({ system_id, host_local: r.t, metric_key: f.metric, dim: f.dim, value_num: f.value, rule_version: RULE_VERSION,
        source_id: Number(r.id), source_capture_datetime: g });
    }
  }
  if (!n) throw new Error("pmr: an empty capture group");
  const tallies = [...tally.values()];
  skipped.ewf = Object.fromEntries(Object.entries(ewf).sort(([a], [b]) => (a < b ? -1 : 1)));
  return {
    capture: { system_id, capture_datetime: g, rows_read: n, min_id, max_id, lo, hi, skipped, rule_version: RULE_VERSION, in_range },
    tallies, facts,
  };
}

module.exports = { build_group, new_skipped, cell_class, day_of, HISTORY_START, PART_END };
