"use strict";
// 'system|day|dim|value' -> the tuple key (Codex MRI round 4 P2-2)
const MK = (s) => require("../vocab").cell_key(...s.split("|"));
// MRI-3 derive and its verifier, pure parts and a stubbed derive_step (plan §10). The SQL runs on a local PG14 in
// ~/philips_mri_evidence/mri2/review1/pg/derive_apply.js.
const test = require("node:test");
const assert = require("node:assert");
const D = require("../derive");
const VD = require("../verify_derive");
const P = require("../pending");
const { args } = require("../cli");

test("family labels fail closed: the reviewed wording, else the bare family; never anything else", () => {
  assert.deepStrictEqual(D.family_label("scu|other"), { label: "other", label_reviewed: false });
  assert.deepStrictEqual(D.family_label("a_adui|CA_ADJC_JobComponent::"), { label: "CA_ADJC_JobComponent::", label_reviewed: false });
  const fam = [...require("../allow_families")][0];
  const labels = new Map([[fam, "Scan control X"]]);
  assert.deepStrictEqual(D.family_label(fam, labels), { label: "Scan control X", label_reviewed: true });
  assert.ok(VD.label_ok({ dim_key: "scu|other", label: "other", label_reviewed: false }));
  assert.ok(!VD.label_ok({ dim_key: "scu|other", label: "scu|other", label_reviewed: false }));
  assert.ok(!VD.label_ok({ dim_key: "scu|other", label: "other", label_reviewed: true }));
  assert.ok(VD.label_ok({ dim_key: fam, label: "Scan control X", label_reviewed: true }, labels));
  assert.ok(!VD.label_ok({ dim_key: fam, label: fam.slice(fam.indexOf("|") + 1), label_reviewed: false }, labels));
  // Codex MRI round 2 P2-7: a bare-family label of an unreviewed dim is not ok
  assert.ok(!VD.label_ok({ dim_key: "scu|X(y)", label: "X(y)", label_reviewed: false }));
});

test("build_families: numbers as numbers, the rule version, label per row", () => {
  const f = D.build_families([{ dim_key: "scu|other", n: "7", systems: 2, first_seen: "2026-12-01T00:00:00.000000", last_seen: "2026-12-02T00:00:00.000000" }]);
  assert.deepStrictEqual(f[0], { dim_key: "scu|other", label: "other", label_reviewed: false, n: 7, systems: 2,
    first_seen: "2026-12-01T00:00:00.000000", last_seen: "2026-12-02T00:00:00.000000", rule_version: require("../rules").RULE_VERSION });
});

test("leak check: every daily dim inside its closed vocabulary", () => {
  const fam = [...require("../allow_families")][0];
  const sub = [...require("../allow_subsystems")][0];
  for (const [m, d] of [["pmr.error", fam], ["pmr.warning", `${sub}|other`], ["pmr.fatal", "other|other"], ["pmr.trace", `I|${sub}`], ["pmr.trace", "S|other"],
    ["pmr.magnet_event", "FLD_ON"], ["pmr.magnet_selftest", "other"], ["pmr.magnet_selftest", "MMU_pressure"], ["pmr.scan", ""], ["pmr.gradient_temp", "hotspot"],
    ["pmr.connectivity", "worklist"]]) assert.ok(VD.dim_ok(m, d), `${m} ${d}`);
  for (const [m, d] of [["pmr.error", "scu|Some free text"], ["pmr.error", "nosuchsub|other"], ["pmr.error", "other"], ["pmr.trace", "E|other"], ["pmr.trace", "I|nosuchsub"],
    ["pmr.magnet_event", "LHe1"], ["pmr.magnet_selftest", "free text"], ["pmr.scan", "x"], ["pmr.unknown", ""]]) assert.ok(!VD.dim_ok(m, d), `${m} ${d}`);
});

test("capabilities_js and same_rows: multisets both ways", () => {
  const daily = [{ system_id: "S", metric_key: "pmr.scan", local_day: "2026-12-02", n: "3" }, { system_id: "S", metric_key: "pmr.scan", local_day: "2026-12-01", n: "2" }];
  const want = [{ system_id: "S", metric_key: "pmr.scan", first_day: "2026-12-01", last_day: "2026-12-02", days: 2, n: "5" }];
  assert.strictEqual(VD.same_rows(VD.capabilities_js(daily), want).diffs, 0);
  assert.strictEqual(VD.same_rows([...want, ...want], want).diffs, 1);
  assert.strictEqual(VD.same_rows([], want).diffs, 1);
});

test("daily SQL: the pending-days scope uses range joins on host_local (partition pruning) and the day list for tallies; p95 for gauges only", () => {
  const days = D.daily_select(true), full = D.daily_select(false);
  assert.strictEqual((days.match(/ON [fm]\.host_local >= d\.day AND [fm]\.host_local < d\.day \+ 1/g) || []).length, 2);
  assert.match(days, /t\.local_day = ANY\(\$2::date\[\]\)/);
  assert.doesNotMatch(full, /\$2/);
  assert.match(full, /CASE WHEN f\.metric_key IN \('pmr\.gradient_temp', 'pmr\.gradient_load'\) THEN percentile_cont\(0\.95\)/);
  assert.strictEqual((full.match(/FROM insight\.philips_mri_(facts|tallies|magnet_facts)\b/g) || []).length, 3);
  assert.match(VD.DAILY_EXPECTED_SQL, /row_number\(\) OVER/);
  assert.doesNotMatch(VD.DAILY_EXPECTED_SQL, /array_agg/);
});

// derive_step against a stub: pending { S1: [day], S2: "full" }
function stub({ pending, owed = false, fail = null }) {
  const log = [];
  let p = JSON.parse(JSON.stringify(pending));
  let families_pending = owed;
  const c = {
    log,
    async oneOrNone(sql, a) {
      if (/'families_pending'/.test(sql)) return { c: families_pending };
      if (/-> 'pending'/.test(sql)) return { p };
      if (/watermark_id::text AS w/.test(sql)) return { w: "500" };
      throw new Error(sql);
    },
    async any() { throw new Error("no SYSTEMS_SQL expected without --full"); },
    async result(sql, a) {
      log.push([/^DELETE/.test(sql) ? "delete" : "insert", a[0], a[1] === undefined ? "full" : a[1]]);
      if (fail && a[0] === fail) throw new Error("boom");
      return { rowCount: 1 };
    },
    async none(sql, a) {
      if (/#- ARRAY\['pending', \$2::text\], '\{families_pending\}', 'true'\)/.test(sql)) { const q = { ...p }; delete q[a[1]]; p = q; families_pending = true; }
      else if (/- 'families_pending'/.test(sql)) families_pending = false;
      else if (/last_run_status = \$4/.test(sql)) log.push(["last_run", a[3], a[5]]);
    },
    async tx(fn) { return fn(c); },
  };
  return c;
}

test("derive_step: each pending system in its own scope, its entry cleared; families rebuilt once; the extract watermark recorded", async () => {
  const c = stub({ pending: { S1: ["2026-12-01"], S2: "full" } });
  let rebuilt = 0;
  const r = await D.derive_step(c, { run_id: "r", rebuild: async () => { rebuilt++; return { families: 1 }; } });
  assert.deepStrictEqual(c.log.filter((x) => x[0] !== "last_run"), [["delete", "S1", ["2026-12-01"]], ["insert", "S1", ["2026-12-01"]], ["delete", "S2", "full"], ["insert", "S2", "full"]]);
  assert.strictEqual(rebuilt, 1);
  assert.deepStrictEqual(r.pending_after, {});
  assert.deepStrictEqual(c.log.find((x) => x[0] === "last_run"), ["last_run", "ok", "500"]);
});

test("derive_step: nothing pending and nothing owed: no rebuild; owed families alone: rebuilt", async () => {
  let rebuilt = 0;
  const rebuild = async () => { rebuilt++; return {}; };
  await D.derive_step(stub({ pending: {} }), { rebuild });
  assert.strictEqual(rebuilt, 0);
  await D.derive_step(stub({ pending: {}, owed: true }), { rebuild });
  assert.strictEqual(rebuilt, 1);
});

test("derive_step: a failing system keeps its pending entry, later systems are not touched, the run is recorded as error with no watermark", async () => {
  const c = stub({ pending: { S1: ["2026-12-01"], S2: ["2026-12-02"], S3: ["2026-12-03"] }, fail: "S2" });
  await assert.rejects(D.derive_step(c, { rebuild: async () => ({}) }), /boom/);
  assert.ok(!c.log.some((x) => x[1] === "S3"), "derived S3 after S2 failed");
  assert.deepStrictEqual(c.log.find((x) => x[0] === "last_run"), ["last_run", "error", null]);
});

test("pending: merge sorts and dedupes, too many days or a malformed day become full", () => {
  assert.deepStrictEqual(P.merge_pending({ S: ["2026-12-02"] }, "S", ["2026-12-01", "2026-12-02"]), { S: ["2026-12-01", "2026-12-02"] });
  assert.deepStrictEqual(P.merge_pending({}, "S", ["x"]), { S: "full" });
  const many = Array.from({ length: P.PENDING_FULL_DAYS + 1 }, (_, i) => `2026-10-${String(i + 1).padStart(2, "0")}`.replace("2026-10-32", "2026-11-01"));
  assert.deepStrictEqual(P.merge_pending({}, "S", many), { S: "full" });
  assert.strictEqual(P.DERIVE_JOB, "philips_mri_derive");
});

test("derive arguments: --full needs --apply; derive-verify takes nothing", () => {
  assert.deepStrictEqual([args(["derive"]).cmd, args(["derive"]).apply], ["derive", false]);
  assert.deepStrictEqual([args(["derive", "--apply", "--full"]).full, args(["derive", "--apply"]).apply], [true, true]);
  assert.throws(() => args(["derive", "--full"]), /needs --apply/);
  assert.throws(() => args(["derive", "--from", "2026-12-01"]), /only --apply and --full/);
  assert.throws(() => args(["derive-verify", "--apply"]), /takes/);
  assert.throws(() => args(["--apply", "--full"]), /only for derive/);
});

// Codex MRI round 2 P2-7: a check that catches a broken writer stays safe when the writer is broken
test("derive-verify output never carries an unreviewed dim, label or system id; still not clean", async () => {
  const MARK = "SYNTHETIC_MARKER_TEXT";
  const daily = [{ system_id: "S1", local_day: "2026-12-01", metric_key: "pmr.error", dim: `scu|${MARK}`, n: "1", value_sum: null, value_min: null, value_max: null, value_p95: null, value_last: null, first_at: "2026-12-01T00:00:00.000000", last_at: "2026-12-01T00:00:00.000000" },
    { system_id: `S1 ${MARK}`, local_day: "2026-12-01", metric_key: "pmr.trace", dim: "I|other", n: "1", value_sum: null, value_min: null, value_max: null, value_p95: null, value_last: null, first_at: null, last_at: null }];
  const fams = [{ dim_key: `scu|${MARK}`, label: MARK, label_reviewed: false, n: "1", systems: 1, first_seen: "2026-12-01T00:00:00.000000", last_seen: "2026-12-01T00:00:00.000000" },
    { dim_key: "scu|other", label: `x ${MARK}`, label_reviewed: false, n: "1", systems: 1, first_seen: "2026-12-01T00:00:00.000000", last_seen: "2026-12-01T00:00:00.000000" }];
  const t = { async any(sql) {
    if (sql === VD.DAILY_STORED_SQL) return daily;
    if (sql === VD.DAILY_EXPECTED_SQL) return [];
    if (sql === VD.FAMILIES_STORED_SQL) return fams;
    if (sql === VD.FAMILIES_EXPECTED_SQL) return [];
    return [{ system_id: `S9 ${MARK}`, metric_key: "pmr.error", first_day: "2026-12-01", last_day: "2026-12-01", days: 1, n: 1 }];
  } };
  const r = await VD.verify_derive(t);
  const out = JSON.stringify(r, null, 1);
  assert.strictEqual(r.clean, false);
  assert.ok(!out.includes(MARK), "the report carries the marker");
  assert.deepStrictEqual([r.leak.daily_dims_outside, r.leak.by_metric, r.leak.labels_outside], [1, { "pmr.error": 1 }, 2]);
  assert.ok(out.includes("<unreviewed>"));
});

test("build_families refuses a severity dim outside the allow-lists (its text not in the error)", () => {
  const MARK = "SYNTHETIC_MARKER_TEXT";
  assert.throws(() => D.build_families([{ dim_key: `scu|${MARK}`, n: "1", systems: 1 }]), (e) => /outside the allow-lists/.test(e.message) && !e.message.includes(MARK));
  assert.throws(() => D.build_families([{ dim_key: `${MARK}|other`, n: "1", systems: 1 }]), /outside the allow-lists/);
});

test("verify_magnet report keys: an unreviewed dim or system id is redacted", () => {
  const VM = require("../verify_magnet");
  const MARK = "SYNTHETIC_MARKER_TEXT";
  const r = VM.compare(new Map([[MK(`SME00001|2026-12-01|${MARK}|1`), 1], [MK(`S1 ${MARK}|2026-12-01|FLD_ON|`), 1]]), new Map([[MK("SME00001|2026-12-01|MMU_pressure|0"), 1]]));
  assert.ok(r.diffs.length === 3 && !JSON.stringify(r).includes(MARK));
  assert.strictEqual(r.diffs.find((d) => d.key.startsWith("SME00001|2026-12-01|MMU")).key, "SME00001|2026-12-01|MMU_pressure|0");
});

// Codex MRI round 4 P2-2: two tuples that serialised alike ('S|2026-12-01' on 12-02, 'S' on 12-01 with dim
// '2026-12-02|other') are two cells, each a difference
test("magnet cells: a '|' in a system id or dim no longer makes two tuples one key", () => {
  const VM = require("../verify_magnet");
  const { cell_key } = require("../vocab");
  const got = new Map([[cell_key("S|2026-12-01", "2026-12-02", "other", "1"), 1]]);
  const want = new Map([[cell_key("S", "2026-12-01", "2026-12-02|other", "1"), 1]]);
  const r = VM.compare(got, want);
  assert.deepStrictEqual([r.cells, r.diffs.length], [2, 2]);
  // the stored side's map, through verify_magnet's own reader
  return VM.stored({ any: async () => [{ system_id: "S|2026-12-01", day: "2026-12-02", dim: "other", value: "1", n: "1" },
    { system_id: "S", day: "2026-12-01", dim: "2026-12-02|other", value: "1", n: "1" }] }, "stt_magnet").then((m) => assert.strictEqual(m.size, 2));
});

// Codex MRI round 3 P2-1: an uppercase word is not a system id; the three reports share vocab.js's rule
test("PROBEWORD as a system id is redacted in a self-test cell and a daily row; SME00001 is printed", () => {
  const VM = require("../verify_magnet");
  const r = VM.compare(new Map([[MK("PROBEWORD|2026-12-01|MMU_pressure|0"), 1]]), new Map());
  assert.ok(!JSON.stringify(r).includes("PROBEWORD"));
  assert.strictEqual(r.diffs[0].key, "<unreviewed>|2026-12-01|MMU_pressure|0");
  const row = (sys) => ({ system_id: sys, local_day: "2026-12-01", metric_key: "pmr.scan", dim: "started", n: "1" });
  const d = VD.same_rows([row("PROBEWORD"), row("SME00001")], []);
  assert.ok(!JSON.stringify(d).includes("PROBEWORD"));
  assert.deepStrictEqual(d.sample.map((x) => x.row.system_id).sort(), ["<unreviewed>", "SME00001"]);
});

// Codex MRI round 2 P3-4
test("the gauges are pinned in the verifier and equal derive's (p95 for exactly these two)", () => {
  assert.deepStrictEqual([...VD.GAUGES].sort(), ["pmr.gradient_load", "pmr.gradient_temp"]);
  assert.deepStrictEqual([...D.GAUGES].sort(), [...VD.GAUGES].sort());
  const src = require("fs").readFileSync(require.resolve("../verify_derive"), "utf8");
  assert.doesNotMatch(src, /require\("\.\/derive"\)/);
});

// Codex MRI round 2 P2-8
test("coverage: logged needs counted lines; a spanned day without them is silent; a day no span touches is unknown", () => {
  const { COVERAGE_SQL } = require("../derived_sql");
  assert.match(COVERAGE_SQL, /CASE WHEN coalesce\(l\.lines, 0\) > 0 THEN 'logged' WHEN c\.captures IS NOT NULL THEN 'silent' ELSE 'unknown' END/);
  assert.doesNotMatch(COVERAGE_SQL, /no_data/);
});

// Codex MRI round 5 P2-6: pending days print as records whose system_id the CLI redacts; a map key was printed as stored
test("pending_records: one record per key, system_id redacted on print, days as a count", () => {
  const { redact_out } = require("../vocab");
  const recs = D.pending_records({ PROBEWORD: ["2026-12-01"], "S|x": ["2026-12-01", "2026-12-02"], SME00001: ["2026-12-03"] });
  const out = JSON.stringify(redact_out({ pending_after: recs }));
  assert.ok(!out.includes("PROBEWORD") && !out.includes("S|x"));
  assert.deepStrictEqual(redact_out(recs), [{ system_id: "<unreviewed>", days: 1 }, { system_id: "SME00001", days: 1 }, { system_id: "<unreviewed>", days: 2 }]);
  assert.deepStrictEqual(D.pending_records({}), []);
});

test("run_derive --apply --full: an orphan pending key is printed as a redacted record (load's lock and preflight stubbed)", async () => {
  const lid = require.resolve("../load"), did = require.resolve("../derive");
  const real_load = require.cache[lid], real_derive = require.cache[did];
  require.cache[lid] = { ...real_load, exports: { ...real_load.exports, with_lock: (db, fn) => fn(db), preflight: async () => ({ user: "w", schema_version: 13 }) } };
  delete require.cache[did];
  try {
    const D2 = require("../derive");
    const c = stub({ pending: { PROBEWORD: ["2026-12-01"] } });
    c.any = async () => []; // SYSTEMS_SQL: the orphan has no captures, facts or daily rows
    const r = await D2.run_derive(c, { mode: "apply", full: true, run_id: "r" });
    const printed = JSON.stringify(require("../vocab").redact_out(r));
    assert.ok(!printed.includes("PROBEWORD"), printed);
    assert.deepStrictEqual(r.pending_after, [{ system_id: "PROBEWORD", days: 1 }]);
  } finally { require.cache[lid] = real_load; require.cache[did] = real_derive; }
});
