"use strict";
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
  const labels = new Map([["scu|X(y)", "Scan control X"]]);
  assert.deepStrictEqual(D.family_label("scu|X(y)", labels), { label: "Scan control X", label_reviewed: true });
  assert.ok(VD.label_ok({ dim_key: "scu|other", label: "other", label_reviewed: false }));
  assert.ok(!VD.label_ok({ dim_key: "scu|other", label: "scu|other", label_reviewed: false }));
  assert.ok(!VD.label_ok({ dim_key: "scu|other", label: "other", label_reviewed: true }));
  assert.ok(VD.label_ok({ dim_key: "scu|X(y)", label: "Scan control X", label_reviewed: true }, labels));
  assert.ok(!VD.label_ok({ dim_key: "scu|X(y)", label: "X(y)", label_reviewed: false }, labels));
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
