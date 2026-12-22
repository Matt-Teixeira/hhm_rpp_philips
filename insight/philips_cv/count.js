"use strict";
// Stretches, views, counts, statuses and occurrences (PLAN-PHILIPS-CV-INSIGHTS.md §8.4, Q36). Pure.
//
// Times are device wall-clock strings 'YYYY-MM-DDTHH:MM:SS' (seconds; they compare as strings).
//
// stretches(rows): one export group's rows in id order (lod and untimed rows already left out) are cut
//   wherever device time goes UP; each stretch runs newest-first. -> [{ stretch, lo, hi, id_lo, id_hi, n }].
// A view of second s = one stretch, from any group, with lo <= s <= hi: whole if lo < s < hi, edge if s is
//   its lo or hi. Its content = the multiset of elements it holds at s (element = identity + memo report).
// count per element = max(sum over the distinct MAXIMAL whole contents, largest edge content); maximal =
//   not strictly contained in another whole content; but at a split second, the largest content of any
//   view (Q36 "split => the max"). A function of the SET of views: arrival order and capture packaging
//   don't matter.
// status of s: edge (no whole view) | exact (one view, or all whole views equal) | split (an edge view
//   shares its group with another view of s, or holds what no whole view holds) | added (2+ maximal whole
//   contents) | resolved (whole contents nested, not all equal). split / edge: a lower bound; added: a sum.
const { group_reports, out_key } = require("./identity");

const STATUSES = ["exact", "resolved", "added", "split", "edge"];

function stretches(rows) {
  const out = [];
  let cur = null;
  let prev = null;
  for (const r of rows) {
    if (cur === null || r.t > prev) {
      cur = { stretch: out.length, lo: r.t, hi: r.t, id_lo: r.id, id_hi: r.id, n: 0 };
      out.push(cur);
    }
    if (r.t < cur.lo) cur.lo = r.t;
    if (r.t > cur.hi) cur.hi = r.t;
    cur.id_hi = r.id;
    cur.n++;
    prev = r.t;
  }
  return out;
}

const contains = (a, b) => { for (const [k, n] of b) if ((a.get(k) || 0) < n) return false; return true; };
const content_key = (c) => [...c.entries()].sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)).map(([k, n]) => `${k}*${n}`).join(",");

// views: [{ g, whole, content: Map element -> n }] for one second -> { status, counts: Map element -> n }
function count_second(views) {
  const whole = views.filter((v) => v.whole);
  const edge = views.filter((v) => !v.whole);
  const distinct = new Map();
  for (const v of whole) distinct.set(content_key(v.content), v.content);
  const dc = [...distinct.values()];
  const maximal = dc.filter((c) => !dc.some((d) => d !== c && contains(d, c) && !contains(c, d)));
  let status;
  if (!whole.length) status = "edge";
  else if (views.length === 1) status = "exact";
  else if (edge.some((x) => views.some((y) => y !== x && y.g === x.g)) || edge.some((x) => !whole.some((w) => contains(w.content, x.content)))) status = "split";
  else if (maximal.length > 1) status = "added";
  else if (dc.length > 1) status = "resolved";
  else status = "exact";
  const counts = new Map();
  const keys = new Set();
  for (const v of views) for (const k of v.content.keys()) keys.add(k);
  for (const k of keys) {
    let sum = 0;
    for (const c of maximal) sum += c.get(k) || 0;
    let e = 0;
    for (const v of edge) e = Math.max(e, v.content.get(k) || 0);
    // split (Q36): the max over every view, whole or edge; a lower bound (Codex CV-2 P2-2)
    const n = status === "split" ? Math.max(e, ...whole.map((v) => v.content.get(k) || 0)) : Math.max(sum, e);
    if (n > 0) counts.set(k, n);
  }
  return { status, counts };
}

// Which stretch of its group holds row r (spans of one system: [{ g, stretch, lo, hi, id_lo, id_hi }]).
function span_index(spans) {
  const by = new Map();
  for (const s of spans) {
    if (!by.has(s.g)) by.set(s.g, []);
    by.get(s.g).push(s);
  }
  for (const l of by.values()) l.sort((a, b) => a.id_lo - b.id_lo);
  return (r) => {
    const l = by.get(r.g) || [];
    for (const s of l) if (r.id >= s.id_lo && r.id <= s.id_hi) return s;
    throw new Error(`source row ${r.id} of an extracted group lies in none of its spans`);
  };
}

const fact_order = (a, b) => (a.metric < b.metric ? -1 : a.metric > b.metric ? 1 : a.dim < b.dim ? -1 : a.dim > b.dim ? 1 : 0);

// One system's rows of some seconds + the spans that cover them -> per second: status, views, facts.
// rows: [{ id, g, t, h (hex), own: [facts], memo: [facts], code_key, error_type }]
// -> { seconds: Map t -> { status, views }, facts: [{ t, h, occurrence, metric, dim, value, code_key, error_type, status, source }] }
function count_rows(spans, rows) {
  const span_of = span_index(spans);
  const by_t = new Map();
  for (const r of rows) {
    if (!by_t.has(r.t)) by_t.set(r.t, []);
    by_t.get(r.t).push(r);
  }
  const seconds = new Map();
  const facts = [];
  for (const [t, rs] of [...by_t.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    // reports per identity at this second, then each row's element
    const by_h = new Map();
    for (const r of rs) {
      if (!by_h.has(r.h)) by_h.set(r.h, []);
      by_h.get(r.h).push(r);
    }
    const reports = new Map();
    const element_rows = new Map();
    for (const [h, hr] of by_h) {
      const own = JSON.stringify(hr[0].own.map((f) => [f.metric, f.dim, f.value]));
      for (const r of hr) {
        if (JSON.stringify(r.own.map((f) => [f.metric, f.dim, f.value])) !== own || r.code_key !== hr[0].code_key || r.error_type !== hr[0].error_type) {
          throw new Error("rule error: two rows of one identity give different facts");
        }
      }
      const g = group_reports(hr.map((r) => r.memo));
      reports.set(h, g);
      for (const r of hr) {
        r.el = `${h}#${g.index.get(out_key(r.memo))}`;
        if (!element_rows.has(r.el)) element_rows.set(r.el, []);
        element_rows.get(r.el).push(r);
      }
    }
    // views: every span covering t; content = its rows at t
    const views = spans.filter((s) => s.lo <= t && t <= s.hi).map((s) => ({ s, g: s.g, whole: s.lo < t && t < s.hi, content: new Map() }));
    for (const r of rs) {
      const s = span_of(r);
      const v = views.find((x) => x.s === s);
      if (!v) throw new Error(`source row ${r.id} at ${t} outside its span`);
      v.content.set(r.el, (v.content.get(r.el) || 0) + 1);
    }
    const { status, counts } = count_second(views);
    seconds.set(t, { status, views: views.length });
    // occurrences: per (identity, metric, dim), reports in their order
    for (const [h, g] of [...reports.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const ctr = new Map();
      const head = by_h.get(h)[0];
      for (let ri = 0; ri < g.reports.length; ri++) {
        const el = `${h}#${ri}`;
        const n = counts.get(el) || 0;
        if (!n) continue;
        const src = element_rows.get(el).slice().sort((a, b) => (a.g < b.g ? -1 : a.g > b.g ? 1 : a.id - b.id));
        const fs = [...head.own, ...[...g.reports[ri].values()].sort(fact_order)];
        for (let k = 1; k <= n; k++) {
          const source = src[Math.min(k, src.length) - 1];
          for (const f of fs) {
            const key = `${f.metric}|${f.dim}`;
            const occurrence = (ctr.get(key) || 0) + 1;
            ctr.set(key, occurrence);
            facts.push({ t, h, occurrence, metric: f.metric, dim: f.dim, value: f.value, code_key: head.code_key, error_type: head.error_type, status, source });
          }
        }
      }
    }
  }
  return { seconds, facts };
}

module.exports = { stretches, count_second, count_rows, span_index, contains, content_key, STATUSES };
