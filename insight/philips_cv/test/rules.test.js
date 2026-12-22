"use strict";
// Identity, rules, fail-closed labels and dims, the memo boundary, and the vendored db.js (§8.5, §8.6;
// Codex 010 notes: text columns are not DB allow-lists, so the extract enforces them). Synthetic and masked
// inputs only.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const R = require("../rules");
const { norm, event_hash, identity_string, rule_text, group_reports } = require("../identity");
const { prepare, group_pass, SKIP_KEYS } = require("../extract");
const { DAY_ROWS_SQL, LIGHT_SQL, META_SQL, meta_facts } = require("../load");
const { residual } = require("../mask");
const { LABELS, OS_SOURCES } = require("../labels_reviewed");

const EVIDENCE = path.join(os.homedir(), "philips_cv_evidence/cv2a");
const base = { system_id: "SME00001", host_date: "2026-11-03", host_time: "10:00:00", error_type: "Error", num_1: 1, code: 63001127,
  category: "Geometry", description: "Application error: Collision detected [axis=FrtLong] ", channel_id: "c", module: "m", source: "s", line: 7, message: null };

// ---------------------------------------------------------------- identity
test("identity: non-ASCII, U+FFFD and a real Latin-1 character normalise alike; white space collapses", () => {
  assert.strictEqual(norm("Café  x\t y "), "Caf? x y");
  assert.strictEqual(norm("Caf� x y"), norm("Café x y"));
  assert.strictEqual(norm("a\u{1F600}b"), "a?b", "one code point -> one ?");
  const h = (x) => event_hash(x).toString("hex");
  assert.strictEqual(h({ ...base, description: "Temp �C  high" }), h({ ...base, description: "Temp °C high " }));
  assert.notStrictEqual(h(base), h({ ...base, line: 8 }));
  assert.notStrictEqual(h(base), h({ ...base, host_time: "10:00:01" }));
  assert.notStrictEqual(h(base), h({ ...base, num_1: 2 }));
  assert.notStrictEqual(h(base), h({ ...base, error_type: null }), "NULL is not ''");
});

test("identity: memo, typed output, subsystem_number and thread_name are not identity; message is, for uncoded rows only", () => {
  const h = (x) => event_hash(x).toString("hex");
  assert.strictEqual(h({ ...base, memo: "A", subsystem_number: 1, thread_name: "T" }), h({ ...base, memo: "B", subsystem_number: null, thread_name: null }));
  assert.strictEqual(h({ ...base, message: "m1" }), h({ ...base, message: "m2" }), "coded rows: message ignored");
  const unc = { ...base, code: null, category: "SCardSvr" };
  assert.notStrictEqual(h({ ...unc, message: "m1" }), h({ ...unc, message: "m2" }));
  assert.ok(!identity_string({ ...base, memo: "SECRET" }).includes("SECRET"));
  assert.strictEqual(normCat("Patient & Beam pos."), normCat("Patient and Beam pos."));
});
function normCat(c) { return identity_string({ ...base, category: c }); }

test("A4: classification reads the normalised text, so both parser forms of one identity give the same facts", () => {
  const p = (d) => prepare({ ...base, id: "1", g: "g", t: "2026-11-03T10:00:00", technical_event_id: 510020540, error_type: "Information", category: "Acquisition", description: d });
  const a = p("ExaminationID = x Application name = Cardiac Application ID = 1 �");
  const b = p("ExaminationID = x  Application name = Cardiac Application ID = 1 é");
  assert.strictEqual(a.h, b.h);
  assert.deepStrictEqual(a.own, b.own);
  assert.deepStrictEqual(a.own, [{ metric: "pcv.procedure", dim: "Cardiac", value: 1 }]);
});

// ---------------------------------------------------------------- rules = mapping.js
const facts_str = (row) => R.classify(row).facts.map((f) => `${f.metric}:${f.dim}${f.value !== 1 ? "=" + f.value : ""}`);
// cv2a/classify_inventory.js's format: distinct metric[:dim], no values
const cv2a_str = (facts) => [...new Set(facts.map((x) => x.metric + (x.dim !== "" ? ":" + x.dim : "")))].join(",");

test("classifier = cv2a/mapping.js on the CV-2a fixtures (masked templates, one per code/rule/facts combination)", () => {
  const lines = fs.readFileSync(path.join(__dirname, "../__fixtures__/cv2a_classified.tsv"), "utf8").trim().split("\n").slice(1);
  assert.ok(lines.length > 1000);
  for (const l of lines) {
    const [error_type, category, code, text, cat, group, rule, facts] = l.split("\t");
    const c = R.classify({ error_type, category, code: code || null, text: text.replace(/#/g, "0") }); // as classify_inventory.js
    assert.deepStrictEqual([c.cat, c.group, c.rule, cv2a_str(c.facts)], [cat, group, rule, facts], l);
  }
});

test("classifier block is cv2a/mapping.js lines 22-280 verbatim (when the evidence folder is present)", { skip: !fs.existsSync(path.join(EVIDENCE, "mapping.js")) }, () => {
  const src = fs.readFileSync(path.join(__dirname, "../rules.js"), "utf8");
  const block = src.slice(src.indexOf("\n", src.indexOf("BEGIN cv2a/mapping.js")) + 1, src.indexOf("// ----------------------------------------------------------------- END cv2a/mapping.js".replace("-----------------------------------------------------------------", "----------------------------------------------------------------")));
  const want = fs.readFileSync(path.join(EVIDENCE, "mapping.js"), "utf8").split("\n").slice(21, 280).join("\n") + "\n";
  assert.strictEqual(block, want);
});

test("classifier = mapping.js on every row of the full CV-2a classification (when present)", { skip: !fs.existsSync(path.join(EVIDENCE, "out/11_classified.tsv")) }, () => {
  const L = fs.readFileSync(path.join(EVIDENCE, "out/11_classified.tsv"), "utf8").split("\n");
  const h = L[0].split("\t");
  const ix = Object.fromEntries(h.map((k, i) => [k, i]));
  let n = 0;
  for (const l of L.slice(1)) {
    if (!l) continue;
    const c = l.split("\t");
    const k = R.classify({ error_type: c[ix.error_type], category: c[ix.category], code: c[ix.code] || null, text: c[ix.tmpl].replace(/#/g, "0") });
    if (cv2a_str(k.facts) !== c[ix.facts] || k.cat !== c[ix.cat] || k.rule !== c[ix.rule]) assert.fail(`row ${n}: ${c[ix.code]}`);
    n++;
  }
  assert.ok(n > 200000);
});

test("cv2a test_mapping cases still hold", () => {
  const I = (code, text, extra = {}) => ({ error_type: "Information", category: "Acquisition", code, text, ...extra });
  assert.deepStrictEqual(facts_str({ error_type: "Error", category: "Acquisition", code: 510032770, text: "X-ray not possible" }), ["pcv.error:510032770", "pcv.xray_not_possible:"]);
  assert.deepStrictEqual(facts_str(I(510999921, "Command: StartFluoroscopy ")), ["pcv.fluoro_start:"]);
  assert.deepStrictEqual(facts_str(I(510020541, "X-Ray started at: 10:01:02.3")), ["pcv.run:"]);
  assert.deepStrictEqual(facts_str(I(50001060, "Detector temperature in 0.1 degrees Celsius: 289", { category: "Image Detector" })), ["pcv.temperature:detector=28.9"]);
  assert.deepStrictEqual(facts_str({ error_type: "Error", category: "sshd", code: null, text: "sshd: x" }), []);
});

// ---------------------------------------------------------------- the memo boundary (Q31)
test("memo: the day query returns memo only for the 3 codes on the Information path; the light query never selects it", () => {
  const m = /CASE WHEN e\.technical_event_id IN \(([^)]*)\) AND coalesce\(e\.error_type, 'Information'\) = 'Information'\s+THEN e\.memo END AS memo/.exec(DAY_ROWS_SQL);
  assert.ok(m, "memo CASE");
  assert.deepStrictEqual(m[1].split(",").map((s) => Number(s.trim())), [10000012, 10000013, 10000015]);
  assert.strictEqual((DAY_ROWS_SQL.match(/\bmemo\b/g) || []).length, 3, "x.memo inside, e.memo in the CASE, the alias");
  assert.ok(!/memo/.test(LIGHT_SQL));
  assert.ok(!/memo|description|message/.test(META_SQL));
});

test("memo: a memo on any other code (Patient Administration Set*) is never read and gives nothing", () => {
  const r = prepare({ ...base, id: "1", g: "g", t: "2026-11-03T10:00:00", technical_event_id: 540019921, error_type: "Information", category: "Patient Administration",
    description: "Command: SetPatientID ", memo: "Execute() PATIENT DATA" });
  assert.deepStrictEqual(r.own, []);
  assert.deepStrictEqual(r.memo, []);
  assert.ok(!JSON.stringify(r).includes("PATIENT"));
  // a memo code on the Error path: memo not used either
  const e = R.split_facts({ error_type: "Error", category: "X-Ray Generator", code: 10000015, text: "X-Segment Statistics", memo: "UnitSerialNumber = U; ArcingCounter = 3" });
  assert.deepStrictEqual(e.memo, []);
});

test("split_facts: own ++ memo = classify(row).facts; 19 counter dims and 2 inventory dims", () => {
  const memo = `UnitSerialNumber = U9; ${R.TUBE_COUNTERS.map((c, i) => `${c} = ${i + 1}`).join("; ")}`;
  const row = { error_type: "Information", category: "X-Ray Generator", code: 10000015, text: "X-Segment Statistics", memo };
  const s = R.split_facts(row);
  assert.deepStrictEqual([...s.own, ...s.memo], R.classify(row).facts);
  assert.strictEqual(new Set(s.memo.map((f) => f.dim)).size, 19);
  const inv = R.split_facts({ error_type: "Information", category: "X-Ray Generator", code: 10000013, text: "Adaptation Data", memo: "TubeSerialNumber = T9; GeneratorSerialNumber = G7" });
  assert.deepStrictEqual(inv.memo.map((f) => f.dim), [`tube_serial=${R.hash10("T9")}`, `generator_serial=${R.hash10("G7")}`]);
  assert.ok(!JSON.stringify(inv).includes("T9") && !JSON.stringify(inv).includes("G7"));
});

// ---------------------------------------------------------------- fail closed (Q35, Codex 010 notes)
test("labels: reviewed label from the codes plan, else '<group> code <n>'; never data text", () => {
  assert.deepStrictEqual(R.label("510032770", "acquisition"), { label: "X-ray not possible", reviewed: true });
  assert.deepStrictEqual(R.label("123456789", "generator"), { label: "generator code 123456789", reviewed: false });
  assert.deepStrictEqual(R.label("123", "PatientName = Smith"), { label: "other code 123", reviewed: false });
  assert.ok(LABELS.size > 300);
  for (const [k, v] of LABELS) {
    assert.deepStrictEqual(residual(v), [], k);
    assert.ok(!/\(\d+%; \d+ templates\)$/.test(v) && v.length <= 130, k);
  }
});

test("dims: every metric's closed vocabulary or format; anything else refused or closed", () => {
  const ok = (metric, dim, value = 1) => R.check_fact({ metric, dim, value });
  ok("pcv.error", "510032770"); ok("pcv.error", "os:SCardSvr"); ok("pcv.error", "os:other");
  ok("pcv.procedure", "Cardiac"); ok("pcv.procedure", "other"); ok("pcv.tube_counter", `${R.hash10("x")}/ArcingCounter`, 3);
  ok("pcv.inventory", "tube_type=MRC_200"); ok("pcv.inventory", `generator_serial=${R.hash10("x")}`);
  const bad = [["pcv.procedure", "Dr Smith Special"], ["pcv.error", "os:Dr Smith"], ["pcv.error", "PatientName = X"], ["pcv.inventory", "tube_serial=T9"],
    ["pcv.inventory", "sw_version=1.2"], ["pcv.inventory", "tube_type=a b"], ["pcv.collision", "Smith"], ["pcv.tube_counter", "U9/ArcingCounter"],
    ["pcv.event", "free text"], ["pcv.nope", ""], ["pcv.run", "x"]];
  for (const [m, d] of bad) assert.throws(() => ok(m, d, m === "pcv.tube_counter" ? 1 : 1), /fact refused/, `${m} ${d}`);
  assert.throws(() => R.check_fact({ metric: "pcv.temperature", dim: "detector", value: NaN }), /fact refused/);
  assert.strictEqual(R.close_dim("pcv.collision", "Smith"), "other");
  assert.strictEqual(R.close_dim("pcv.collision", "FrtLong"), "FrtLong");
  assert.strictEqual(R.close_dim("pcv.error", "os:Some User Text"), "os:other");
  assert.strictEqual(R.code_key({ code: null, category: "Some User Text" }), "os:other");
  assert.strictEqual(R.code_key({ code: null, category: "SCardSvr" }), "os:SCardSvr");
  assert.strictEqual(OS_SOURCES.size, 46);
  // the classifier's own collision dim from data text is closed before it is checked
  const p = R.split_facts({ error_type: "Warning", category: "Geometry", code: 63001127, text: "Collision detected [axis=PatientSmith]" });
  assert.deepStrictEqual(p.own.map((f) => f.dim), ["63001127", "other"]);
  // software version (metadata path) only by pattern
  const m = meta_facts([{ id: "1", system_id: "S", g: "2026-11-03T10:00:00.000000Z", t: "2026-11-03T05:00:00", value: "Dr Smith", h: "ab" },
    { id: "2", system_id: "S", g: "2026-11-04T10:00:00.000000Z", t: "2026-11-04T05:00:00", value: "7.6.2.1", h: "cd" },
    { id: "3", system_id: "S", g: "2026-11-04T10:00:00.000000Z", t: "2026-11-04T05:00:00", value: "7.6.2.1", h: "cd" },
    { id: "4", system_id: "S", g: "2026-04-04T10:00:00.000000Z", t: "2026-04-04T05:00:00", value: "7.6.2.1", h: "ef" }]);
  assert.deepStrictEqual(m.facts.map((f) => f.dim), ["sw_version=other", "sw_version=7.6.2.1"]);
  assert.deepStrictEqual(m.skipped, { outside_partitions: 1, duplicate: 1, existing: 0 });
});

test("exports.skipped is counts only, over a closed set of reasons", () => {
  const gp = group_pass([{ id: 1, lod: true, t: "2026-11-03T10:00:00" }, { id: 2, lod: false, t: null }, { id: 3, lod: false, t: "2026-04-30T23:59:59" },
    { id: 4, lod: false, t: "2029-01-01T00:00:00" }, { id: 5, lod: false, t: "2026-11-03T10:00:00" }]);
  assert.deepStrictEqual(Object.keys(gp.skipped).sort(), [...SKIP_KEYS].sort());
  assert.ok(Object.values(gp.skipped).every(Number.isInteger));
  assert.deepStrictEqual(gp.skipped, { lod: 1, no_time: 1, before_history: 1, outside_partitions: 1, frozen_day: 0 });
});

test("rule errors refuse: an unknown error_type", () => {
  assert.throws(() => prepare({ ...base, id: "1", g: "g", t: "2026-11-03T10:00:00", technical_event_id: 1, error_type: "Fatal" }), /rule error/);
});

test("registry: the 17 keys of migration 010, one dim vocabulary each", () => {
  assert.strictEqual(R.REGISTRY.length, 17);
  assert.deepStrictEqual(R.REGISTRY.map((r) => r.key).sort(), Object.keys(R.DIMS).sort());
  const ge = path.join(os.homedir(), "hep3/hhm_rpp_ge/migrations/010_philips_cv_schema.sql");
  if (fs.existsSync(ge)) {
    const sql = fs.readFileSync(ge, "utf8");
    for (const r of R.REGISTRY) {
      const m = new RegExp(`\\('${r.key.replace(".", "\\.")}', '[^']*', (NULL|'[^']*'), '([a-z]+)', '([a-z]+)', '[^']*', false, (true|false), (\\d+)\\)`).exec(sql);
      assert.ok(m, r.key);
      assert.deepStrictEqual([m[1] === "NULL" ? null : m[1].slice(1, -1), m[2], m[3], m[4] === "true", Number(m[5])], [r.unit, r.category, r.value_kind, r.model_specific, r.version], r.key);
    }
  }
});

// ---------------------------------------------------------------- vendored db.js
// Docker paradigm (S4 merge, 2026-12-22): ge's adapted db.js (PGHOST family and fail-closed TLS through
// utils/db/pg-env.js), as on hhm_rpp_ge DEV_docker f67ae2b. pg-env.js is vendored with it.
test("insight/db.js is hhm_rpp_ge's insight/db.js, byte-identical", () => {
  const sha = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
  const mine = sha(path.join(__dirname, "../../db.js"));
  assert.strictEqual(mine, "7260ba2655e49f2694a9b9ad2c160d94aef31d7744152581faa078fbb118c82d");
  const ge = path.join(os.homedir(), "hep3/hhm_rpp_ge/insight/db.js");
  if (fs.existsSync(ge)) assert.strictEqual(mine, sha(ge), "hhm_rpp_ge changed its db.js: re-vendor and update the checksum");
});

test("utils/db/pg-env.js is hhm_rpp_ge's utils/db/pg-env.js, byte-identical (ge DEV_docker f67ae2b)", () => {
  const sha = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
  assert.strictEqual(sha(path.join(__dirname, "../../../utils/db/pg-env.js")), "0dd3f46f8861df5ddb68d2e8ac987999e5071adf2351513514365ae73997924d");
});

test("reports group fullest first; empty outputs join the first report", () => {
  const F = (d, v) => ({ metric: "pcv.tube_counter", dim: `u/${d}`, value: v });
  const g = group_reports([[F("A", 1)], [], [F("A", 1), F("B", 2)], [F("A", 3)]]);
  assert.strictEqual(g.reports.length, 2);
  assert.deepStrictEqual([...g.reports[0].keys()], ["pcv.tube_counter|u/A", "pcv.tube_counter|u/B"]);
  const inv = (d) => ({ metric: "pcv.inventory", dim: d, value: 1 });
  const s = group_reports([[inv("tube_serial=aaaaaaaaaa"), inv("generator_serial=cccccccccc")], [inv("tube_serial=bbbbbbbbbb"), inv("generator_serial=cccccccccc")]]);
  assert.strictEqual(s.reports.length, 2, "two tube serials conflict on the tube_serial slot");
  assert.ok(rule_text({ code: null, message: " a  b ", description: "x" }) === "a b");
});

test("reports: fullest output first, so a partial copy joins the fullest report it agrees with", () => {
  const F = (s) => [...s.matchAll(/([A-D])(\d)/g)].map(([, d, v]) => ({ metric: "pcv.tube_counter", dim: `u/${d}`, value: Number(v) }));
  const g = group_reports([F("A2B2C1D2"), F("A1B2"), F("B2C1"), F("A2D1")]);
  const show = g.reports.map((r) => [...r.values()].map((x) => `${x.dim.slice(2)}${x.value}`).sort().join("")).sort();
  assert.deepStrictEqual(show, ["A1B2", "A2B2C1D2", "A2D1"]);
});
