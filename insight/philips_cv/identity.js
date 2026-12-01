"use strict";
// Event identity (PLAN-PHILIPS-CV-INSIGHTS.md §8.4, Q32, Q38). Pure.
//
// event_hash = sha256 of the normalised tuple (system_id, host_date, host_time, error_type, num_1,
//   technical_event_id, normCategory(category), norm(description), channel_id, module, source, line),
//   plus norm(message) for uncoded rows. Fields joined by U+001F; NULL as U+001E.
// Out of the identity: memo (raw), the typed memo output (Q38), subsystem_number and thread_name (the old
//   parser's I2 loss): rows that differ only there are occurrences of one identity.
// norm(): tab / CR / LF / FF / VT -> space, then every character outside printable ASCII (code points, so
//   '�' and a real Latin-1 character are both one '?') -> '?', runs of spaces -> one, trim.
//
// Memo reports (Q38, with A2): within one (system, second, identity), the distinct typed outputs
//   (dim -> value) are grouped into reports, fullest first (most dims, then the canonical key). An output
//   joins the first report it AGREES with (no dim both hold with a different value) and SHARES at least
//   one dim with; else it starts a report. An empty output joins the first report. A report's facts are
//   the union of its outputs. So a truncated old copy joins its full copy (19 facts, not 20), conflicting
//   values make two reports, and two units of a biplane (no shared dim) stay two reports (A2).
const crypto = require("crypto");
const { normCategory } = require("./rules");

const SEP = "\u001f";
const NUL = "\u001e";

const norm = (s) => String(s == null ? "" : s)
  .replace(/[\t\r\n\f\v]/g, " ")
  .replace(/[^\x20-\x7E]/gu, "?")
  .replace(/ +/g, " ")
  .trim();

const f = (v) => (v == null ? NUL : String(v));

// row: { system_id, host_date ('YYYY-MM-DD'), host_time ('HH:MM:SS[.ffffff]'), error_type, num_1, code,
//        category, description, channel_id, module, source, line, message }
function identity_string(row) {
  const parts = [f(row.system_id), f(row.host_date), f(row.host_time), f(row.error_type), f(row.num_1), f(row.code),
    normCategory(row.category), norm(row.description), f(row.channel_id), f(row.module), f(row.source), f(row.line)];
  if (row.code == null) parts.push(norm(row.message));
  return parts.join(SEP);
}

const event_hash = (row) => crypto.createHash("sha256").update(identity_string(row), "utf8").digest();

// The text the rules classify (A4): the normalised description, or message for uncoded rows, so every row
// of one identity gets the same facts.
const rule_text = (row) => norm(row.code == null ? row.message : row.description);

// ---------------------------------------------------------------- memo reports
// A typed output's SLOT is what may hold only one value in one report: a counter (metric|unit/counter, its
// value the number) or an inventory field (pcv.inventory|tube_serial, its value the whole dim
// "tube_serial=<hash>", since inventory carries its value in the dim).
const slot = (x) => (x.metric === "pcv.inventory" ? `${x.metric}|${x.dim.split("=")[0]}` : `${x.metric}|${x.dim}`);
const sval = (x) => (x.metric === "pcv.inventory" ? x.dim : x.value);

// output: array of { metric, dim, value } (the memo facts of one row) -> canonical key
const out_key = (out) => JSON.stringify([...out].map((x) => [slot(x), sval(x)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));

// A report (Map slot -> fact) and an output agree if no slot both hold has two values, and share >= 1 slot (A2).
function agrees(report, out) {
  let shared = false;
  for (const x of out) {
    const k = slot(x);
    if (!report.has(k)) continue;
    if (sval(report.get(k)) !== sval(x)) return false;
    shared = true;
  }
  return shared;
}

// outputs: array of outputs (duplicates allowed). Returns { reports: [Map slot -> fact], index: Map out_key -> report }.
function group_reports(outputs) {
  const distinct = new Map();
  for (const o of outputs) distinct.set(out_key(o), o);
  const order = [...distinct.entries()].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const reports = [];
  const index = new Map();
  for (const [k, o] of order) {
    let i = o.length === 0 ? (reports.length ? 0 : -1) : reports.findIndex((r) => agrees(r, o));
    if (i < 0) { reports.push(new Map()); i = reports.length - 1; }
    for (const x of o) reports[i].set(slot(x), x);
    index.set(k, i);
  }
  return { reports, index };
}

module.exports = { norm, identity_string, event_hash, rule_text, out_key, group_reports, agrees, slot, sval, SEP, NUL };
