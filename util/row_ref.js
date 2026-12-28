// Run logs (util.app_run_logs.verbose_log) never carry device-log text: Philips MRI messages and CV memos can hold
// patient data (PLAN-PHILIPS-MRI-INSIGHTS.md §7). A note names a row by VALIDATED fields only (Codex MRI-1-2 P1.2):
// a field that a malformed line can fill with free text (the MRI subsystem is a lazy regex capture, the CV category
// a word run) is emitted only when it is in a reviewed vocabulary, else "other"; shaped fields only when they match
// their shape, else null.
const MRI_SUBSYSTEMS = require("../insight/philips_mri/allow_subsystems");
const { GROUP: CV_CATEGORIES, normCategory } = require("../insight/philips_cv/rules");
const { OS_SOURCES } = require("../insight/philips_cv/labels_reviewed");

const shaped = (v, re) => (typeof v === "string" && re.test(v) ? v : null);
const code = (v) => (typeof v === "string" && /^[A-Z]{1,2}$/.test(v) ? v : "?");
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^\d{2}:\d{2}:\d{2}(\.\d{1,6})?$/;

// MRI subsystem, normalised as the extract does (rules.js normSub)
const norm_sub = (s) => String(s || "").trim().replace(/(_win_cs)?\.exe$/i, "").replace(/_prserver$/i, "").toLowerCase();

// log.philips_mri_logcurrent row (or regex groups)
function mri_log_ref(r) {
  if (!r) return r;
  const sub = norm_sub(r.subsystem);
  return {
    host_date: shaped(r.host_date, DATE),
    host_time: shaped(r.host_time, TIME),
    row_type: code(r.row_type),
    event_type: code(r.event_type),
    subsystem: MRI_SUBSYSTEMS.has(sub) ? sub : "other",
  };
}

// log.philips_cv_eventlog row (or regex groups)
function cv_event_ref(r) {
  if (!r) return r;
  const cat = normCategory(r.category);
  return {
    host_date: shaped(r.host_date, DATE),
    host_time: shaped(r.host_time, /^\d{2}:\d{2}:\d{2}$/),
    category: Object.prototype.hasOwnProperty.call(CV_CATEGORIES, cat) || OS_SOURCES.has(cat) ? cat : "other",
    error_type: shaped(r.error_type, /^[A-Za-z]{1,20}$/) || "?",
    technical_event_id: shaped(r.technical_event_id, /^\d{1,12}$/),
    subsystem_number: shaped(r.subsystem_number, /^\d{1,6}$/),
  };
}

module.exports = { mri_log_ref, cv_event_ref, norm_sub };
