"use strict";
// CV-4 findings (PLAN-PHILIPS-CV-INSIGHTS.md §12): the vendored fold, the registry, every rule's boundaries, the
// event rule on synthetic serial changes, the reconcile, the evidence check, the stage step, and the masked prod
// fixture's replay against the design's list (§12.2, cv4/out/30). Synthetic or masked data only.
const test = require("node:test");
const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");

const { replay_system } = require("../../findings/state");
const { build_context, dnum, dstr, ERROR_EXCLUDED, WARNING_EXCLUDED } = require("../findings/context");
const R = require("../findings/rules");
const { as_philips_rows, reconcile, canon } = require("../findings/run");
const { unsafe_strings, invariants, compare_findings } = require("../findings/verify");
const V = require("../findings/verify_sql");
const stage = require("../stage");

const { pcv_finding_rules, pcv_catalog_rows, validate_pcv_finding_rules } = R;
const rule = (k) => pcv_finding_rules.find((r) => r.key === k);

// ---------------------------------------------------------------- helpers
const D0 = "2026-09-01";
const day = (i) => dstr(dnum(D0) + i);
// covered: day indexes (default 0..n-1); cells: [[i, metric, dim, n], ...]
function ctx_of({ n = 40, covered = null, cells = [], system_id = "SYS1" } = {}) {
  const idx = covered || [...Array(n).keys()];
  return build_context({
    system_id,
    days: idx.map((i) => ({ day: day(i), last_at: `${day(i)}T23:59:59.000Z` })),
    daily: cells.map(([i, m, dim, x]) => ({ day: day(i), m, dim, n: x })),
  });
}
const replay = (ctx, key) => as_philips_rows(replay_system(ctx, [rule(key)]));
const fill = (from, to, m, dim, x) => Array.from({ length: to - from + 1 }, (_, k) => [from + k, m, dim, x]);
const CODE = "730999900"; // a residual error code (not excluded)

// ---------------------------------------------------------------- vendored fold
test("insight/findings/{state,rules,context}.js are hhm_rpp_ge's, byte-identical (Q81)", () => {
  const sha = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
  const want = {
    "state.js": "e42e22577fbc66724d63d51eca47a758c71c91de301d3c27caf1c26f9212b00f",
    "rules.js": "50a7ba4f7ff50cb3d5211d510cc1e62f2118fb6691137e37904c330010f30ffc",
    "context.js": "3833c43065eae58a698b72e3e53c3193df63270635a37c597a4cae1a732a5bb3",
  };
  for (const [f, h] of Object.entries(want)) {
    const mine = sha(path.join(__dirname, "../../findings", f));
    assert.strictEqual(mine, h, f);
    const ge = path.join(os.homedir(), "hep3/hhm_rpp_ge/insight/findings", f);
    if (fs.existsSync(ge)) assert.strictEqual(mine, sha(ge), `hhm_rpp_ge changed its findings/${f}: re-vendor and update the checksum`);
  }
});

// ---------------------------------------------------------------- registry
test("registry: 8 rules, pcv_ keys, valid, internal, catalog rows", () => {
  assert.deepStrictEqual(validate_pcv_finding_rules(), []);
  assert.deepStrictEqual(pcv_finding_rules.map((r) => r.key), ["pcv_error_storm", "pcv_warning_storm", "pcv_xray_not_possible",
    "pcv_tube_generator_fault", "pcv_mains_power_fault", "pcv_ippc_disk_failures", "pcv_archive_failures", "pcv_tube_changed"]);
  const cat = pcv_catalog_rows();
  assert.strictEqual(cat.length, 8);
  assert.ok(cat.every((r) => r.customer_visible === false && r.rule_version === 1 && /^pcv_[a-z_]+$/.test(r.finding_key)));
  assert.strictEqual(cat.find((r) => r.finding_key === "pcv_mains_power_fault").category, "environment");
  assert.strictEqual(cat.find((r) => r.finding_key === "pcv_tube_changed").default_severity, "info");
  const bad = validate_pcv_finding_rules([{ ...rule("pcv_error_storm"), key: "cv_x" }, { ...rule("pcv_archive_failures"), customer_visible: true }]);
  assert.strictEqual(bad.length, 2);
});

test("storm residuals: the agreed exclusions; the independent SQL writes the same lists out", () => {
  assert.ok(ERROR_EXCLUDED.includes("620000008") && ERROR_EXCLUDED.includes("510032770") && ERROR_EXCLUDED.length === 23);
  assert.ok(WARNING_EXCLUDED.includes("63001127") && WARNING_EXCLUDED.includes("830020114") && WARNING_EXCLUDED.length === 29);
  const p = (s) => s.match(/\d+/g).sort();
  assert.deepStrictEqual(p(V.ERROR_EXCLUDED), [...ERROR_EXCLUDED].sort());
  assert.deepStrictEqual(p(V.WARNING_EXCLUDED), [...WARNING_EXCLUDED].sort());
});

// ---------------------------------------------------------------- rule 1
test("error storm: floor 100 and 10x baseline, needs 7 covered days of baseline", () => {
  const base = fill(0, 27, "pcv.error", CODE, 5); // baseline median 5 -> needs >= max(100, 50)
  assert.strictEqual(replay(ctx_of({ cells: [...base, [28, "pcv.error", CODE, 99]] }), "pcv_error_storm").length, 0);
  const r = replay(ctx_of({ cells: [...base, [28, "pcv.error", CODE, 100]] }), "pcv_error_storm");
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].severity, "medium");
  assert.strictEqual(r[0].observed, 100);
  assert.strictEqual(r[0].baseline, 5);
  assert.strictEqual(r[0].evidence.first.variant, "spike");
  const high = fill(0, 27, "pcv.error", CODE, 11); // median 11 -> needs 110
  assert.strictEqual(replay(ctx_of({ cells: [...high, [28, "pcv.error", CODE, 109]] }), "pcv_error_storm").length, 0);
  // no baseline: day 5 of the history (5 covered days before)
  assert.strictEqual(replay(ctx_of({ cells: [[5, "pcv.error", CODE, 5000]] }), "pcv_error_storm").length, 0);
  // excluded codes never count (620000008 DICOM DUL, 510032770)
  assert.strictEqual(replay(ctx_of({ cells: [[28, "pcv.error", "620000008", 5000], [29, "pcv.error", "510032770", 5000]] }), "pcv_error_storm").length, 0);
});

test("error storm: high with >= 3 storm days in 28; severity never falls", () => {
  const cells = [...fill(0, 39, "pcv.error", CODE, 1), [20, "pcv.error", CODE, 200], [24, "pcv.error", CODE, 200], [30, "pcv.error", CODE, 200]];
  const r = replay(ctx_of({ cells }), "pcv_error_storm");
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].severity, "high");
  assert.deepStrictEqual(r[0].evidence.severity_history.map((h) => h.severity), ["medium", "high"]);
});

test("error storm, persistent variant: one code >= 50 on >= 5 of the last 7 covered days", () => {
  const run = (k, x) => replay(ctx_of({ cells: fill(10, 10 + k - 1, "pcv.error", CODE, x) }), "pcv_error_storm");
  assert.strictEqual(run(4, 60).length, 0);
  assert.strictEqual(run(5, 49).length, 0);
  const r = run(5, 50);
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].evidence.first.variant, "persistent");
  assert.deepStrictEqual(r[0].evidence.first.codes, [{ code: CODE, days: 5 }]);
  assert.strictEqual(r[0].severity, "medium");
  assert.strictEqual(r[0].baseline, null);
  // an excluded code never makes it persistent
  assert.strictEqual(replay(ctx_of({ cells: fill(10, 20, "pcv.error", "620000008", 500) }), "pcv_error_storm").length, 0);
});

// ---------------------------------------------------------------- rule 2
test("warning storm: floor 1,000 and 10x; collisions and connectivity left out", () => {
  const base = fill(0, 27, "pcv.warning", "40000023", 2);
  assert.strictEqual(replay(ctx_of({ cells: [...base, [28, "pcv.warning", "40000023", 999]] }), "pcv_warning_storm").length, 0);
  assert.strictEqual(replay(ctx_of({ cells: [...base, [28, "pcv.warning", "40000023", 1000]] }), "pcv_warning_storm").length, 1);
  assert.strictEqual(replay(ctx_of({ cells: [...base, [28, "pcv.warning", "63001127", 5000], [29, "pcv.warning", "680000010", 5000]] }), "pcv_warning_storm").length, 0);
});

// ---------------------------------------------------------------- rule 3
test("X-ray not possible: >= 10 and >= 5x baseline; the floor alone without a baseline", () => {
  const m = "pcv.xray_not_possible";
  assert.strictEqual(replay(ctx_of({ cells: [[3, m, null, 10]] }), "pcv_xray_not_possible").length, 1, "no baseline yet: floor alone");
  assert.strictEqual(replay(ctx_of({ cells: [[3, m, null, 9]] }), "pcv_xray_not_possible").length, 0);
  assert.strictEqual(replay(ctx_of({ cells: [...fill(0, 27, m, null, 2), [28, m, null, 10]] }), "pcv_xray_not_possible").length, 1);
  assert.strictEqual(replay(ctx_of({ cells: [...fill(0, 27, m, null, 3), [28, m, null, 14]] }), "pcv_xray_not_possible").length, 0);
});

// ---------------------------------------------------------------- rule 4
test("tube / generator: >= 2 days of 7 or >= 20 on one; high with >= 7 days in 28; mains dims don't count", () => {
  const m = "pcv.generator_fault";
  assert.strictEqual(replay(ctx_of({ cells: [[10, m, "grid_leakage", 19]] }), "pcv_tube_generator_fault").length, 0);
  assert.strictEqual(replay(ctx_of({ cells: [[10, m, "grid_leakage", 20]] }), "pcv_tube_generator_fault").length, 1);
  assert.strictEqual(replay(ctx_of({ cells: [[10, m, "tube_arcing", 1], [16, m, "tube_arcing", 1]] }), "pcv_tube_generator_fault").length, 1);
  assert.strictEqual(replay(ctx_of({ cells: [[10, m, "tube_arcing", 1], [17, m, "tube_arcing", 1]] }), "pcv_tube_generator_fault").length, 0, "8 days apart");
  const r = replay(ctx_of({ cells: fill(10, 16, m, "generator_exception", 1) }), "pcv_tube_generator_fault");
  assert.strictEqual(r[0].severity, "high");
  assert.strictEqual(replay(ctx_of({ cells: fill(10, 20, m, "mains_undervoltage", 5) }), "pcv_tube_generator_fault").length, 0);
});

// ---------------------------------------------------------------- rules 5-7
test("mains power (low, environment), IP-PC disks (days), archive failures (low)", () => {
  const g = "pcv.generator_fault";
  assert.strictEqual(replay(ctx_of({ cells: [[10, g, "miu_phase", 1]] }), "pcv_mains_power_fault").length, 0);
  const pw = replay(ctx_of({ cells: [[10, g, "miu_phase", 1], [11, g, "adu_undervoltage", 3]] }), "pcv_mains_power_fault");
  assert.strictEqual(pw.length, 1);
  assert.strictEqual(pw[0].severity, "low");
  assert.strictEqual(pw[0].observed, 4);
  const ip = "pcv.ippc";
  assert.strictEqual(replay(ctx_of({ cells: fill(10, 11, ip, "post_disk", 9) }), "pcv_ippc_disk_failures").length, 0);
  const d = replay(ctx_of({ cells: fill(10, 12, ip, "post_disk", 9) }), "pcv_ippc_disk_failures");
  assert.strictEqual(d[0].observed, 3, "observed = days");
  assert.strictEqual(replay(ctx_of({ cells: fill(10, 20, ip, "post_failed", 9) }), "pcv_ippc_disk_failures").length, 0, "a POST line with no disk named");
  const c = "pcv.connectivity";
  assert.strictEqual(replay(ctx_of({ cells: fill(10, 20, c, "archive_config", 9) }), "pcv_archive_failures").length, 0);
  const a = replay(ctx_of({ cells: [[10, c, "archive_job_failed", 1], [12, c, "storage_commit_failed", 1], [14, c, "archive_job_failed", 1]] }), "pcv_archive_failures");
  assert.strictEqual(a[0].severity, "low");
});

// ---------------------------------------------------------------- resolve over covered days only (Q78)
test("resolve after 14 covered days without a trip; uncovered days never count", () => {
  const g = "pcv.generator_fault";
  const cells = [[10, g, "grid_leakage", 20]];
  const r = replay(ctx_of({ n: 40, cells }), "pcv_tube_generator_fault");
  // the window keeps tripping through day 16 (D-6..D holds day 10); 14 covered days later = day 30
  assert.strictEqual(r[0].status, "resolved");
  assert.strictEqual(r[0].evidence.last_trip_day, day(16));
  assert.strictEqual(r[0].evidence.resolved_day, day(30));
  assert.strictEqual(r[0].opened_at, `${day(10)}T00:00:00.000Z`);
  // a 30-day gap with no coverage: still open at the system's last covered day
  const gap = [...Array(20).keys(), 50, 51];
  const o = replay(ctx_of({ covered: gap, cells }), "pcv_tube_generator_fault");
  assert.strictEqual(o[0].status, "open");
  assert.strictEqual(o[0].data_through, day(51));
});

test("cells on days with no coverage are ignored", () => {
  const r = replay(ctx_of({ covered: [...Array(9).keys()], cells: [[10, "pcv.generator_fault", "grid_leakage", 50]] }), "pcv_tube_generator_fault");
  assert.strictEqual(r.length, 0);
});

// ---------------------------------------------------------------- rule 8 (event)
test("tube changed: biplane serials on day 1 are not changes; a later serial opens, resolves 30 days later or at the next", () => {
  const inv = "pcv.inventory";
  const t = (i, k) => [i, inv, `tube_serial=${String(k).padStart(10, "0")}`, 1];
  const g = (i, k) => [i, inv, `generator_serial=${String(k).padStart(10, "0")}`, 1];
  assert.strictEqual(replay(ctx_of({ n: 90, cells: [t(2, 1), t(2, 2), g(2, 1), t(40, 1), t(40, 2)] }), "pcv_tube_changed").length, 0);
  const r = replay(ctx_of({ n: 90, cells: [t(2, 1), g(2, 1), t(20, 2)] }), "pcv_tube_changed");
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].severity, "info");
  assert.strictEqual(r[0].status, "resolved");
  assert.strictEqual(r[0].evidence.resolved_day, day(50));
  assert.strictEqual(r[0].evidence.field, "tube_serial");
  assert.strictEqual(r[0].evidence.ordinal, 2);
  assert.ok(!JSON.stringify(r[0].evidence).includes("0000000002"), "never the serial value");
  const two = replay(ctx_of({ n: 90, cells: [t(2, 1), t(20, 2), g(30, 2)] }), "pcv_tube_changed");
  assert.deepStrictEqual(two.map((x) => [x.evidence.opened_day, x.evidence.resolved_day, x.evidence.resolved_by]),
    [[day(20), day(30), "next_replacement"], [day(30), day(60), "open_days"]]);
  // first seen on an uncovered day: opens on the next covered day
  const u = replay(ctx_of({ covered: [0, 1, 2, 25, 26], cells: [t(1, 1), t(20, 2)] }), "pcv_tube_changed");
  assert.strictEqual(u[0].evidence.opened_day, day(25));
  assert.strictEqual(u[0].status, "open");
});

// ---------------------------------------------------------------- run helpers
test("as_philips_rows relabels the fold's ge_ct source and refuses other keys", () => {
  const rows = replay_system(ctx_of({ cells: [[10, "pcv.generator_fault", "grid_leakage", 20]] }), [rule("pcv_tube_generator_fault")]);
  assert.strictEqual(rows[0].source, "ge_ct");
  assert.strictEqual(as_philips_rows(rows)[0].source, "philips_cv");
  assert.throws(() => as_philips_rows([{ ...rows[0], finding_key: "cv_error_storm" }]), /not a Philips CV finding key/);
});

test("reconcile: equal rows unchanged (jsonb key order, number types), changed rows upserted, missing rows deleted", () => {
  const rows = replay(ctx_of({ cells: [[10, "pcv.generator_fault", "grid_leakage", 20], [35, "pcv.generator_fault", "grid_leakage", 20]] }), "pcv_tube_generator_fault");
  assert.strictEqual(rows.length, 2);
  const k = (r) => `${r.finding_key}|${new Date(r.opened_at).toISOString()}`;
  // jsonb gives keys back in its own order: reverse every object's keys, deeply
  const rev = (v) => (Array.isArray(v) ? v.map(rev) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).reverse().map((x) => [x, rev(v[x])])) : v);
  const as_db = (r) => ({ ...r, opened_at: new Date(r.opened_at), last_evaluated: new Date(r.last_evaluated), observed: String(r.observed),
    evidence: rev(r.evidence) });
  const want = new Map(rows.map((r) => [k(r), r]));
  const same = reconcile(new Map(rows.map((r) => [k(r), as_db(r)])), want);
  assert.deepStrictEqual([same.del.length, same.ups.length, same.same], [0, 0, 2]);
  const changed = new Map(rows.map((r) => [k(r), as_db({ ...r, severity: "high" })]));
  assert.strictEqual(reconcile(changed, want).ups.length, 2);
  const extra = new Map([...rows.map((r) => [k(r), as_db(r)]), ["pcv_x|2026-01-01T00:00:00.000Z", { finding_key: "pcv_x" }]]);
  assert.strictEqual(reconcile(extra, want).del.length, 1);
  assert.notStrictEqual(canon(rows[0]), canon({ ...rows[0], data_through: day(1) }));
});

// ---------------------------------------------------------------- verify helpers
test("evidence check: days, codes, closed words and os: dims pass; anything else fails", () => {
  assert.deepStrictEqual(unsafe_strings({ a: ["2026-01-02", "510032770", "grid_leakage", "os:other", "spike"], b: { c: 1, d: null, e: true } }), []);
  assert.strictEqual(unsafe_strings({ a: "a1b2c3d4e5" }).length, 1, "a hash");
  assert.strictEqual(unsafe_strings({ a: "Patient Name" }).length, 1);
  assert.strictEqual(unsafe_strings({ "Bad Key": 1 }).length, 1);
  const rows = replay_system(ctx_of({ cells: [...fill(0, 27, "pcv.error", CODE, 5), [28, "pcv.error", CODE, 500], [30, "pcv.ippc", "post_disk", 1]] }), pcv_finding_rules);
  assert.deepStrictEqual(rows.flatMap((r) => unsafe_strings(r.evidence)), []);
});

test("invariants: one open per key, open = last covered day, source, versions", () => {
  const rows = as_philips_rows(replay(ctx_of({ n: 20, cells: [[10, "pcv.generator_fault", "grid_leakage", 20]] }), "pcv_tube_generator_fault"));
  const last = new Map([["SYS1", day(19)]]);
  assert.deepStrictEqual(invariants(rows, last), []);
  assert.strictEqual(invariants([...rows, { ...rows[0], opened_at: `${day(12)}T00:00:00.000Z` }], last).length, 1);
  assert.strictEqual(invariants(rows, new Map([["SYS1", day(18)]])).length, 1);
  assert.strictEqual(invariants([{ ...rows[0], source: "ge_cv" }], last).length, 1);
  // the SQL's rows carry the evidence days at top level
  const sql = rows.map((r) => ({ ...r, opened_day: r.evidence.opened_day, last_trip_day: r.evidence.last_trip_day, trip_days: r.evidence.trip_days }));
  assert.ok(compare_findings(sql, rows).ok);
  assert.strictEqual(compare_findings(sql, [{ ...rows[0], severity: "high" }]).differ.length, 1);
  assert.strictEqual(compare_findings(sql, [{ ...rows[0], evidence: { ...rows[0].evidence, trip_days: 99 } }]).differ.length, 1);
});

// ---------------------------------------------------------------- stage step (Q84)
test("stage: the findings step runs only with the switch (or for the rehearsal), after derive, when caught up", async () => {
  const calls = [];
  const conn = {
    one: async (q) => (/pg_try_advisory_lock/.test(q) ? { got: true } : { ok: true }),
    oneOrNone: async () => ({ c: false }),
    any: async (q) => (/job_name = ANY/.test(q) ? [{ job_name: "philips_cv_extract", w: "5" }, { job_name: "philips_cv_derive", w: "5" }] : []),
  };
  const steps = {
    reconcile: async () => ({}), extract: async () => { calls.push("extract"); return {}; }, derive: async () => { calls.push("derive"); return {}; },
    findings: async () => { calls.push("findings"); return { stats: { systems: 1, findings: 2, open: 1, inserted: 0, updated: 0, deleted: 0 }, watermark: 5 }; },
  };
  const env = process.env.INSIGHT_PHILIPS_CV_FINDINGS_ENABLED;
  try {
    delete process.env.INSIGHT_PHILIPS_CV_FINDINGS_ENABLED;
    let r = await stage.run_stage(conn, { reconcile: "off", locked: true, steps });
    assert.deepStrictEqual(calls.splice(0), ["extract", "derive"]);
    assert.ok(!r.steps.findings);
    process.env.INSIGHT_PHILIPS_CV_FINDINGS_ENABLED = "TRUE";
    await stage.run_stage(conn, { reconcile: "off", locked: true, steps });
    assert.deepStrictEqual(calls.splice(0), ["extract", "derive"], "exactly 'true'");
    process.env.INSIGHT_PHILIPS_CV_FINDINGS_ENABLED = "true";
    r = await stage.run_stage(conn, { reconcile: "off", locked: true, steps });
    assert.deepStrictEqual(calls.splice(0), ["extract", "derive", "findings"]);
    assert.ok(r.ok && r.watermarks_equal);
    assert.deepStrictEqual(stage.summarize("findings", r.steps.findings), { ms: r.steps.findings.ms, to: 5, systems: 1, findings: 2, open: 1, inserted: 0, updated: 0, deleted: 0 });
    // derive not caught up: skipped, not a failure
    const behind = { ...conn, any: async (q) => (/job_name = ANY/.test(q) ? [{ job_name: "philips_cv_extract", w: "6" }, { job_name: "philips_cv_derive", w: "5" }] : []) };
    r = await stage.run_stage(behind, { reconcile: "off", locked: true, steps });
    assert.strictEqual(r.steps.findings.skipped, "derive not caught up");
    assert.ok(r.ok);
    calls.splice(0);
    // a failed derive: no findings step
    r = await stage.run_stage(conn, { reconcile: "off", locked: true, steps: { ...steps, derive: async () => { throw new Error("x"); } } });
    assert.strictEqual(r.failed, "derive");
    assert.ok(!calls.includes("findings"));
    // a failed findings step: failed = findings, extract / derive results kept
    r = await stage.run_stage(conn, { reconcile: "off", locked: true, steps: { ...steps, findings: async () => { throw new Error("host 10.1.2.3 down"); } } });
    assert.strictEqual(r.failed, "findings");
    assert.ok(!/10\.1\.2\.3/.test(r.steps.findings.error), "masked");
    // the rehearsal forces it whatever the switch
    delete process.env.INSIGHT_PHILIPS_CV_FINDINGS_ENABLED;
    calls.splice(0);
    await stage.run_stage(conn, { reconcile: "off", locked: true, findings: true, steps });
    assert.ok(calls.includes("findings"));
  } finally {
    if (env === undefined) delete process.env.INSIGHT_PHILIPS_CV_FINDINGS_ENABLED; else process.env.INSIGHT_PHILIPS_CV_FINDINGS_ENABLED = env;
  }
});

test("stage OTHERS_SQL leaves out only the philips_cv findings; the catalogs stay whole", () => {
  assert.ok(/insight\.findings WHERE source <> 'philips_cv'/.test(stage.OTHERS_SQL));
  assert.ok(/FROM insight\.finding_catalog\) x/.test(stage.OTHERS_SQL));
});

// ---------------------------------------------------------------- masked prod fixture
function fixture() {
  const lines = zlib.gunzipSync(fs.readFileSync(path.join(__dirname, "../__fixtures__/cv4_masked_20261222.tsv.gz"))).toString().split("\n").filter(Boolean);
  lines.shift();
  const sys = new Map();
  for (const l of lines) {
    const [t, sid, d, m, dim, n] = l.split("\t");
    if (!sys.has(sid)) sys.set(sid, { system_id: sid, days: [], daily: [] });
    if (t === "d") sys.get(sid).days.push({ day: d, last_at: dim });
    else sys.get(sid).daily.push({ day: d, m, dim: dim === "" ? null : dim, n: Number(n) });
  }
  return sys;
}

test("masked prod fixture: the replay as of 2026-12-11 equals the design's list (§12.2, cv4/out/30)", () => {
  const sys = fixture();
  assert.strictEqual(sys.size, 38);
  const got = [];
  for (const inputs of sys.values()) {
    const last = inputs.days.filter((d) => d.day <= "2026-12-11").map((d) => d.day).sort().pop();
    if (!last) continue;
    for (const r of replay_system(build_context(inputs, last), pcv_finding_rules)) {
      got.push([r.system_id, r.finding_key, r.evidence.opened_day, r.status === "open" ? "open" : r.evidence.resolved_day, r.severity].join("\t"));
    }
  }
  const want = fs.readFileSync(path.join(__dirname, "../__fixtures__/cv4_design_replay_20261211.tsv"), "utf8").split("\n").filter(Boolean);
  assert.deepStrictEqual(got.sort(), want.sort());
});

test("masked prod fixture: the full replay (data through 2026-12-22): 99 findings, 28 open, evidence clean", () => {
  const rows = [];
  for (const inputs of fixture().values()) rows.push(...replay_system(build_context(inputs), pcv_finding_rules));
  assert.strictEqual(rows.length, 99);
  assert.strictEqual(rows.filter((r) => r.status === "open").length, 28);
  assert.deepStrictEqual(rows.flatMap((r) => unsafe_strings(r.evidence)), []);
  assert.strictEqual(rows.filter((r) => r.finding_key === "pcv_tube_changed").length, 0, "no serial change in the history (§12.1)");
});

// ---------------------------------------------------------------- the CV-4 migration (hhm_rpp_ge 012, Q82)
test("hhm_rpp_ge migration 012 holds exactly the registry's catalog rows (tools/build_findings_catalog_sql.js)", (t) => {
  const m = path.join(os.homedir(), "hep3/hhm_rpp_ge/migrations/012_philips_cv_findings.sql");
  if (!fs.existsSync(m)) return t.skip("hhm_rpp_ge checkout not found");
  const { catalog_insert } = require("../tools/build_findings_catalog_sql");
  assert.ok(fs.readFileSync(m, "utf8").includes(`\n${catalog_insert()}\n`), "re-run the tool and update the migration (a rule change needs a new migration once 012 is applied)");
  assert.strictEqual(require("../findings/run").MIN_SCHEMA_VERSION, 12);
});
