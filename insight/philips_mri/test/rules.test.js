"use strict";
// node --test insight/philips_mri/test   (no DB)
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const R = require("../rules");
const M = require("../mask");
const FAMILIES = require("../allow_families");
const SUBSYSTEMS = require("../allow_subsystems");

const HERE = path.join(__dirname, "..");
const EV = path.join(os.homedir(), "philips_mri_evidence", "mri2a");
const GE = path.join(HERE, "..", "..", "..", "hhm_rpp_ge", "migrations", "013_philips_mri_schema.sql");
const c = (event_type, subsystem, message) => R.classify({ event_type, subsystem, message });
const facts = (x) => x.facts.map((f) => f.metric + (f.dim ? ":" + f.dim : "") + (f.value !== null ? "=" + f.value : "")).join(",");

test("classifier = mri2a/mapping.js lines 10-99, verbatim", { skip: !fs.existsSync(path.join(EV, "mapping.js")) && "evidence not on this machine" }, () => {
  const ev = fs.readFileSync(path.join(EV, "mapping.js"), "utf8").split("\n").slice(9, 99).join("\n");
  const src = fs.readFileSync(path.join(HERE, "rules.js"), "utf8");
  const a = src.indexOf("// ---------------------------------------------------------------- BEGIN mri2a/mapping.js lines 10-99\n");
  const b = src.indexOf("\n// ---------------------------------------------------------------- END mri2a/mapping.js lines 10-99");
  assert.ok(a > 0 && b > a);
  assert.strictEqual(src.slice(src.indexOf("\n", a) + 1, b), ev);
});

test("mask = mri2a/mask.js from `function light` down, verbatim", { skip: !fs.existsSync(path.join(EV, "mask.js")) && "evidence not on this machine" }, () => {
  const tail = (f) => { const s = fs.readFileSync(f, "utf8"); return s.slice(s.indexOf("function light(s)")); };
  assert.strictEqual(tail(path.join(HERE, "mask.js")), tail(path.join(EV, "mask.js")));
});

test("REGISTRY = the 16 rows migration 013 writes (key, category, kind, unit, model-specific, version)", { skip: !fs.existsSync(GE) && "hhm_rpp_ge not next to this checkout" }, () => {
  const sql = fs.readFileSync(GE, "utf8");
  const rows = [...sql.matchAll(/^\s+\('(pmr\.[a-z_]+)', '(?:[^']|'')*', (NULL|'[^']*'), '(\w+)', '(\w+)', '(?:[^']|'')*', false, (true|false), (\d+)\)/gm)]
    .map((m) => `${m[1]}|${m[3]}|${m[4]}|${m[2] === "NULL" ? null : m[2].slice(1, -1)}|${m[5]}|${m[6]}`);
  assert.strictEqual(rows.length, 16);
  assert.deepStrictEqual(R.REGISTRY.map((r) => `${r.key}|${r.category}|${r.value_kind}|${r.unit}|${r.model_specific}|${r.version}`), rows);
});

test("the draft classifier's cases, on raw lines (masked in memory)", () => {
  assert.strictEqual(facts(c("E", "SCU", "MRLog(data): Oid = 12; Eid = 3; Tnm = x; Y.Z: failed")), "pmr.error:scu|other");
  assert.strictEqual(c("E", "SCU", ">ng Rescale Values").rule, "continuation");
  assert.strictEqual(c("E", "SCU", "MRLog(data): 0x0010 0x0020 PatientName { DOE^JOHN }").cat, "dump");
  assert.strictEqual(c("E", "SCU", "MRLog(data): }").cat, "dump");
  assert.strictEqual(c("W", "SCANNER", "MAOBJSY_M(get_resp_samples): could not get any RESP samples from sensor").cat, "ignore");
  assert.strictEqual(c("E", "SCANNER", "VXWORKS(CONSOLE): 0x1f2e (MPEX): 1.2 INFO x").cat, "console");
  assert.strictEqual(facts(c("F", "SCANNER", "SUSPEND_MONITOR(DUMP): ========== Task MPEX (0x3fa0) is suspended, stack dump is following...")),
    "pmr.fatal:scanner|SUSPEND_MONITOR(DUMP),pmr.spectrometer:task_suspended");
  assert.strictEqual(facts(c("F", "SCANNER", "SUSPEND_MONITOR(DUMP): >12, 0x3fa0")), "");
  assert.strictEqual(facts(c("S", "oc-scan-engine", "SingleScan ChangesState from Measuring to AcqCompleted. SingleScanJobID: 4, ReconJobID: 5")), "pmr.scan");
  assert.strictEqual(facts(c("S", "oc-scan-engine", "SingleScan ChangesState from Measuring to AcqAborted. SingleScanJobID: 4")), "pmr.scan_aborted");
  assert.strictEqual(facts(c("I", "oc-scan-engine", "hotspot max temps[ 4]: 25.4 deg 41.5 deg 30.0 deg 26.1 deg")), "pmr.gradient_temp:hotspot=41.5");
  assert.strictEqual(facts(c("I", "oc-scan-engine", "max loads[ 3]: 12.0% 101.0% 3.5%")), "pmr.gradient_load:max=101");
  assert.strictEqual(facts(c("I", "RECON", "[ 3] 12:01:02 Image produced: M_FFE")), "pmr.image");
  assert.strictEqual(facts(c("W", "GantryHostService", "Psa(PhysiologyDataManager): ECG/PPU Module battery state is low.")),
    "pmr.warning:gantryhostservice|Psa(PhysiologyDataManager),pmr.physio:battery_low");
  assert.strictEqual(facts(c("I", "Examcards", "anything else")), "");
});

test("watch-list metrics are dropped (codes plan §2); a gradient line without a number keeps no fact", () => {
  assert.strictEqual(facts(c("S", "SCANNER", "PREPDUR: recon_ready-2: took 120 msec")), "");
  assert.strictEqual(facts(c("S", "oc-scan-engine", "ScanSet ChangesState from Running to AcqCompleted")), "");
  assert.strictEqual(facts(c("I", "RECON", "[ 3] 12:01:02 Recon output in db")), "");
  const x = c("I", "oc-scan-engine", "hotspot max temps[ 4]: n/a");
  assert.deepStrictEqual([x.rule, x.unparsed, x.facts.length], ["grad_temp", true, 0]);
  assert.strictEqual(R.gradient_value("no bracket 99", "pmr.gradient_load"), null);
});

test("Codex P2-3: a gradient value is the max of exactly the expected channels; anything else is unparsed", () => {
  const T = "pmr.gradient_temp", L = "pmr.gradient_load";
  assert.strictEqual(R.gradient_value("hotspot max temps[ 0]: 25.4 deg 41.5 deg 30 deg 26.1 deg", T), 41.5);
  assert.strictEqual(R.gradient_value("max loads[15]: 12.0% 101.0% 3.5%", L), 101);
  assert.strictEqual(R.gradient_value("max loads[ 1]: -1.5% 0% 2.25 %", L), 2.25, "decimals, negative, a space before the unit");
  for (const [raw, m] of [
    ["hotspot max temps[ 4]: 1 deg 2 deg 3 deg 3 deg 999", T], ["hotspot max temps[ 4]: 1 deg 2 deg 3 deg 3 deg id 999", T],
    ["max loads[ 3]: 1% 2% 3% 999", L], ["max loads[ 3]: 1% 2% 3% (999)", L],
    ["hotspot max temps[ 4]: 1 deg 2 deg 3 deg", T], ["max loads[ 3]: 12.0% 3.5%", L],
    ["hotspot max temps[ 4]: 1 deg 2 deg 3 deg 4 deg 5 deg", T], ["max loads[ 3]: 1% 2 3%", L],
    ["hotspot max temps[ 4]: 1% 2% 3% 4%", T], ["max loads[ 3]: 1 deg 2 deg 3 deg", L], ["max loads[ 3]: 1% 2% 3%", "pmr.scan"],
  ]) assert.strictEqual(R.gradient_value(raw, m), null, raw);
  const x = c("I", "oc-scan-engine", "hotspot max temps[ 4]: 25.4 deg 41.5 deg 30.0 deg 26.1 deg 999");
  assert.deepStrictEqual([x.rule, x.unparsed, x.facts.length], ["grad_temp", true, 0]);
});

test("Codex P2-2: severity follows the row type; a spectrometer suspension on an I row is no fatal, on a W row a warning", () => {
  const S = "SUSPEND_MONITOR(DUMP): ========== Task MPEX (0x3fa0) is suspended, stack dump is following...";
  assert.strictEqual(facts(c("I", "SCANNER", S)), "pmr.spectrometer:task_suspended");
  assert.strictEqual(facts(c("W", "SCANNER", S)), "pmr.warning:scanner|SUSPEND_MONITOR(DUMP),pmr.spectrometer:task_suspended");
  assert.strictEqual(facts(c("F", "SCANNER", S)), "pmr.fatal:scanner|SUSPEND_MONITOR(DUMP),pmr.spectrometer:task_suspended");
  // every rule: a severity fact only on E / W / F rows, and its metric is the row's type
  const LINES = [S, "VXWORKS(EXCEPTION): x", "DAS(Device): board Hardware Error", "write while FEK is powered down", "connected receivers NOT WARMED UP",
    "Battery low", "WORKLIST query failed", "DICOM : ExportConver failed", "DICOM send failed", "anything"];
  const SEV = { E: "pmr.error", W: "pmr.warning", F: "pmr.fatal" };
  for (const et of ["E", "W", "F", "I", "S"]) for (const l of LINES) {
    const sev = c(et, "SCANNER", l).facts.filter((f) => R.SEVERITY.has(f.metric)).map((f) => f.metric);
    assert.deepStrictEqual(sev, SEV[et] ? [SEV[et]] : [], `${et} ${l}`);
  }
});

test("Codex P2-1: event types are trimmed of space / tab / CR / LF only, the same in JS and SQL", () => {
  assert.strictEqual(R.norm_et("\tE \r\n"), "E");
  assert.strictEqual(R.norm_et("\u00a0E"), "\u00a0E", "SQL btrim with E' \\t\\r\\n' keeps a no-break space; so does JS");
  assert.ok(R.passes_prefilter("\tE", "anything"));
  assert.strictEqual(facts(c("\tE", "SCU", "x")), "pmr.error:scu|other");
  assert.strictEqual(R.ET_SQL(), "btrim(event_type, E' \\t\\r\\n')");
});

test("dims are closed: allow-listed families, else <subsystem>|other; subsystems likewise; check_fact refuses the rest", () => {
  const known = [...FAMILIES][0];
  assert.strictEqual(R.close_dim(known), known);
  assert.strictEqual(R.close_dim("scanner|Some(Typed): name"), "scanner|other");
  assert.strictEqual(R.close_dim("mysite-host|X(Y)"), "other|other");
  assert.strictEqual(R.trace_dim("I", "RECON"), "I|recon");
  assert.strictEqual(R.trace_dim("S", "weird.HOST.exe"), "S|other");
  assert.doesNotThrow(() => R.check_fact({ metric: "pmr.error", dim: "other|other", value: null }));
  assert.throws(() => R.check_fact({ metric: "pmr.error", dim: "scanner|Typed text", value: null }), /allow-list/);
  assert.throws(() => R.check_fact({ metric: "pmr.error", dim: "nothere|other", value: null }), /subsystem/);
  assert.throws(() => R.check_fact({ metric: "pmr.hw", dim: "something", value: null }), /unknown/);
  assert.throws(() => R.check_fact({ metric: "pmr.gradient_temp", dim: "hotspot", value: null }), /value rule/);
  assert.throws(() => R.check_fact({ metric: "pmr.scan", dim: "", value: 1 }), /value rule/);
  assert.throws(() => R.check_fact({ metric: "pmr.prep_ms", dim: "", value: null }), /unknown/);
  // every fact classify() can emit passes check_fact
  for (const [et, sub, msg] of [["E", "SCU", "x"], ["F", "SCANNER", "SUSPEND_MONITOR(DUMP): ==== Task A (0x1) is suspended"],
    ["E", "DAS", "DAS(Device): board 3 Hardware Error"], ["I", "oc-scan-engine", "max loads[ 1]: 5% 6% 7%"], ["W", "SCU", "WORKLIST query failed"]]) {
    for (const f of c(et, sub, msg).facts) R.check_fact(f);
  }
});

test("allow-lists: product words only (no digit, quote, caret, @, backslash); every family's subsystem is allowed", () => {
  assert.ok(FAMILIES.size > 400 && SUBSYSTEMS.size > 100);
  for (const k of [...FAMILIES, ...SUBSYSTEMS]) assert.doesNotMatch(k, /[0-9"'^@\\]|<w>|<text>|<name>|<ip>|<host>|<user>|<serial>|<email>|<uid>/, k);
  for (const k of FAMILIES) {
    assert.match(k, /^[^|]+\|.+$/, k);
    assert.ok(SUBSYSTEMS.has(k.split("|", 1)[0]), k);
  }
  assert.ok(!SUBSYSTEMS.has("other"), "'other' is the closed value, not a listed subsystem");
});

test("prefilter: every rule that can keep a non-severity fact on an I / S row requires one of the NEEDLES", () => {
  const NEEDLE_OF = { mpex_suspended: "suspended", das_hw_error: "hardware", fek_powered_down: "fek", receivers_not_warm: "warmed",
    physio_battery: "battery", scan_acq: "changesstate", scan_aborted: "changesstate", image_produced: "produced", grad_temp: "hotspot", grad_load: "loads" };
  const rI = { et: "I", sub: "x", fam: "y", t: "", g: "" };
  for (const [id, testfn, , factsfn] of R.RULES) {
    const kept = factsfn(rI).filter((f) => !R.WATCH.has(f.metric) && !R.SEVERITY.has(f.metric));
    if (!kept.length) continue;
    const src = testfn.toString();
    if (/EWF\(r\)/.test(src) && !/\|\|/.test(src)) continue; // fires on E / W / F rows only, which the prefilter always passes
    assert.ok(NEEDLE_OF[id], `rule ${id} keeps facts on I / S rows but has no needle`);
    assert.ok(R.NEEDLES.includes(NEEDLE_OF[id]), id);
    assert.ok(src.toLowerCase().includes(NEEDLE_OF[id]), `rule ${id}'s test does not contain '${NEEDLE_OF[id]}'`);
  }
  // positives, with whitespace and case variants the mask normalises
  const POS = [["S", "oc-scan-engine", "SingleScan\tChangesState  from Measuring to AcqCompleted"], ["I", "RECON", "[ 1] 1:2:3 Image produced: X"],
    ["I", "oc-scan-engine", "*  hotspot max temps[ 1]: 3 deg 4 deg 5 deg 6 deg"], ["I", "oc-scan-engine", "max loads[ 1]: 3% 4% 5%"],
    ["I", "SCANNER", "SUSPEND_MONITOR(DUMP): ==== Task A (0x1) is suspended"], ["I", "DAS", "DAS(Device): x Hardware Error"],
    ["I", "SCANNER", "write while FEK is powered down"], ["I", "SCANNER", "connected receivers NOT WARMED UP"], ["S", "X", "Battery EMPTY"]];
  for (const [et, sub, msg] of POS) {
    assert.ok(c(et, sub, msg).facts.length > 0, msg);
    assert.ok(R.passes_prefilter(et, msg), msg);
  }
  assert.ok(!R.passes_prefilter("I", "Examcards ready"));
  assert.ok(R.passes_prefilter("E", "anything"));
  // Codex P2-1: the mask deletes an unpaired quote and rejoins the word. Insert each quote character at every
  // position inside the needle of every positive: whenever classify still keeps a fact, the prefilter (JS, and the
  // SQL text it mirrors) keeps the row.
  let probes = 0;
  for (const [et, sub, msg] of POS) {
    const lower = msg.toLowerCase();
    const w = R.NEEDLES.find((x) => lower.includes(x));
    const at = lower.indexOf(w);
    for (let i = at + 1; i < at + w.length; i++) for (const q of R.QUOTES) {
      const m2 = msg.slice(0, i) + q + msg.slice(i);
      if (!c(et, sub, m2).facts.length) continue;
      probes++;
      assert.ok(R.passes_prefilter(et, m2), JSON.stringify(m2));
      assert.ok(R.NEEDLES.some((x) => R.prefilter_text(m2).includes(x)), JSON.stringify(m2));
    }
  }
  assert.ok(probes > 20, `only ${probes} probes kept a fact`);
  // the SQL prefilter deletes the same characters (load.js ROWS_SQL)
  const L = require("../load");
  assert.ok(L.ROWS_SQL.includes(`translate(message, '${R.QUOTES}', '') ILIKE ANY($4::text[])`));
  assert.ok(L.ROWS_SQL.includes(`${R.ET_SQL()} = ANY($3::text[])`));
});

test("no PHI leaves classify(): dims are fixed words or allow-listed families", () => {
  const LINES = ["Patient DOE^JOHN 1960-01-02 MRN 123456 failed", "AccessionNumber=A12345 Worklist query failed for Jane Smith",
    "Connection to 10.20.30.40 host=mri-host.hospital.org failed", "Dr. Smith opened exam 'Knee left'", "user: CORP\\jdoe Hardware Error"];
  for (const et of ["E", "W", "F", "I", "S"]) for (const l of LINES) for (const f of c(et, "SCU", l).facts) {
    assert.doesNotMatch(f.dim, /DOE|JOHN|Smith|Jane|123|10\.20|hospital|Knee|jdoe|<text>|Patient/i, f.dim);
    R.check_fact(f);
  }
});
