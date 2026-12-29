"use strict";
// The closed vocabularies a stored Philips MRI key may hold, and the redaction every check report goes through
// (Codex MRI round 2 P2-7). A check exists to catch a broken writer, so its report must stay safe when the writer
// stored anything at all: a dim, label or system id outside the reviewed lists is printed as UNREVIEWED, never
// as its text. Reviewed data only (allow-lists, key lists, the rules' fixed dims), no logic of the extract.
const { DIMS, SEVERITY } = require("./rules");
const FAMILIES = require("./allow_families");
const SUBSYSTEMS = require("./allow_subsystems");
const STT_KEYS = require("./stt_keys");
const { RMMU_EVENTS } = require("./magnet");

const UNREVIEWED = "<unreviewed>";
const RMMU_NAMES = new Set(Object.values(RMMU_EVENTS));
// An internal system id is SME and five digits (all 23 Philips MRI systems; Codex MRI round 3 P2-1: an uppercase word
// is not an id). Digits carry no text, so such an id is printed; any other value is UNREVIEWED.
const SYSTEM_ID = /^SME\d{5}$/;
const CAPTURE_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

// metric, dim -> inside the closed vocabulary?
function dim_ok(metric, dim) {
  if (typeof dim !== "string") return false;
  if (SEVERITY.has(metric)) {
    if (FAMILIES.has(dim)) return true;
    const i = dim.indexOf("|");
    const [sub, rest] = [dim.slice(0, i), dim.slice(i + 1)];
    return i > 0 && rest === "other" && (sub === "other" || SUBSYSTEMS.has(sub));
  }
  if (metric === "pmr.trace") {
    const m = /^([IS])\|(.+)$/.exec(dim);
    return !!m && (m[2] === "other" || SUBSYSTEMS.has(m[2]));
  }
  if (metric === "pmr.magnet_event") return RMMU_NAMES.has(dim);
  if (metric === "pmr.magnet_selftest") return dim === "other" || STT_KEYS.has(dim);
  return own(DIMS, metric) && DIMS[metric].includes(dim);
}

// own keys only (Codex MRI round 4 P2-2: a metric named "constructor" found Object's, and its lookup threw)
const own = (o, k) => typeof k === "string" && Object.prototype.hasOwnProperty.call(o, k);
const metric_ok = (m) => typeof m === "string" && (SEVERITY.has(m) || m === "pmr.trace" || m === "pmr.magnet_event" || m === "pmr.magnet_selftest" || own(DIMS, m));
const safe_system = (s) => (typeof s === "string" && SYSTEM_ID.test(s) ? s : UNREVIEWED);
const safe_metric = (m) => (metric_ok(m) ? m : UNREVIEWED);
// a capture time (ISO UTC, as the checks format it) and a source row id (digits)
const safe_capture = (g) => (typeof g === "string" && CAPTURE_TS.test(g) ? g : UNREVIEWED);
const safe_source_id = (id) => (/^\d{1,19}$/.test(String(id)) ? String(id) : UNREVIEWED);
const safe_dim = (metric, dim) => (metric_ok(metric) && dim_ok(metric, dim) ? dim : UNREVIEWED);
// a severity subsystem (the part before '|')
const safe_sub = (sub) => (sub === "other" || SUBSYSTEMS.has(sub) ? sub : UNREVIEWED);
// a family label: the reviewed wording, or exactly the bare family of a reviewed dim
function safe_label(dim_key, label, labels) {
  if (!dim_ok("pmr.error", dim_key)) return UNREVIEWED;
  if (labels.has(dim_key)) return label === labels.get(dim_key) ? label : UNREVIEWED;
  return label === dim_key.slice(dim_key.indexOf("|") + 1) ? label : UNREVIEWED;
}

// A report row with every free-text-capable field redacted: system_id, metric_key, dim (by its metric), dim_key and
// label (families). Numbers, days and timestamps come from typed columns and pass as they are.
function redact_row(r, labels) {
  const out = { ...r };
  if ("system_id" in out) out.system_id = safe_system(out.system_id);
  if ("dim" in out) out.dim = safe_dim(r.metric_key, r.dim);
  if ("metric_key" in out) out.metric_key = safe_metric(out.metric_key);
  if ("label" in out) out.label = safe_label(r.dim_key, r.label, labels);
  if ("dim_key" in out) out.dim_key = dim_ok("pmr.error", r.dim_key) ? r.dim_key : UNREVIEWED;
  return out;
}

// A cell key (Codex MRI round 4 P2-2): the tuple serialised, never a '|'-joined string. A '|' inside a stored system id
// or dim used to shift the fields of a split key: a fact's metric was read from its system id (and skipped as a
// severity fact), and two different tuples could serialise to one key. Numbers become text (a SQL count row and the
// extract's value compare equal); null stays null.
const cell_key = (...parts) => JSON.stringify(parts.map((p) => (typeof p === "number" ? String(p) : p === undefined ? null : p)));
function cell_parts(k) {
  try {
    const a = JSON.parse(k);
    return Array.isArray(a) ? a : [];
  } catch (_) {
    return [];
  }
}

// a cell key [system, day, metric, dim] -> 'system|day|metric|dim' for a report, every part redacted (output only)
function redact_cell_key(k) {
  const [sys, day, metric, dim] = cell_parts(k);
  return [safe_system(sys), typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : UNREVIEWED, safe_metric(metric), safe_dim(metric, dim)].join("|");
}

// Everything the CLI prints goes through this (Codex MRI round 4 P2-3): a copy in which every "system" and "system_id"
// field, and every entry of a "systems" list, follows safe_system. The range a --system filter echoes, a reconcile
// plan's differ rows and the derive's daily stats used to print the stored or typed id as it was. The objects the
// queries and repairs use are not touched: this runs on the printed copy only.
const ID_FIELDS = new Set(["system", "system_id"]);
function redact_out(x) {
  if (Array.isArray(x)) return x.map(redact_out);
  if (!x || typeof x !== "object" || x instanceof Date) return x;
  const o = {};
  for (const [k, v] of Object.entries(x)) {
    if (ID_FIELDS.has(k) && v !== null && v !== undefined) o[k] = safe_system(v);
    else if (k === "systems" && Array.isArray(v)) o[k] = v.map(safe_system);
    else o[k] = redact_out(v);
  }
  return o;
}

module.exports = { redact_out, cell_key, cell_parts, own, UNREVIEWED, SYSTEM_ID, dim_ok, metric_ok, safe_system, safe_metric, safe_capture, safe_source_id, safe_dim, safe_sub, safe_label, redact_row, redact_cell_key, RMMU_NAMES };
