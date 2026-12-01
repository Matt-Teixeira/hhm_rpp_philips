"use strict";
// Philips CV classification rules (PLAN-PHILIPS-CV-INSIGHTS.md §8.4 "Classification"; codes plan Q12–Q24,
// AGREED 2026-11-25). The block between the BEGIN / END markers is ~/philips_cv_evidence/cv2a/mapping.js
// lines 22–280 VERBATIM (test: rules.test.js "classifier = mapping.js"); first match wins.
// What CV-2 adds below the block (plan §8.4, §8.6, Q26, Q31, Q35; Codex 010 notes):
//   REGISTRY        the 17 pcv.* metrics as migration 010 writes them (the extract refuses a different catalog);
//   MEMO_CODES      memo is selected only for these codes and only on the Information path (Q31);
//   split_facts()   a row's facts split into the identity's own facts and the memo output (Q38 reports);
//   close_dim()     dims built from data text are closed: collision axis, os:<source> (A5);
//   check_fact()    every dim against its metric's closed vocabulary or format; refuses anything else;
//   code_key()      the technical event id, or os:<source> from the reviewed list, else os:other;
//   label()         the reviewed label from the codes plan, else "<group> code <n>": never data text (Q35).
// PHI (Q6, §8.6): nothing here returns description, message or memo text.

// ---------------------------------------------------------------- BEGIN cv2a/mapping.js lines 22-280
const PROCEDURE_ALLOW = require("./procedure_allow");

// ---------------------------------------------------------------- categories
// Two spellings across software versions ('&' / 'and'): normalise to 'and'.
const normCategory = (c) => String(c || "").trim().replace(/\s*&\s*/g, " and ").replace(/\s+/g, " ");

const GROUP = {
  "X-Ray Generator": "generator", "X-Ray control": "generator", "Gen Can": "generator",
  "Image Detector": "detector",
  Geometry: "mechanics", "Patient and Beam pos.": "mechanics", Collimator: "mechanics", "Beam Limitation": "mechanics",
  "Image Processor": "imaging", FlexVision: "imaging", Reviewing: "imaging", XDDS: "imaging", IPISLib: "imaging", "Image Channel": "imaging",
  Database: "software", SIP: "software", "Xper Management tool": "software",
  "Archiving and Networking": "connectivity", "RIS Interface": "connectivity", "Data Model Translator": "connectivity",
  DICOM: "connectivity", Printing: "connectivity", CWIS: "connectivity",
  ServApps: "remote_service",
  "Misc. IO": "power_io", SIB: "power_io", "UI Devices": "power_io",
  Acquisition: "acquisition", Sequencer: "acquisition",
  "PC-Infrastructure": "software", "Session Manager": "software", Datamodel: "software", "Graphical UI": "software",
  "Non-Graphical UI": "software", CAHost: "software", Automation: "software", EpxModel: "software",
  "Patient Administration": "software",
  "Field Service": "service",
};
// Uncoded rows (short, Windows-style records) carry their source in `category`.
const groupOf = (cat, code) => GROUP[cat] || (code ? "other" : "os");

// ---------------------------------------------------------------- the reviewed ignore list (emit nothing)
// Proposed in Q15. Each is chronic, on many systems, and says nothing about the machine's health on its own.
const IGNORE = {
  730020000: "license checking failed: chronic on many systems (field-service question, plan §5)",
  650400007: "Could not get CWIS adapter: chronic on many systems",
  620000003: "Field Service config parser: unknown tag/name combination",
};
// Uncoded sources ignored whole (Q16): remote-login, whitelisting and certificate chatter.
const IGNORE_SOURCES = new Set(["sshd", "McAfee Solidifier", "VNC Server", "OpenSSHServer"]);

// ---------------------------------------------------------------- named metrics fed by codes (any error_type)
// Every Error / Warning row of these codes also counts in pcv.error / pcv.warning.
const N = (metric, dim, value = 1) => ({ metric, dim, value });
const NAMED = {
  // "X-ray not possible" (plan §2 item 8; 23 systems)
  510032770: () => [N("pcv.xray_not_possible", "")],
  // generator / power faults
  10130204: () => [N("pcv.generator_fault", "miu_phase")],
  10130103: () => [N("pcv.generator_fault", "mains_undervoltage")],
  10134204: () => [N("pcv.generator_fault", "adu_undervoltage")],
  10112142: () => [N("pcv.generator_fault", "grid_leakage")],
  10112121: () => [N("pcv.generator_fault", "tube_arcing")],
  20000002: () => [N("pcv.generator_fault", "tube_adaptation_required")],
  10028785: () => [N("pcv.generator_fault", "generator_exception")], 10006689: () => [N("pcv.generator_fault", "generator_exception")],
  10007780: () => [N("pcv.generator_fault", "generator_exception")], 10008974: () => [N("pcv.generator_fault", "generator_exception")],
  10000007: () => [N("pcv.generator_fault", "generator_exception")],
  // collisions: dim = axis from the description ([axis=FrtLong])
  63001127: (t) => [N("pcv.collision", (t.match(/\[axis=(\w+)\]/) || [, "unknown"])[1])],
  // connectivity
  680000010: (t, et) => [N("pcv.connectivity", et === "Error" ? "dicom_assoc_error" : et === "Warning" ? "dicom_assoc_warning" : "dicom_assoc_info")],
  570000019: () => [N("pcv.connectivity", "archive_config")],
  570000016: () => [N("pcv.connectivity", "archive_job_failed")],
  620000013: () => [N("pcv.connectivity", "storage_commit_failed")],
  670000208: () => [N("pcv.connectivity", "storage_commit_failed")],
  620000008: () => [N("pcv.connectivity", "dicom_protocol_violation")],
  // remote-support link
  830020114: () => [N("pcv.remote_link", "not_connected")],
  830020115: () => [N("pcv.remote_link", "connected")],
  830020004: () => [N("pcv.remote_link", "psa_died")],
  // IP-PC health (image chain PCs)
  70000119: () => [N("pcv.ippc", "image_disk")], 70000123: () => [N("pcv.ippc", "image_disk")],
  70000141: () => [N("pcv.ippc", "os_disk")],
  70000145: () => [N("pcv.ippc", "post_failed")], 70049930: () => [N("pcv.ippc", "post_failed")],
  70000140: () => [N("pcv.ippc", "pc_hardware")],
  70000003: (t, et) => (et === "Error" ? [N("pcv.ippc", /disk/i.test(t) ? "post_disk" : /fan/i.test(t) ? "post_fan" : "post_other")] : []),
};

// ---------------------------------------------------------------- Information rules by code
// [cat, fact fn | null, note]. fact fn gets (text) and returns facts; null = no named fact.
const I = (cat, fn = null, note = "") => ({ cat, fn, note });
const INFO = {
  // ---- utilization (v1)
  510020541: I("utilization", (t) => (/^X-Ray started at/.test(t) ? [N("pcv.run", "")]
    : /^X-Ray duration Exposure/.test(t) ? [N("pcv.exposure_run", "")] : []),
    "one 'X-Ray started' per run (= the 510020540 record; 23 of 24 systems in November); 'duration Exposure' marks exposure runs; start/stop times give beam-on time (watch)"),
  510999921: I("noise", (t) => (/^Command: StartFluoroscopy$/.test(t) ? [N("pcv.fluoro_start", "")] : []),
    "UI command log; only StartFluoroscopy is a fact"),
  510020540: I("utilization", (t) => {
    const m = t.match(/Application name = (.+?) Application ID/);
    const name = m ? m[1].trim().replace(/[0-9]+/g, "#") : null;
    return [N("pcv.procedure", name == null ? "unknown" : PROCEDURE_ALLOW.has(name) ? name : "other")];
  }, "per-run record: application (protocol family) is the dim; exam ID, series UID, dose fields never read"),
  // ---- detector / environment temperatures (v1: value in degrees C; the log gives 0.1 degree units)
  50001060: I("telemetry", (t) => {
    const k = /^Detector temperature/.test(t) ? "detector" : /^Ambient temperature/.test(t) ? "ambient" : null;
    const v = t.match(/: (-?\d+)$/);
    return k && v ? [N("pcv.temperature", k, Number(v[1]) / 10)] : [];
  }, "0.1 degree C units"),
  // ---- runs, duplicates and per-run detail (watch list)
  10000004: I("utilization", null, "Run Data (some software versions only; 14 of 24 systems in November): memo RunLength / NumberOfPulses / EndReason / Focus / filament wear (watch)"),
  510029173: I("trace", null, "After run data: the same run as 10000004, logged twice"),
  510610018: I("utilization", null, "Last run kV / mA / ms per run (watch: technique series)"),
  510021402: I("utilization", null, "Application = <name> (<id>) selection (watch)"),
  510019388: I("trace", null, "Fluo flavour selection completed"),
  510028688: I("utilization", null, "Applied tube protection (watch)"),
  510029174: I("telemetry", null, "Tube yield: memo Number / Yield (watch)"),
  510018385: I("utilization", null, "5-minute fluoro buzzer (watch: fluoro time proxy)"),
  // ---- exams (watch list; marker is a field-service question, plan §5)
  540000098: I("utilization", null, "Utilization: Select / Deselect acquisition examination (17 systems)"),
  540000093: I("utilization", null, "Select Acquisition Exam"),
  540000006: I("utilization", null, "Close examination"),
  540000095: I("utilization", null, "Auto MPPS Complete"),
  540000094: I("utilization", null, "Auto Exam Close"),
  540000096: I("utilization", null, "Auto Exam Complete (0 on some systems)"),
  540000092: I("trace", null, "Select Reviewing Exam"), 540000091: I("trace", null, "Select Administration Exam"),
  540000004: I("trace", null, "Delete examination"),
  540000014: I("noise", null, "Patient Administration UI commands (descriptions only; Set* values are in memo, never read)"),
  540019921: I("noise", null, "Patient Administration UI commands incl. Set* (PHI in memo: never read or emitted)"),
  540000017: I("noise", null, "Confirmation command … is triggered"), 540000018: I("noise", null, "Command confirmation ignored"),
  // ---- inventory (memo-based, specified for CV-2)
  760060075: I("inventory", null, "Allura Xper Software Version: memo COMMERCIAL_VERSION, already extracted to public.logfile_event_history_metadata (reuse, Q19)"),
  10000012: I("inventory", null, "memo: Installation Configuration TubeType -> pcv.inventory tube_type=<v> (Q14)"),
  10000013: I("inventory", null, "memo: Adaptation Data Tube/GeneratorSerialNumber -> pcv.inventory tube_serial / generator_serial = hash (Q14)"),
  10000009: I("inventory", null, "memo: X-Segment Configuration (unit SW / HW versions, serial)"),
  10000010: I("inventory", null, "X-Segment Capabilities"), 10000011: I("inventory", null, "Tube Focus Capabilities"),
  10000015: I("telemetry", null, "memo: X-Segment Statistics -> pcv.tube_counter, dim <unit hash>/<counter> (Q18; monotonic per unit, out/23)"),
  760060076: I("inventory", null, "Allura Host MAC Address (value in memo; never emitted)"),
  760060077: I("inventory", null, "Allura Host SystemID (value in memo; never emitted)"),
  63000249: I("inventory", null, "Geometry component software / firmware versions"),
  70000004: I("telemetry", null, "SMART Data <disk>: memo Power-On Hours per disk (watch, Q19)"),
  // ---- telemetry (watch)
  120000000: I("telemetry", null, "SIB fan speeds and top / bottom temperatures"),
  73428002: I("telemetry", null, "IPB temperature"), 73628002: I("telemetry", null, "IPB temperature"), 73238003: I("telemetry", null, "ISB temperature"),
  10131300: I("telemetry", null, "PoInt shunt test and calibration data"), 10131301: I("telemetry", null, "PoInt divider test and calibration data"),
  // ---- UI commands, operator actions, motion (noise)
  730069921: I("noise", null, "Command: Lowerpriority / Minimize"),
  520019921: I("noise", null, "Reviewing UI commands"),
  580009921: I("noise", null, "Patient and beam positioning UI commands"),
  580009920: I("noise", (t) => (/Geometry movements partly available/.test(t) ? [N("pcv.user_msg", "geometry_partly_available")] : []),
    "User msg: bodyguard / collision-prevention active (operator-level); 'Geometry movements partly available' is an alert-model phrase -> pcv.user_msg"),
  60009920: I("event", (t) => (/Geometry movements partly available/.test(t) ? [N("pcv.user_msg", "geometry_partly_available")] : []),
    "User msg: stand adjustment / geometry warnings (pcv.event); the alert-model phrase -> pcv.user_msg"),
  660040018: I("noise", null, "Execute command [...] for control [...]"),
  650400015: I("noise", null, "Execute command [...] (Graphical UI)"),
  830009921: I("noise", null, "ServApps 'Command:' (empty)"),
  570009921: I("noise", null, "Archiving UI commands"),
  590009921: I("noise", null, "Beam limitation UI commands"),
  550009921: I("noise", null, "Printing UI commands"),
  60000022: I("noise", null, "Command: Start <motion>"), 60000023: I("noise", null, "Command: Stop <motion>"),
  590010401: I("noise", null, "Autowedge follow command"),
  80000501: I("noise", null, "UI devices: control no longer available"),
  510999920: I("noise", (t) => (/not possible/i.test(t) ? [N("pcv.user_msg", "xray_not_possible")]
    : /(defect|failure|failed|error)/i.test(t) ? [N("pcv.user_msg", "fault")] : []),
    "User msg: most are operator prompts; 'not possible' and 'defect / failure' messages emit pcv.user_msg"),
  // ---- performance markers, state lines, service chatter (trace)
  580000006: I("trace", null, "PERF-EVENT: request entering P&B"), 60000024: I("trace", null, "PERF-EVENT leaving GeoHost"),
  63000236: I("trace", null, "Geometry PERF-EVENT / BIB POST / network settings"),
  520050001: I("trace"), 520050002: I("trace"), 520050003: I("trace"), 520050004: I("trace"),
  510900000: I("trace", null, "PERF_EVENT: Start Fluoro Request (8 systems)"), 510900001: I("trace"), 510900002: I("trace"), 510900003: I("trace"),
  510021390: I("trace", null, "System ready for exposure"), 510021391: I("trace", null, "System not ready for exposure"),
  510021393: I("trace", null, "System ready for fluoroscopy"), 510021394: I("trace", null, "System not ready for fluoroscopy"),
  90000020: I("trace", null, "Sequencer SAN timing start"), 90000021: I("trace", null, "Sequencer SAN timing stop"),
  220200: I("trace", null, "CAHost client status changed"),
  850000000: I("trace", null, "FlexVision InfoAlways / radiation active lines"), 850000099: I("trace", null, "FlexVision preset actions"),
  620000001: I("trace", null, "Field Service framework log (tens of thousands of templates)"), 620000000: I("trace"), 620000006: I("trace"),
  620000014: I("trace", null, "DICOM associate descriptor dump"), 620000015: I("trace", null, "Connected to DICOM repository"),
  670000001: I("trace", null, "open database connection"), 670000004: I("trace", null, "DICOM Association information"),
  570000024: I("trace", null, "Archiving configuration data"), 570000015: I("utilization", null, "Archiving Job Completed (watch: archive jobs)"),
  570000013: I("trace"), 570000021: I("trace"), 570000023: I("trace"),
  550000013: I("utilization", null, "Print Job Completed"), 550000007: I("trace", null, "Printing ACP component did not return S_OK"),
  760060001: I("trace", null, "Session Manager: Starting Service (per service)"), 760060004: I("trace", null, "Stopping Service"),
  830020007: I("trace", null, "PSA starting"), 830020008: I("trace", null, "IBSService started"), 830020003: I("trace", null, "PSA started"),
  830020005: I("trace", null, "PSA NOT started (systems without remote support configured?)"),
  70000006: I("trace", null, "FaultFinding error event overview"), 70000007: I("trace"), 70000000: I("trace", null, "Image processing OK"),
  70000003: I("trace", null, "POST <unit> Done/Passed (Error rows: pcv.ippc)"),
  60009930: I("trace", null, "POST <unit> Passed"),
  650000055: I("trace", null, "Log message from Xper module"),
  100062203: I("trace", null, "gPDU info: E#_reserved (one system, ~23k a day)"), 100062204: I("trace", null, "gPDU info: E#_reserved (same system)"),
};

// ---------------------------------------------------------------- Information family rules (any code not in INFO)
// Reviewed by description shape; first match wins. Codes they catch are listed in §4b of the codes file.
const F = (id, re, cat) => ({ id, re, cat });
const FAMILY = [
  F("perf_event", /^PERF[-_ ]EVENT/, "trace"),
  F("post_passed", /^POST .*\b(Passed|Done\/Passed|succeeded)\.?$/i, "trace"),
  F("ui_command", /^(Command: |Execute command: |Confirmation command )/, "noise"),
];

// ---------------------------------------------------------------- uncoded rows (short records) by source + message
const R = (id, src, re, cat, fn = null) => ({ id, src, re, cat, fn });
const OS_RULES = [
  R("os_app_crash", "Windows Error Reporting", /Event Name: (APPCRASH|BEX|AppHangB1|MoAppCrash)/, "event"),
  R("os_wer_other", "Windows Error Reporting", /./, "trace"),
  R("os_service_state", "Service Control Manager", /./, "trace"),
  R("os_sql", "MSSQL$SQLEXPRESS", /./, "trace"),
  R("os_other", null, /^/, "trace"),
];

// ---------------------------------------------------------------- memo rules (Q14, Q18): these 3 codes only
// Field syntax seen in the data: `<Name> = <value>` / `<Name>: <value>`, values end at space ; , [ ].
const crypto = require("crypto");
const field = (memo, name) => { const m = String(memo).match(new RegExp(`\\b${name}\\s*[=:]\\s*([^\\s;,\\[\\]]+)`)); return m ? m[1] : null; };
const hash10 = (v) => crypto.createHash("sha256").update(String(v)).digest("hex").slice(0, 10);
// Lifetime counters of one X-ray segment (tube + generator). Monotonic per unit (out/23_tube_counter_units.tsv);
// units of measure are a field-service question. CFactor* (calibration factors) are not counters and are left out.
const TUBE_COUNTERS = ["SwitchOnCounter", "UpTime", "StandByTime", "ArcingCounter", "AdaptationCounter", "PreparationCounter",
  "ExposureCounterLargeFocus", "ExposureCounterSmallFocus", "ExposureTimeLargeFocus", "ExposureTimeSmallFocus",
  "FluoroscopyTimeLargeFocus", "FluoroscopyTimeSmallFocus", "PreparationTimeLargeFocus", "PreparationTimeSmallFocus",
  "LoadUnitCounterActualTube", "LoadUnitCounterTotal", "TotalFilamentWearLargeFocus", "TotalFilamentWearSmallFocus", "Energy"];
const NUM = /^-?\d+(\.\d+)?$/;
const MEMO_RULES = {
  10000012: (memo) => { const v = field(memo, "TubeType"); return v ? [N("pcv.inventory", `tube_type=${/^[A-Za-z0-9._-]{1,40}$/.test(v) ? v : "other"}`)] : []; },
  10000013: (memo) => [["TubeSerialNumber", "tube_serial"], ["GeneratorSerialNumber", "generator_serial"]]
    .map(([f, k]) => [field(memo, f), k]).filter(([v]) => v).map(([v, k]) => N("pcv.inventory", `${k}=${hash10(v)}`)),
  10000015: (memo) => {
    const unit = field(memo, "UnitSerialNumber");
    if (!unit) return [];
    const vals = TUBE_COUNTERS.map((c) => [c, field(memo, c)]).filter(([, v]) => v != null && NUM.test(v)).map(([c, v]) => [c, Number(v)]);
    if (!vals.some(([, v]) => v !== 0)) return []; // an unused segment reports all zeros
    const u = hash10(unit);
    return vals.map(([c, v]) => N("pcv.tube_counter", `${u}/${c}`, v));
  },
};

const EVENT_CATS = new Set(["event"]);

function classify(row) {
  const et = row.error_type || "Information";
  const category = normCategory(row.category);
  const code = row.code == null || row.code === "" ? null : String(row.code);
  // same whitespace rule as mask.js light(): raw descriptions often end with a space ("Command: StartFluoroscopy ")
  const text = String(row.text || "").replace(/[\t\r\n]+/g, " ").replace(/^ +| +$/g, "");
  const group = groupOf(category, code);

  if (!code) {
    if (IGNORE_SOURCES.has(category)) return { cat: "ignore", group, rule: "ignore_source", facts: [] };
    if (et === "Error" || et === "Warning")
      return { cat: et.toLowerCase(), group, rule: "os_severity", facts: [N(et === "Error" ? "pcv.error" : "pcv.warning", `os:${category}`)] };
    for (const r of OS_RULES) {
      if (r.src && r.src !== category) continue;
      if (!r.re.test(text)) continue;
      const facts = r.fn ? r.fn(text) : EVENT_CATS.has(r.cat) ? [N("pcv.event", r.id)] : [];
      return { cat: r.cat, group, rule: r.id, facts };
    }
  }
  if (IGNORE[code]) return { cat: "ignore", group, rule: "ignore", facts: [] };

  const named = NAMED[code] ? NAMED[code](text, et) : [];
  if (et === "Error" || et === "Warning") {
    const sev = et === "Error" ? "pcv.error" : "pcv.warning";
    return { cat: et.toLowerCase(), group, rule: NAMED[code] ? "named" : "code", facts: [N(sev, code), ...named] };
  }
  // Information (and the few rows with no error_type)
  const r = INFO[code];
  if (r) {
    const facts = [...named, ...(r.fn ? r.fn(text) : []), ...(MEMO_RULES[code] && row.memo != null ? MEMO_RULES[code](row.memo) : [])];
    return { cat: r.cat, group, rule: "info", facts: facts.length || !EVENT_CATS.has(r.cat) ? facts : [N("pcv.event", code)] };
  }
  if (NAMED[code]) return { cat: "event", group, rule: "named", facts: named };
  for (const f of FAMILY) if (f.re.test(text)) return { cat: f.cat, group, rule: f.id, facts: [] };
  return { cat: "event", group, rule: "tail", facts: [N("pcv.event", code)] };
}

// ---------------------------------------------------------------- END cv2a/mapping.js

const { LABELS, OS_SOURCES } = require("./labels_reviewed");

const RULE_VERSION = 1;
// Migration 010's 17 rows (key, category, value kind, unit, model_specific, version); Q26: by migration.
const REGISTRY = [
  ["pcv.error", "reliability", "event", null, false], ["pcv.warning", "reliability", "event", null, false],
  ["pcv.event", "reliability", "event", null, false], ["pcv.run", "utilization", "event", null, false],
  ["pcv.exposure_run", "utilization", "event", null, false], ["pcv.fluoro_start", "utilization", "event", null, false],
  ["pcv.procedure", "utilization", "event", null, false], ["pcv.xray_not_possible", "reliability", "event", null, false],
  ["pcv.user_msg", "reliability", "event", null, false], ["pcv.generator_fault", "reliability", "event", null, false],
  ["pcv.temperature", "environment", "gauge", "°C", true], ["pcv.collision", "reliability", "event", null, false],
  ["pcv.connectivity", "reliability", "event", null, false], ["pcv.remote_link", "reliability", "event", null, false],
  ["pcv.ippc", "reliability", "event", null, false], ["pcv.inventory", "inventory", "text", null, false],
  ["pcv.tube_counter", "tube", "counter", null, true],
].map(([key, category, value_kind, unit, model_specific]) => ({ key, category, value_kind, unit, model_specific, version: RULE_VERSION }));

// Q31: memo is read only for these codes, and classify() uses it only on the Information path.
const MEMO_CODES = [10000012, 10000013, 10000015];
// The software-version facts come from public.logfile_event_history_metadata (Q19), not from the event
// path; they carry this code key and are never part of a day rebuild (load.js).
const META_CODE_KEY = "760060075";

// A5: the six axes seen since 2026-05 (codes plan §1); anything else is "other".
const AXES = new Set(["FrtLong", "FrtProp", "FrtCarc", "FrtLat", "FrtZRot", "FrtIDS"]);
const os_key = (category) => `os:${OS_SOURCES.has(category) ? category : "other"}`;

function close_dim(metric, dim) {
  if (metric === "pcv.collision") return dim === "unknown" || AXES.has(dim) ? dim : "other";
  if ((metric === "pcv.error" || metric === "pcv.warning") && dim.startsWith("os:")) return os_key(dim.slice(3));
  return dim;
}

const set = (...a) => new Set(a);
const CODE = /^[0-9]{1,10}$/;
const COUNTER = new RegExp(`^[0-9a-f]{10}/(${TUBE_COUNTERS.join("|")})$`);
const OS_DIM = (d) => d === "os:other" || (d.startsWith("os:") && OS_SOURCES.has(d.slice(3)));
const DIMS = {
  "pcv.error": (d) => CODE.test(d) || OS_DIM(d),
  "pcv.warning": (d) => CODE.test(d) || OS_DIM(d),
  "pcv.event": (d) => CODE.test(d) || OS_RULES.some((r) => r.id === d),
  "pcv.run": set(""), "pcv.exposure_run": set(""), "pcv.fluoro_start": set(""), "pcv.xray_not_possible": set(""),
  "pcv.procedure": (d) => d === "other" || d === "unknown" || PROCEDURE_ALLOW.has(d),
  "pcv.user_msg": set("xray_not_possible", "fault", "geometry_partly_available"),
  "pcv.generator_fault": set("miu_phase", "mains_undervoltage", "adu_undervoltage", "grid_leakage", "tube_arcing", "tube_adaptation_required", "generator_exception"),
  "pcv.temperature": set("detector", "ambient"),
  "pcv.collision": (d) => d === "unknown" || d === "other" || AXES.has(d),
  "pcv.connectivity": set("dicom_assoc_error", "dicom_assoc_warning", "dicom_assoc_info", "archive_config", "archive_job_failed", "storage_commit_failed", "dicom_protocol_violation"),
  "pcv.remote_link": set("not_connected", "connected", "psa_died"),
  "pcv.ippc": set("image_disk", "os_disk", "post_failed", "pc_hardware", "post_disk", "post_fan", "post_other"),
  // tube_type: mapping.js's format (A3: no reviewed list of values exists yet); serials only as 10-hex hashes.
  // sw_version=<v> is the metadata path's (load.js META), never the event path's.
  "pcv.inventory": (d) => /^tube_type=[A-Za-z0-9._-]{1,40}$/.test(d) || /^(tube|generator)_serial=[0-9a-f]{10}$/.test(d),
  "pcv.tube_counter": (d) => COUNTER.test(d),
};
const META_DIM = /^sw_version=([0-9]+(\.[0-9]+){0,3}|other)$/;
const VALUED = set("pcv.temperature", "pcv.tube_counter");

// Throws on a fact the closed vocabularies don't allow: a rule bug must never write text from the data.
function check_fact(f, { meta = false } = {}) {
  const ok_dim = meta ? f.metric === "pcv.inventory" && META_DIM.test(f.dim) : (() => {
    const d = DIMS[f.metric];
    return typeof f.dim === "string" && d && (typeof d === "function" ? d(f.dim) : d.has(f.dim));
  })();
  if (!ok_dim) throw new Error(`fact refused: metric ${f.metric} dim not in its closed vocabulary (length ${String(f.dim).length})`);
  if (VALUED.has(f.metric) ? !Number.isFinite(f.value) : f.value !== 1 && !(meta && f.value == null)) {
    throw new Error(`fact refused: metric ${f.metric} value ${typeof f.value}`);
  }
  return f;
}

// classify() on a source row, split for the memo reports (Q38): `own` facts are the identity's (every row
// of one identity gives the same, A4: rows are classified on the normalised text); `memo` = the typed
// output of the 3 memo codes. own ++ memo = classify(row).facts. Dims closed and checked.
function split_facts(row) {
  const c = classify({ ...row, memo: null });
  const code = row.code == null || row.code === "" ? null : Number(row.code);
  const info = !(row.error_type === "Error" || row.error_type === "Warning");
  const memo_rule = code != null && info && INFO[code] && MEMO_RULES[code];
  const memo = memo_rule && row.memo != null ? MEMO_RULES[code](row.memo) : [];
  const fix = (f) => check_fact({ metric: f.metric, dim: close_dim(f.metric, f.dim), value: f.value });
  const own = c.facts.map(fix);
  const seen = new Set();
  for (const f of [...own, ...memo]) {
    const k = `${f.metric}|${f.dim}`;
    if (seen.has(k)) throw new Error(`rule error: one row gives ${f.metric} twice for one dim`);
    seen.add(k);
  }
  return { cat: c.cat, group: c.group, rule: c.rule, own, memo: memo.map(fix) };
}

// facts.code_key: the code, or os:<source> (closed list) for uncoded rows.
const code_key = (row) => (row.code == null || row.code === "" ? os_key(normCategory(row.category)) : String(Number(row.code)));

// Q35: a reviewed label (codes plan §3 / §4) or the generic one. Never text from the data.
function label(key, group) {
  if (LABELS.has(key)) return { label: LABELS.get(key), reviewed: true };
  const g = Object.values(GROUP).includes(group) || group === "other" || group === "os" ? group : "other";
  return { label: `${g} code ${key}`, reviewed: false };
}

module.exports = {
  classify, normCategory, groupOf, GROUP, IGNORE, IGNORE_SOURCES, NAMED, INFO, FAMILY, OS_RULES, MEMO_RULES, TUBE_COUNTERS, hash10,
  RULE_VERSION, REGISTRY, MEMO_CODES, META_CODE_KEY, META_DIM, AXES, DIMS, close_dim, check_fact, split_facts, code_key, label, os_key,
};
