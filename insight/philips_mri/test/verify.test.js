"use strict";
const test = require("node:test");
const assert = require("node:assert");
const path = require("path");
const V = require("../verify");
const R = require("../rules");
const { args } = require("../cli");

const cell = (n, max = null) => ({ n, max });
const copy = (m) => new Map([...m].map(([k, v]) => [k, { ...v }]));

test("compare: every key of both sides; a changed count or maximum, a missing or extra cell, an unknown metric are each reported", () => {
  const want = new Map([["S|2026-12-28|pmr.scan|", cell(5)], ["S|2026-12-28|pmr.gradient_temp|hotspot", cell(10, 41.5)],
    ["S|2026-12-28|pmr.trace|I|recon", cell(1000)]]);
  const same = copy(want);
  same.set("S|2026-12-28|pmr.error|scu|other", cell(7)); // severity: checked by V.severity; its family split is unverified
  const r = V.compare(same, want);
  assert.deepStrictEqual([r.diffs, r.unverified], [[], { severity_family_facts: 7 }]);
  const probes = [
    (m) => m.set("S|2026-12-28|pmr.scan|", cell(4)),
    (m) => m.set("S|2026-12-28|pmr.gradient_temp|hotspot", cell(10, 41.4)),
    (m) => m.delete("S|2026-12-28|pmr.trace|I|recon"),
    (m) => m.set("S|2026-12-28|pmr.image|", cell(1)),
    (m) => m.set("S|2026-12-29|pmr.trace|S|other", cell(3)),
    (m) => m.set("S|2026-12-28|pmr.connectivity|worklist", cell(1)),
    (m) => m.set("S|2026-12-28|pmr.prep_ms|x", cell(1)), // a metric verify does not know
  ];
  for (const p of probes) {
    const got = copy(same);
    p(got);
    assert.strictEqual(V.compare(got, want).diffs.length, 1, p.toString());
  }
});

test("Codex P2-4: verify covers every non-severity fact metric and dim the rules can keep, and pmr.trace", () => {
  const covered = new Set(V.NAMED.map((r) => `${r.metric}|${r.dim}`));
  for (const [m, dims] of Object.entries(R.DIMS)) for (const d of dims) assert.ok(covered.has(`${m}|${d}`), `${m}|${d} not verified`);
  assert.deepStrictEqual([...V.KNOWN].sort(), ["pmr.trace", ...Object.keys(R.DIMS)].sort());
  // per metric x dim: losing one fact, or one too many, is a difference
  const want = new Map(V.NAMED.map((r) => [`S|2026-12-28|${r.metric}|${r.dim}`, cell(3, r.shape ? 40 : null)]));
  for (const k of want.keys()) for (const d of [-1, 1]) {
    const got = copy(want);
    got.get(k).n += d;
    assert.strictEqual(V.compare(got, want).diffs.length, 1, `${k} ${d}`);
  }
});

test("RULES_SQL keeps rules.js's order (first match wins), one entry per rule, the ignore list as one", () => {
  const SQL_ONLY_AFTER = new Set(["scanset_acq", "recon_output", "prep_dur", "shim", "magnet_meu", "trace"]);
  const order = [];
  for (const [id] of R.RULES) {
    const k = id.startsWith("ign_") ? "ignore" : id;
    if (SQL_ONLY_AFTER.has(k) || order[order.length - 1] === k) continue;
    order.push(k);
  }
  assert.deepStrictEqual(V.RULES_SQL.map(([id]) => id), order);
  // nothing after grad_load in rules.js keeps a named fact (else the SQL would need it as an exclusion)
  const tail = R.RULES.slice(R.RULES.findIndex(([id]) => id === "grad_load") + 1);
  for (const [id, , , f] of tail) assert.ok(f({ et: "I", sub: "x", fam: "y", t: "", g: "" }).every((x) => R.WATCH.has(x.metric)), id);
});

const fact = (src, metric, dim, g = "g1", sys = "S") => ({ system_id: sys, source_capture_datetime: g, source_id: String(src), metric_key: metric, dim });
const cap = (ewf, g = "g1", sys = "S") => ({ system_id: sys, capture_datetime: g, skipped: { ignore: 1, ewf } });

test("Codex P2-4: severity per group x type x subsystem, and one severity fact per source row", () => {
  const facts = [fact(1, "pmr.error", "scu|Worklist:"), fact(1, "pmr.connectivity", "worklist"), fact(2, "pmr.warning", "scanner|other"),
    fact(3, "pmr.fatal", "scanner|SUSPEND_MONITOR(DUMP)")];
  const caps = [cap({ "E|scu": 2, "F|scanner": 4 })];
  const want = new Map([["S|g1|E|scu", 3], ["S|g1|W|scanner", 1], ["S|g1|F|scanner", 5]]);
  assert.deepStrictEqual(V.severity(V.severity_side(facts, caps), want, 1).diffs, []);
  const bad = [
    // Codex: the connectivity fact gone and the error replaced by a fatal in another family
    [facts.filter((f) => f.metric_key !== "pmr.connectivity").map((f) => (f.source_id === "1" ? { ...f, metric_key: "pmr.fatal", dim: "scu|other" } : f)), caps],
    // a second severity fact on the same source, in another family (DISTINCT counting used to hide it)
    [[...facts, fact(1, "pmr.error", "scu|other")], caps],
    // a lost row
    [facts.slice(1), caps],
    // a fatal from an I row (no F row behind it)
    [[...facts, fact(7, "pmr.fatal", "scanner|other")], caps],
    // a skip counted under the wrong subsystem
    [facts, [cap({ "E|other": 2, "F|scanner": 4 })]],
  ];
  for (const [f, c] of bad) assert.ok(V.severity(V.severity_side(f, c), want, 1).diffs.length > 0, JSON.stringify(f.map((x) => x.source_id + x.metric_key)));
  const multi = V.severity_side([fact(1, "pmr.error", "scu|a"), fact(1, "pmr.error", "scu|b")], []);
  assert.deepStrictEqual(multi.multi, ["S|g1|1"]);
  assert.ok(V.severity(multi, new Map([["S|g1|E|scu", 2]]), 1).diffs.some((d) => d.why), "two severity facts on one row");
});

test("the independent SQL requires no rules / mask / extract code; its facts range is pinned and equals 013's", () => {
  const src = require("fs").readFileSync(require.resolve("../verify"), "utf8");
  assert.doesNotMatch(src, /require\("\.\/(rules|mask|extract|load)"\)/);
  const E = require("../extract");
  assert.deepStrictEqual([V.HISTORY_START, V.PART_END], ["2026-07-01", "2029-01-01"]);
  assert.deepStrictEqual([E.HISTORY_START, E.PART_END], [V.HISTORY_START, V.PART_END]);
  for (const q of [V.NAMED_SQL, V.TRACE_SQL, V.EWF_SQL]) assert.match(q, /btrim\(event_type, E' \\t\\r\\n'\)|ELSE -1 END/);
});

test("Codex P3-4: CLI times need a zone and go to SQL as UTC; a date alone is UTC midnight", () => {
  const now = new Date("2026-12-28T15:00:00Z");
  assert.deepStrictEqual(args([], now), { cmd: "dry-run", apply: false, system: null, batches: null, from: "2026-12-28T13:00:00.000Z", to: "2026-12-28T15:00:00.000Z" });
  assert.throws(() => args(["--to", "2026-12-28T12:00"], now), /zone/);
  assert.strictEqual(args(["--to", "2026-12-28T07:00-05:00"], now).to, "2026-12-28T12:00:00.000Z");
  assert.deepStrictEqual([args(["--from", "2026-12-27", "--to", "2026-12-28"], now).from, args(["--from", "2026-12-27", "--to", "2026-12-28"], now).to],
    ["2026-12-27T00:00:00.000Z", "2026-12-28T00:00:00.000Z"]);
  assert.strictEqual(args(["--apply"], now).cmd, "apply");
  assert.throws(() => args(["--apply", "--from", "2026-12-01"], now), /watermark/);
  assert.throws(() => args(["verify"], now), /--from, --to/);
  assert.throws(() => args(["--dry-run", "--apply"], now), /exclude/);
  assert.throws(() => args(["--system", "sme1; drop"], now), /system id/);
  assert.throws(() => args(["--from", "2026-12-02", "--to", "2026-12-01"], now), /before/);
  assert.throws(() => args(["reconcile", "--system", "SME1"], now), /--from and --apply/);
  assert.strictEqual(args(["reconcile", "--from", "2026-12-01"], now).from, "2026-12-01T00:00:00.000Z");
});

test("backfill / start-watermark arguments: whole UTC days, --to not in the future, --days and --pause-ms only with backfill --apply", () => {
  const now = new Date("2026-12-28T15:00:00Z");
  const b = args(["backfill", "--from", "2026-07-01", "--to", "2026-12-28", "--apply", "--days", "3", "--pause-ms", "0"], now);
  assert.deepStrictEqual([b.cmd, b.from, b.to, b.apply, b.days, b.pause_ms], ["backfill", "2026-07-01", "2026-12-28", true, 3, 0]);
  assert.deepStrictEqual([args(["backfill", "--from", "2026-07-01", "--to", "2026-12-28"], now).apply], [false]);
  assert.throws(() => args(["backfill", "--from", "2026-07-01T05:00Z", "--to", "2026-12-28"], now), /needs a date/);
  assert.throws(() => args(["backfill", "--from", "2026-07-01", "--to", "2026-12-29"], now), /future/);
  assert.throws(() => args(["backfill", "--to", "2026-12-28"], now), /--from and --to/);
  assert.throws(() => args(["backfill", "--from", "2026-07-01", "--to", "2026-12-28", "--days", "3"], now), /backfill --apply/);
  assert.throws(() => args(["backfill", "--from", "2026-07-01", "--to", "2026-12-28", "--system", "SME1"], now), /no --batches or --system/);
  assert.throws(() => args(["--apply", "--days", "2"], now), /backfill --apply/);
  assert.deepStrictEqual([args(["start-watermark", "--to", "2026-12-28"], now).to], ["2026-12-28"]);
  assert.throws(() => args(["start-watermark", "--from", "2026-07-01", "--to", "2026-12-28"], now), /takes --to/);
});

test("Codex P2-5: dry run and verify exit 2 on a cell or a severity difference, 0 when clean (database stubbed)", async () => {
  const dbmod = require.resolve(path.join(__dirname, "..", "..", "db"));
  const pgp = require("pg-promise")();
  const real = require.cache[dbmod];
  const L = require("../load");
  const orig = { run_dry: L.run_dry, expected: V.expected, stored: V.stored };
  let mode = "clean";
  require.cache[dbmod] = { id: dbmod, filename: dbmod, loaded: true, exports: { pgp, connect: () => ({ tx: async (m, fn) => fn({}), $pool: { end: async () => {} } }) } };
  const want = () => ({ cells: new Map([["S|2026-12-28|pmr.scan|", cell(2)]]), ewf: new Map([["S|g1|E|scu", 1]]) });
  const got_cells = () => new Map([["S|2026-12-28|pmr.scan|", cell(mode === "cells" ? 1 : 2)]]);
  const got_groups = () => [{ capture: cap({ "E|scu": mode === "severity" ? 2 : 1 }), facts: [] }];
  L.run_dry = async () => ({ plan: { groups: 1, batches: 1 }, stats: {}, cells: got_cells(), groups: got_groups(), captures: got_groups().map((b) => b.capture) });
  V.expected = async () => want();
  V.stored = async () => ({ cells: got_cells(), groups: 1, severity: V.severity_side([], got_groups().map((b) => b.capture)) });
  const out = process.stdout.write;
  process.stdout.write = () => true;
  try {
    const { main } = require("../cli");
    const codes = [];
    for (const m of ["clean", "cells", "severity"]) {
      mode = m;
      codes.push(await main(["--from", "2026-12-28", "--to", "2026-12-29"]), await main(["verify", "--from", "2026-12-28", "--to", "2026-12-29"]));
    }
    assert.deepStrictEqual(codes, [0, 0, 2, 2, 2, 2]);
  } finally {
    process.stdout.write = out;
    Object.assign(L, { run_dry: orig.run_dry });
    Object.assign(V, { expected: orig.expected, stored: orig.stored });
    if (real) require.cache[dbmod] = real; else delete require.cache[dbmod];
  }
});
