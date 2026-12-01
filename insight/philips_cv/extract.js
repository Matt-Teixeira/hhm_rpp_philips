"use strict";
// Pure steps of the Philips CV extract (PLAN-PHILIPS-CV-INSIGHTS.md §8.4):
//   group_pass()  one export group's light rows (id, lod, t) -> stretches, spans (clipped to the history),
//                 skip counts, device days with rows; the exports row's numbers.
//   prepare()     one source row (as the day query returns it) -> what the counting needs; the text is
//                 hashed and classified here and goes no further (§8.6).
//   build_day()   one system-day's rows + the spans covering it -> facts + the philips_cv_days numbers.
//   diff()        stored facts vs built facts -> insert / update / delete / keep (rebuild, Q37).
const { event_hash, rule_text } = require("./identity");
const { split_facts, code_key, RULE_VERSION } = require("./rules");
const { stretches, count_rows, STATUSES } = require("./count");

const HISTORY_START = "2026-05-01T00:00:00"; // Q11: no device day before
const PART_END = "2029-01-01T00:00:00";      // migration 010: facts partitions 2026-05 .. 2028-12
const SKIP_KEYS = ["lod", "no_time", "before_history", "outside_partitions", "frozen_day"];
const ERROR_TYPES = new Set(["Error", "Warning", "Information"]);
const VALUED = new Set(["pcv.temperature", "pcv.tube_counter"]);

const day_of = (t) => t.slice(0, 10);
function next_day(d) {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + 1);
  return x.toISOString().slice(0, 10);
}
// Device days a span covers inside the facts partitions. Spans are clipped to HISTORY_START when they are
// made (group_pass), so only the upper end is cut here.
function span_days(s) {
  if (s.lo >= PART_END) return [];
  const last = day_of(s.hi >= PART_END ? "2028-12-31T23:59:59" : s.hi);
  const out = [];
  for (let d = day_of(s.lo); d <= last; d = next_day(d)) out.push(d);
  return out;
}

const new_skipped = () => Object.fromEntries(SKIP_KEYS.map((k) => [k, 0]));

// rows: [{ id: number, lod: boolean, t: string | null }] of ONE group, any order.
function group_pass(rows) {
  const sorted = rows.slice().sort((a, b) => a.id - b.id);
  const skipped = new_skipped();
  const timed = [];
  const days = new Map();
  for (const r of sorted) {
    if (r.lod) { skipped.lod++; continue; }
    if (r.t == null) { skipped.no_time++; continue; }
    timed.push(r);
    if (r.t < HISTORY_START) skipped.before_history++;
    else if (r.t >= PART_END) skipped.outside_partitions++;
    else days.set(day_of(r.t), (days.get(day_of(r.t)) || 0) + 1);
  }
  const st = stretches(timed);
  const spans = st.filter((s) => s.hi >= HISTORY_START)
    .map((s) => ({ stretch: s.stretch, lo: s.lo < HISTORY_START ? HISTORY_START : s.lo, hi: s.hi, id_lo: s.id_lo, id_hi: s.id_hi }));
  const touched = new Set();
  for (const s of spans) for (const d of span_days(s)) touched.add(d);
  return {
    rows_read: sorted.length, max_id: sorted.length ? sorted[sorted.length - 1].id : 0, stretches: st.length,
    spans, days_touched: [...touched].sort(), rows_by_day: days, skipped,
  };
}

// db row -> counting row. Throws on a rule error (the batch is refused).
function prepare(r) {
  const code = r.technical_event_id == null ? null : Number(r.technical_event_id);
  if (r.error_type != null && !ERROR_TYPES.has(r.error_type)) throw new Error("rule error: unknown error_type");
  const base = { system_id: r.system_id, host_date: r.host_date, host_time: r.host_time, error_type: r.error_type, num_1: r.num_1,
    code, category: r.category, description: r.description, channel_id: r.channel_id, module: r.module, source: r.source,
    line: r.line, message: r.message };
  const sf = split_facts({ error_type: r.error_type, category: r.category, code, text: rule_text(base), memo: r.memo });
  return { id: Number(r.id), g: r.g, t: r.t, h: event_hash(base).toString("hex"), own: sf.own, memo: sf.memo,
    code_key: code_key({ code, category: r.category }), error_type: r.error_type || null };
}

// spans: the system's spans covering the day ({ g, stretch, lo, hi, id_lo, id_hi }); rows: prepared rows of
// that day from those spans. -> { facts, day }
function build_day(system_id, day, spans, rows, { rule_version = RULE_VERSION } = {}) {
  const { seconds, facts } = count_rows(spans, rows.filter((r) => day_of(r.t) === day));
  const n = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  let views = 0;
  for (const s of seconds.values()) { n[s.status]++; views += s.views; }
  return {
    facts: facts.map((f) => ({
      system_id, host_local: f.t, event_hash: f.h, occurrence: f.occurrence, metric_key: f.metric, dim: f.dim,
      code_key: f.code_key, error_type: f.error_type, value_num: VALUED.has(f.metric) ? f.value : null, status: f.status,
      rule_version, source_id: f.source.id, source_capture_datetime: f.source.g,
    })),
    day: { system_id, local_day: day, n_exact: n.exact, n_resolved: n.resolved, n_added: n.added, n_split: n.split, n_edge: n.edge, views, rule_version },
  };
}

const fact_key = (f) => `${f.host_local}|${f.event_hash}|${f.occurrence}|${f.metric_key}|${f.dim}`;
// The source too (CV-3 review P2-1): one counted event's facts share one source row and different events have
// different rows, so the stored source must follow the rebuild for (system, capture, source_id) to stay an event key.
const same = (a, b) => a.code_key === b.code_key && (a.error_type || null) === (b.error_type || null)
  && (a.value_num == null ? b.value_num == null : b.value_num != null && Number(a.value_num) === Number(b.value_num))
  && a.status === b.status && Number(a.rule_version) === Number(b.rule_version)
  && String(a.source_id) === String(b.source_id) && a.source_capture_datetime === b.source_capture_datetime;

// existing: stored facts ({ id, ...same fields }); built: build_day facts. Equal rows are left alone
// (their id and extracted_at stay); a changed row is updated in place.
function diff(existing, built) {
  const have = new Map(existing.map((f) => [fact_key(f), f]));
  const out = { insert: [], update: [], delete: [], keep: 0 };
  const seen = new Set();
  for (const f of built) {
    const k = fact_key(f);
    if (seen.has(k)) throw new Error("rule error: one fact key built twice");
    seen.add(k);
    const e = have.get(k);
    if (!e) out.insert.push(f);
    else if (same(e, f)) out.keep++;
    else out.update.push({ ...f, id: e.id });
  }
  for (const [k, e] of have) if (!seen.has(k)) out.delete.push(e);
  return out;
}

module.exports = { group_pass, prepare, build_day, diff, fact_key, span_days, day_of, next_day, new_skipped, HISTORY_START, PART_END, SKIP_KEYS };
