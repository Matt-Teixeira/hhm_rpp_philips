"use strict";
// Philips MRI classification rules (PLAN-PHILIPS-MRI-INSIGHTS.md §9.1; codes plan Q11-Q25, AGREED 2026-12-28).
// The block between the BEGIN / END markers is ~/philips_mri_evidence/mri2a/mapping.js lines 10-99 VERBATIM
// (test: rules.test.js "classifier = mapping.js"); first match wins. It runs on mask(message), in memory (Q21).
// What MRI-2 adds below the block:
//   REGISTRY      the 16 pmr.* metrics as migration 013 writes them (the extract refuses a different catalog);
//   WATCH         metrics the draft rules name but v1 does not keep (codes plan §2): dropped;
//   TALLIED       metrics counted per capture x day, not stored per line (pmr.image; pmr.trace comes from SQL);
//   close_sub() / close_dim()  dims through the reviewed allow-lists, else 'other' (Q19, plan §8.2);
//   gradient_value()           a gradient line's maximum, parsed from the raw line in memory (Q17);
//   NEEDLES       the prefilter: the I / S rows a rule can turn into a fact contain one of these words (plan §9.1);
//   classify()    { rule, cat, facts: [{ metric, dim, value }] } for one source row. No text leaves it but fixed
//                 words and allow-listed dims.
// PHI (Q5, Q21): nothing here returns message text; the masked template stays inside classify().
const { mask } = require("./mask");
const FAMILIES = require("./allow_families");
const SUBSYSTEMS = require("./allow_subsystems");

// ---------------------------------------------------------------- BEGIN mri2a/mapping.js lines 10-99
// --- normalising ---------------------------------------------------------------------------------------------------
function normSub(s) {
  const t = String(s || "").replace(/(_win_cs)?\.exe$/i, "").replace(/_prserver$/i, "");
  return t.toLowerCase();
}

// family(tmpl): the stable part of a message, from the message itself.
function family(tmpl) {
  let t = String(tmpl || "");
  if (/^(MRLog\(data\): )?>/.test(t)) return "<cont>";
  t = t.replace(/^MRLog\(data\):\s*/, "");
  let lead = "";
  const p = /^<(hex|id|w)>:?\s+(?=[A-Za-z_*\[{])/.exec(t);
  if (p) { lead = `<${p[1]}> `; t = t.slice(p[0].length); }
  return lead + family0(t);
}
function family0(t) {
  let m;
  if ((m = /^Oid = #; Eid = #; Tnm = [^;]*; ([A-Za-z][\w.]*)/.exec(t))) return "net:" + m[1].slice(0, 60);
  if (/^Oid = #/.test(t)) return "net:?";
  if ((m = /^\{MSG (\w+) (\S+) \}/.exec(t))) return `MSG ${m[2]}`;
  if ((m = /^([A-Za-z_][\w.#-]*\([^)]*\)):/.exec(t))) return m[1];
  if ((m = /^([A-Za-z_][\w.#-]*\([^)]*\))/.exec(t))) return m[1];
  if ((m = /^([A-Za-z_][\w#]*)::/.exec(t))) return m[1] + "::";
  if (/^\[ ?#\]/.test(t)) return "[#]";
  if ((m = /^([A-Za-z_][\w.#-]*):/.exec(t))) return m[1] + ":";
  if ((m = /^([A-Za-z_*][\w#-]*( [A-Za-z_][\w#-]*)?)/.exec(t))) return m[1];
  return "<other>";
}

// --- rules ---------------------------------------------------------------------------------------------------------
// [id, test(row) -> bool, cat, facts(row) -> [{metric, dim}]]. Tested in order; the first match wins.
// row: { et, sub (normalised), fam, t (template), g (group_1) }
const F = (metric, dim = "") => ({ metric, dim });
const sev = (r) => (r.et === "E" ? "pmr.error" : r.et === "W" ? "pmr.warning" : "pmr.fatal");
const sevDim = (r) => `${r.sub}|${r.fam}`;
const EWF = (r) => r.et === "E" || r.et === "W" || r.et === "F";

const RULES = [
  // continuation lines of a wrapped message: counted once, on the head line
  ["continuation", (r) => /^(MRLog\(data\): )?>/.test(r.t), "continuation", () => []],
  // DICOM dataset dumps written line by line (tag, attribute, { value }; braces; bare values): trace, not errors.
  // The values are masked here and never read by a rule.
  ["dicom_dump", (r) => /^(MRLog\(data\): )?(<hex> <hex> |\{|\}|-?#(\.#)?$|<q>$)/.test(r.t), "dump", () => []],
  // the ignore list (Q14): chronic, constant on most systems, no signal
  ["ign_resp_sensor", (r) => r.et === "W" && /^MAOBJSY_M\(get_resp_samples\): could not get any RESP samples/.test(r.t), "ignore", () => []],
  ["ign_alertservice_xml", (r) => r.sub === "alertservice" && /The root element is missing/.test(r.t), "ignore", () => []],
  ["ign_support_connect", (r) => /^Philips Support Connect\(Logs\)/.test(r.t), "ignore", () => []],
  ["ign_ipc_buffer", (r) => /^IPIPCMSG_get_string: string buffer is too small/.test(r.t), "ignore", () => []],
  ["ign_sw_options", (r) => /^Options\(events\): Options::SetOptions Warning: Input SW option vector empty/.test(r.t), "ignore", () => []],
  ["ign_am_button", (r) => /^AIBo\(H_PCSW_AIBO_EVENT_HANDLER_AM\): (Pressed|Released) AM Button/.test(r.t), "ignore", () => []],
  // spectrometer console echo (VxWorks), logged as E: boot / link chatter, not errors (Q16)
  ["vx_console", (r) => /^VXWORKS\(CONSOLE\)/.test(r.t), "console", () => []],
  // spectrometer task crash: one fact per dump, the dump lines are trace
  ["mpex_suspended", (r) => /^SUSPEND_MONITOR\(DUMP\): =+ Task \S+ \(<hex>\) is suspended/.test(r.t), "fatal",
    (r) => [...(EWF(r) ? [F(sev(r), sevDim(r))] : []), F("pmr.spectrometer", "task_suspended")]],
  ["mpex_dump", (r) => /^SUSPEND_MONITOR\(DUMP\)/.test(r.t), "trace", () => []],
  ["vx_exception", (r) => /^VXWORKS\(EXCEPTION\)/.test(r.t) && EWF(r), "error", (r) => [F(sev(r), sevDim(r)), F("pmr.spectrometer", "exception")]],
  // named hardware / physiology / coil facts (also counted as E/W/F when they are)
  ["das_hw_error", (r) => /^DAS\(Device\): .*Hardware Error/.test(r.t), "hw",
    (r) => [...(EWF(r) ? [F(sev(r), sevDim(r))] : []), F("pmr.hw", "das_hw_error")]],
  ["fek_powered_down", (r) => /while FEK is powered down/.test(r.t), "hw",
    (r) => [...(EWF(r) ? [F(sev(r), sevDim(r))] : []), F("pmr.hw", "fek_powered_down")]],
  ["receivers_not_warm", (r) => /connected receivers NOT WARMED UP/.test(r.t), "coil",
    (r) => [...(EWF(r) ? [F(sev(r), sevDim(r))] : []), F("pmr.coil", "receivers_not_warmed_up")]],
  ["physio_battery", (r) => /(battery state is low|Battery (low|empty))/i.test(r.t), "physio",
    (r) => [...(EWF(r) ? [F(sev(r), sevDim(r))] : []), F("pmr.physio", "battery_low")]],
  ["dicom_worklist", (r) => EWF(r) && /WORKLIST/i.test(r.t), "connectivity", (r) => [F(sev(r), sevDim(r)), F("pmr.connectivity", "worklist")]],
  ["dicom_export", (r) => EWF(r) && /DICOM : (ExportConver|FormatConver|Imageprocessor)/.test(r.t), "connectivity",
    (r) => [F(sev(r), sevDim(r)), F("pmr.connectivity", "dicom_export")]],
  ["dicom_other", (r) => EWF(r) && /\b(DICOM|Dicom)\b.*\b(fail|Fail|error|Error|reject|Reject|abort|Abort|timeout|Timeout)/.test(r.t), "connectivity",
    (r) => [F(sev(r), sevDim(r)), F("pmr.connectivity", "dicom_other")]],
  // every other Error / Warning / Fatal row: the severity metric, dim = subsystem|family
  ["ewf", (r) => EWF(r), "ewf", (r) => [F(sev(r), sevDim(r))]],

  // --- Information / Status rows: named activity facts ------------------------------------------------------------
  ["scan_acq", (r) => r.sub === "oc-scan-engine" && /^SingleScan ChangesState from Measuring to AcqCompleted/.test(r.t), "use", () => [F("pmr.scan")]],
  ["scan_aborted", (r) => r.sub === "oc-scan-engine" && /^SingleScan ChangesState from \w+ to (AcqAborted|Aborted)\b/.test(r.t), "use", () => [F("pmr.scan_aborted")]],
  ["scanset_acq", (r) => r.sub === "oc-scan-engine" && /^ScanSet ChangesState from Running to AcqCompleted/.test(r.t), "use", () => [F("pmr.scanset")]],
  ["recon_output", (r) => r.sub === "recon" && /^\[ ?#\] #:#:# Recon output in db/.test(r.t), "recon", () => [F("pmr.recon_job")]],
  ["image_produced", (r) => r.sub === "recon" && /^\[ ?#\] #:#:# Image produced: /.test(r.t), "recon", () => [F("pmr.image")]],
  ["grad_temp", (r) => r.sub === "oc-scan-engine" && /^\*? ?hotspot max temps\[ ?#\]: /.test(r.t), "thermal", () => [F("pmr.gradient_temp", "hotspot")]],
  ["grad_load", (r) => r.sub === "oc-scan-engine" && /^max loads\[ ?#\]: /.test(r.t), "thermal", () => [F("pmr.gradient_load", "max")]],
  ["prep_dur", (r) => /^PREPDUR: /.test(r.t), "prep", (r) => [F("pmr.prep_ms", (/^PREPDUR: ([A-Za-z_ #-]+?)(-#)?: took/.exec(r.t) || [, "other"])[1].trim().replace(/\s+/g, "_").slice(0, 30))]],
  ["shim", (r) => /^(SetShims: |read shim\[)/.test(r.t), "shim", () => []],
  // magnet chatter in the scanner log: Magnet Health owns the magnet series (plan Q1)
  ["magnet_meu", (r) => /^MAGNET\(MEU\)/.test(r.t), "magnet", () => []],
  // everything else: trace (counted only in the daily per-subsystem I / S totals, plan Q6)
  ["trace", () => true, "trace", () => []],
];
// ---------------------------------------------------------------- END mri2a/mapping.js lines 10-99

const RULE_VERSION = 1;

// [key, category, value_kind, unit, model_specific]: migration 013 §7, in its order.
const REGISTRY = [
  ["pmr.error", "reliability", "event", null, false],
  ["pmr.warning", "reliability", "event", null, false],
  ["pmr.fatal", "reliability", "event", null, false],
  ["pmr.spectrometer", "reliability", "event", null, false],
  ["pmr.hw", "reliability", "event", null, false],
  ["pmr.coil", "reliability", "event", null, false],
  ["pmr.physio", "reliability", "event", null, false],
  ["pmr.connectivity", "reliability", "event", null, false],
  ["pmr.magnet_event", "reliability", "event", null, false],
  ["pmr.magnet_selftest", "reliability", "event", null, false],
  ["pmr.scan", "utilization", "event", null, false],
  ["pmr.scan_aborted", "utilization", "event", null, false],
  ["pmr.image", "utilization", "event", null, false],
  ["pmr.trace", "utilization", "event", null, false],
  ["pmr.gradient_load", "utilization", "gauge", "%", true],
  ["pmr.gradient_temp", "environment", "gauge", "°C", true],
].map(([key, category, value_kind, unit, model_specific]) => ({ key, category, value_kind, unit, model_specific, version: RULE_VERSION }));

const WATCH = Object.freeze(new Set(["pmr.scanset", "pmr.recon_job", "pmr.prep_ms"])); // codes plan §2: not v1
const TALLIED = Object.freeze(new Set(["pmr.image"]));
const SEVERITY = Object.freeze(new Set(["pmr.error", "pmr.warning", "pmr.fatal"]));
const GRADIENT = Object.freeze(new Set(["pmr.gradient_temp", "pmr.gradient_load"]));

// Fixed dims of the named metrics (codes plan §1); a severity dim is <subsystem>|<family> from the allow-lists.
const DIMS = Object.freeze({
  "pmr.scan": [""], "pmr.scan_aborted": [""], "pmr.image": [""],
  "pmr.gradient_temp": ["hotspot"], "pmr.gradient_load": ["max"],
  "pmr.spectrometer": ["task_suspended", "exception"], "pmr.hw": ["das_hw_error", "fek_powered_down"],
  "pmr.coil": ["receivers_not_warmed_up"], "pmr.physio": ["battery_low"],
  "pmr.connectivity": ["worklist", "dicom_export", "dicom_other"],
});

const close_sub = (sub) => (SUBSYSTEMS.has(sub) ? sub : "other");
function close_dim(dim) {
  if (FAMILIES.has(dim)) return dim;
  return `${close_sub(dim.split("|", 1)[0])}|other`;
}

// A gradient line's maximum, from the raw line (the mask turned digits into '#'). The payload after the first "]:"
// must be exactly the expected channels with their unit and nothing else (Codex MRI-1/2 P2-3): 4 temperatures
// "<n> deg" (hotspot max temps[i]: ...) or 3 loads "<n>%" (max loads[i]: ...); [i] is a channel index, not a
// count (review1/out/01: every line on 2026-12-27 has that shape). Anything else -> null (gradient_unparsed).
const GRAD_SHAPE = Object.freeze({
  "pmr.gradient_temp": /^\s*(-?\d+(?:\.\d+)?)\s*deg\s+(-?\d+(?:\.\d+)?)\s*deg\s+(-?\d+(?:\.\d+)?)\s*deg\s+(-?\d+(?:\.\d+)?)\s*deg\s*$/,
  "pmr.gradient_load": /^\s*(-?\d+(?:\.\d+)?)\s*%\s*(-?\d+(?:\.\d+)?)\s*%\s*(-?\d+(?:\.\d+)?)\s*%\s*$/,
});
function gradient_value(raw, metric) {
  const re = GRAD_SHAPE[metric];
  const s = String(raw == null ? "" : raw);
  const at = s.indexOf("]:");
  if (!re || at < 0) return null;
  const m = re.exec(s.slice(at + 2));
  return m ? Math.max(...m.slice(1).map(Number)) : null;
}

// Prefilter (plan §9.1): an I / S row reaches classify() only if its message contains one of these words
// (case-insensitive: SQL ILIKE). One word each, so a tab or double space in the raw line cannot hide it.
// The mask joins letters in one way only: it deletes unpaired quote characters (mask.js SENSITIVE), so the
// prefilter looks at the message with every QUOTES character deleted (SQL: translate(message, QUOTES, '')): a
// superset of what the mask can join (Codex MRI-1/2 P2-1). Digits, GUIDs and 0x values become placeholders in
// '<...>' or '#', which cannot join two letter runs. rules.test.js proves every rule that can keep a fact on an
// I / S row requires its word, also with a quote inserted anywhere in it.
const NEEDLES = Object.freeze(["changesstate", "produced", "hotspot", "loads", "suspended", "hardware", "fek", "warmed", "battery"]);
const QUOTES = "\"\u201c\u201d\u00ab\u00bb"; // " “ ” « » : mask.js /["“”«»]/g
const QUOTES_RE = new RegExp(`[${QUOTES}]`, "g");
const SEVERE_TYPES = Object.freeze(["E", "W", "F"]);
// event_type as SQL btrim(event_type, E' \t\r\n') gives it (ET_SQL); JS trim() would also strip other whitespace.
const ET_SQL = (col = "event_type") => `btrim(${col}, E' \\t\\r\\n')`;
const norm_et = (s) => String(s == null ? "" : s).replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
const prefilter_text = (raw) => String(raw == null ? "" : raw).replace(QUOTES_RE, "").toLowerCase();
const passes_prefilter = (event_type, raw) => SEVERE_TYPES.includes(norm_et(event_type))
  || NEEDLES.some((w) => prefilter_text(raw).includes(w));

// row: { event_type, subsystem, message } (raw, in memory). -> { rule, cat, facts: [{ metric, dim, value }] }
// facts: the kept v1 facts (WATCH dropped), dims closed, gradient values parsed; a gradient line without a value
// keeps no gradient fact (rule 'gradient_unparsed' is reported by the extract as a skip).
function classify(row) {
  const r = { et: norm_et(row.event_type), sub: normSub(row.subsystem), g: "", t: mask(row.message) };
  r.fam = family(r.t);
  let hit = null;
  for (const [id, test, cat, facts] of RULES) if (test(r)) { hit = { rule: id, cat, raw: facts(r) }; break; }
  const out = [];
  let unparsed = false;
  for (const f of hit.raw) {
    if (WATCH.has(f.metric)) continue;
    if (SEVERITY.has(f.metric)) { out.push({ metric: f.metric, dim: close_dim(f.dim), value: null }); continue; }
    if (GRADIENT.has(f.metric)) {
      const v = gradient_value(row.message, f.metric);
      if (v === null) { unparsed = true; continue; }
      out.push({ metric: f.metric, dim: f.dim, value: v });
      continue;
    }
    out.push({ metric: f.metric, dim: f.dim, value: null });
  }
  return { rule: hit.rule, cat: hit.cat, unparsed, facts: out };
}

// Every kept fact against the closed vocabularies; throws on anything else (the extract stops, nothing is written).
function check_fact(f) {
  if (SEVERITY.has(f.metric)) {
    if (!FAMILIES.has(f.dim) && !/^[^|]+\|other$/.test(f.dim)) throw new Error(`pmr: severity dim outside the allow-list (${f.metric})`);
    const sub = f.dim.split("|", 1)[0];
    if (sub !== "other" && !SUBSYSTEMS.has(sub)) throw new Error(`pmr: subsystem outside the allow-list (${f.metric})`);
  } else if (!(DIMS[f.metric] || []).includes(f.dim)) {
    throw new Error(`pmr: unknown metric or dim (${f.metric})`);
  }
  if (GRADIENT.has(f.metric) !== (f.value !== null && Number.isFinite(f.value))) throw new Error(`pmr: value rule (${f.metric})`);
  return f;
}

// pmr.trace dim from SQL's (event_type, raw subsystem): <I|S>|<allowed subsystem or other>.
const trace_dim = (event_type, subsystem) => `${event_type}|${close_sub(normSub(subsystem))}`;

module.exports = {
  RULE_VERSION, REGISTRY, WATCH, TALLIED, SEVERITY, GRADIENT, DIMS, NEEDLES, QUOTES, SEVERE_TYPES, RULES,
  normSub, family, close_sub, close_dim, gradient_value, passes_prefilter, prefilter_text, norm_et, ET_SQL, classify, check_fact, trace_dim,
};
