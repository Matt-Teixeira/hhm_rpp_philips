"use strict";
// Synthetic Philips CV source rows for the tests (no device data). Symbols stand for events; each symbol is
// an Error row with its own synthetic code, so pcv.error facts with dim = that code count its occurrences.
const { group_pass, prepare, build_day, diff, span_days, day_of, next_day } = require("../extract");
const { process_batch, new_stats, LIGHT_SQL, DAY_ROWS_SQL, ATTACHED_SQL, gkey } = require("../load");
const { MEMO_CODES } = require("../rules");
const { merge_pending } = require("../pending");

const DAY = "2026-11-03";
const code_of = (sym) => 990000000 + [...sym].reduce((s, c) => s * 131 + c.charCodeAt(0), 7) % 9999999;

// t: 'HH:MM:SS' on DAY, or a full 'YYYY-MM-DDTHH:MM:SS'; e: symbol or a full row override.
function row(t, e, extra = {}) {
  const full = t.length === 8 ? `${DAY}T${t}` : t;
  const base = typeof e === "string"
    ? { error_type: "Error", technical_event_id: code_of(e), category: "Acquisition", description: `Synthetic event ${e}` }
    : e;
  return { host_date: full.slice(0, 10), host_time: full.slice(11), t: full, num_1: null, channel_id: null, module: null, source: null,
    line: null, message: null, memo: null, lod: false, subsystem_number: null, thread_name: null, ...base, ...extra };
}

let NEXT_ID = 1000;
// An export group: rows in file (= id) order.
function group(system_id, g, rows) {
  return { system_id, g, rows: rows.map((r) => ({ ...r, id: NEXT_ID++, system_id, g })) };
}

// The memo SELECT of DAY_ROWS_SQL, in JS (the fake source applies it like the query).
const memo_of = (r) => (MEMO_CODES.includes(r.technical_event_id) && (r.error_type == null || r.error_type === "Information") ? r.memo : null);

// Pure pipeline: every group's spans; every row prepared; every day built. -> { facts, days }
function run(groups, { days = null } = {}) {
  const spans = [];
  for (const gr of groups) {
    const gp = group_pass(gr.rows.map((r) => ({ id: r.id, lod: r.lod, t: r.t })));
    for (const s of gp.spans) spans.push({ ...s, g: gr.g });
  }
  const rows = groups.flatMap((gr) => gr.rows.filter((r) => !r.lod && r.t).map((r) => prepare({ ...r, id: String(r.id), memo: memo_of(r) })));
  const all_days = days || [...new Set(spans.flatMap(span_days))].sort();
  const facts = [];
  const out_days = [];
  for (const d of all_days) {
    const cover = spans.filter((s) => s.lo < `${next_day(d)}T00:00:00` && s.hi >= `${d}T00:00:00`);
    const b = build_day("SME00001", d, cover, rows.filter((r) => day_of(r.t) === d));
    facts.push(...b.facts);
    out_days.push(b.day);
  }
  return { facts, days: out_days, spans };
}

const count = (facts, sym) => facts.filter((f) => f.metric_key === "pcv.error" && f.dim === String(code_of(sym))).length;
const status_at = (facts, t) => [...new Set(facts.filter((f) => f.host_local === (t.length === 8 ? `${DAY}T${t}` : t)).map((f) => f.status))];
const key_set = (facts) => facts.map((f) => `${f.host_local}|${f.event_hash}|${f.occurrence}|${f.metric_key}|${f.dim}|${f.value_num}|${f.status}`).sort();

function shuffle(a, seed = 1) {
  const x = a.slice();
  let s = seed;
  for (let i = x.length - 1; i > 0; i--) { s = (s * 16807) % 2147483647; const j = s % (i + 1); [x[i], x[j]] = [x[j], x[i]]; }
  return x;
}

// ---------------------------------------------------------------- the DB path, in memory
// A fake source (log.philips_cv_eventlog) answering the queries process_batch runs. bounds: the attached
// partitions' bounds, or a function (n = how many times they were read before, sqls = queries so far) -> bounds.
function fake_conn(source_groups, { bounds = ["DEFAULT"] } = {}) {
  const all = source_groups.flatMap((gr) => gr.rows);
  const sqls = [];
  let reads = 0;
  return {
    async any(sql, p) {
      sqls.push(sql);
      if (sql === ATTACHED_SQL) return (typeof bounds === "function" ? bounds(reads++, sqls) : bounds).map((b) => ({ b }));
      if (sql === LIGHT_SQL) return all.filter((r) => r.system_id === p[0] && r.g === p[1]).map((r) => ({ id: String(r.id), lod: r.lod, t: r.t }));
      if (sql === DAY_ROWS_SQL) {
        const [sys, gs, los, his, days] = p;
        const out = [];
        for (let i = 0; i < gs.length; i++) {
          for (const r of all) {
            if (r.system_id === sys && r.g === gs[i] && r.id >= los[i] && r.id <= his[i] && days.includes(r.host_date) && !r.lod && r.t) {
              out.push({ ...r, id: String(r.id), memo: memo_of(r) });
            }
          }
        }
        return out;
      }
      throw new Error("fake_conn: unexpected SQL");
    },
  };
}

// A store with db_store's semantics (ids kept, diff applied, frozen days, skipped) over Maps.
function fake_store() {
  let next = 1;
  const st = { exports: new Map(), spans: new Map(), facts: new Map(), days: new Map(), pending: {} };
  return {
    st,
    async exports(keys) { return new Map(keys.map((k) => [gkey(k.system_id, k.g), st.exports.get(gkey(k.system_id, k.g))]).filter((x) => x[1])); },
    async put_group(system_id, g, gp) {
      const k = gkey(system_id, g);
      const old = st.spans.get(k) || [];
      st.exports.set(k, { rows_read: gp.rows_read, max_id: gp.max_id, stretches: gp.stretches, days_touched: gp.days_touched.length, skipped: { ...gp.skipped } });
      st.spans.set(k, gp.spans.map((s) => ({ ...s, g, system_id })));
      return old;
    },
    async set_skipped(system_id, g, skipped) { st.exports.get(gkey(system_id, g)).skipped = { ...skipped }; },
    async spans(system_id, first, last) {
      return [...st.spans.values()].flat().filter((s) => s.system_id === system_id && s.lo < `${next_day(last)}T00:00:00` && s.hi >= `${first}T00:00:00`);
    },
    async existing(system_id, days) {
      return { facts: [...st.facts.values()].filter((f) => f.system_id === system_id && days.includes(day_of(f.host_local))),
        days: new Map([...st.days.values()].filter((d) => d.system_id === system_id && days.includes(d.local_day)).map((d) => [d.local_day, d])) };
    },
    async write_day(d, built) {
      for (const f of d.delete) st.facts.delete(f.id);
      for (const f of d.update) st.facts.set(f.id, { ...f });
      for (const f of d.insert) { const id = String(next++); st.facts.set(id, { ...f, id }); }
      if (built) st.days.set(`${built.day.system_id}|${built.day.local_day}`, { ...built.day, frozen: false, frozen_touches: 0 });
    },
    async record_pending(system_id, days) { st.pending = merge_pending(st.pending, system_id, days); },
    async frozen_touch(system_id, day) {
      const k = `${system_id}|${day}`;
      const d = st.days.get(k) || { system_id, local_day: day, frozen_touches: 0 };
      st.days.set(k, { ...d, frozen: true, frozen_touches: d.frozen_touches + 1 });
    },
  };
}

async function batch(store, source_groups, groups, { bounds = ["DEFAULT"] } = {}) {
  const stats = new_stats("test");
  await process_batch(fake_conn(source_groups, { bounds }), store, groups.map((g) => ({ system_id: g.system_id, g: g.g })), { stats });
  return stats;
}

module.exports = { DAY, row, group, run, count, status_at, key_set, shuffle, code_of, fake_conn, fake_store, batch, memo_of };
