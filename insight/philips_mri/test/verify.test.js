"use strict";
const test = require("node:test");
const assert = require("node:assert");
const path = require("path");
const V = require("../verify");
const R = require("../rules");
const { args } = require("../cli");

const cell = (n, max = null) => ({ n, max });
const { cell_key } = require("../vocab");
// 'system|day|metric|dim' (dim may hold '|') -> the tuple key the checks use (Codex MRI round 4 P2-2)
const K = (s) => { const p = s.split("|"); return cell_key(p[0], p[1], p[2], p.slice(3).join("|")); };
const copy = (m) => new Map([...m].map(([k, v]) => [k, { ...v }]));

test("compare: every key of both sides; a changed count or maximum, a missing or extra cell, an unknown metric are each reported", () => {
  const want = new Map([[K("S|2026-12-28|pmr.scan|"), cell(5)], [K("S|2026-12-28|pmr.gradient_temp|hotspot"), cell(10, 41.5)],
    [K("S|2026-12-28|pmr.trace|I|recon"), cell(1000)]]);
  const same = copy(want);
  same.set(K("S|2026-12-28|pmr.error|scu|other"), cell(7)); // severity: checked by V.severity; its family split is unverified
  const r = V.compare(same, want);
  assert.deepStrictEqual([r.diffs, r.unverified], [[], { severity_family_facts: 7 }]);
  const probes = [
    (m) => m.set(K("S|2026-12-28|pmr.scan|"), cell(4)),
    (m) => m.set(K("S|2026-12-28|pmr.gradient_temp|hotspot"), cell(10, 41.4)),
    (m) => m.delete(K("S|2026-12-28|pmr.trace|I|recon")),
    (m) => m.set(K("S|2026-12-28|pmr.image|"), cell(1)),
    (m) => m.set(K("S|2026-12-29|pmr.trace|S|other"), cell(3)),
    (m) => m.set(K("S|2026-12-28|pmr.connectivity|worklist"), cell(1)),
    (m) => m.set(K("S|2026-12-28|pmr.prep_ms|x"), cell(1)), // a metric verify does not know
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
  const want = new Map(V.NAMED.map((r) => [cell_key("S", "2026-12-28", r.metric, r.dim), cell(3, r.shape ? 40 : null)]));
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

const fact = (src, metric, dim, g = "g1", sys = "S", day = "2026-12-28") => ({ system_id: sys, source_capture_datetime: g, source_id: String(src), metric_key: metric, dim, host_local: `${day}T10:00:00.00` });
const member = (src, metric, sub, g = "g1", sys = "S", day = "2026-12-28") => ({ system_id: sys, g, source_id: String(src), metric, sub, day });

// Codex MRI round 2 P2-6: per source row, not counts plus the extract's own skip counts
test("severity per source row: exactly the rows the SQL names, one fact each, the right type, subsystem and day", () => {
  const facts = [fact(1, "pmr.error", "scu|Worklist:"), fact(1, "pmr.connectivity", "worklist"), fact(2, "pmr.warning", "scanner|other"),
    fact(3, "pmr.fatal", "scanner|SUSPEND_MONITOR(DUMP)")];
  const want = [member(1, "pmr.error", "scu"), member(2, "pmr.warning", "scanner"), member(3, "pmr.fatal", "scanner")];
  assert.deepStrictEqual(V.severity_members(facts, want), { compared: 3, n_diffs: 0, diffs: [] });
  const bad = [
    // a fact removed (its skip count raised would not matter: skips are no longer read)
    [facts.filter((f) => f.source_id !== "2"), "missing"],
    // the fact moved to an unrelated source row
    [facts.map((f) => (f.source_id === "2" ? { ...f, source_id: "9" } : f)), "missing"],
    // a second severity fact on the same source row, another family
    [[...facts, fact(1, "pmr.error", "scu|other")], "two or more"],
    // the type swapped
    [facts.map((f) => (f.source_id === "3" ? { ...f, metric_key: "pmr.error" } : f)), "differs"],
    // the subsystem swapped
    [facts.map((f) => (f.source_id === "2" ? { ...f, dim: "other|other" } : f)), "differs"],
    // the device day moved
    [facts.map((f) => (f.source_id === "2" ? { ...f, host_local: "2026-12-29T00:00:01.00" } : f)), "differs"],
    // a fatal from a row the SQL gives none (an I row, or a skipped rule)
    [[...facts, fact(7, "pmr.fatal", "scanner|other")], "unexpected"],
  ];
  for (const [f, why] of bad) {
    const r = V.severity_members(f, want);
    assert.ok(r.n_diffs > 0 && r.diffs.some((d) => d.why === why), `${why}: ${JSON.stringify(r.diffs)}`);
  }
});

test("severity: the SQL gives a severity fact to every rule but the five that take an E / W / F row without one", () => {
  const sev = V.RULES_SQL.filter(([id], k) => V.SEV_KS.includes(k)).map(([id]) => id);
  assert.deepStrictEqual(sev, ["mpex_suspended", "vx_exception", "das_hw_error", "fek_powered_down", "receivers_not_warm", "physio_battery",
    "dicom_worklist", "dicom_export", "dicom_other", "ewf"]);
  // the same split in rules.js: an E row under each rule keeps a severity fact exactly when the SQL says so
  const cats = { continuation: "continuation", dicom_dump: "dump", ignore: "ignore", vx_console: "console", mpex_dump: "trace" };
  for (const id of V.NO_SEVERITY) assert.ok(cats[id], id);
  const ids = R.RULES.slice(0, R.RULES.findIndex(([id]) => id === "ewf") + 1);
  for (const [id, , cat, f] of ids) {
    const keeps = f({ et: "E", sub: "scu", fam: "x", t: "", g: "" }).some((x) => R.SEVERITY.has(x.metric));
    assert.strictEqual(keeps, !Object.values(cats).includes(cat), id);
  }
});

test("severity report rows carry ids, capture times and fixed words only; an unreviewed system id is redacted", () => {
  const MARK = "SYNTHETIC_MARKER";
  const G1 = "2026-12-28T10:00:00.000000Z";
  const r = V.severity_members([fact(1, "pmr.error", `scu|${MARK}`, G1, `S ${MARK}`)], []);
  assert.ok(!JSON.stringify(r).includes(MARK));
  assert.deepStrictEqual(r.diffs[0], { system_id: "<unreviewed>", g: G1, source_id: "1", why: "unexpected" });
  // Codex MRI round 3 P2-1: 'S|probeword' used to shift its tail into the printed capture time
  const p = V.severity_members([fact(2, "pmr.error", "scu|other", G1, "S|probeword")], []);
  assert.ok(!JSON.stringify(p).includes("probeword"));
  assert.deepStrictEqual(p.diffs[0], { system_id: "<unreviewed>", g: G1, source_id: "2", why: "unexpected" });
  const q = V.severity_members([fact(3, "pmr.error", "scu|other", "not a time", "SME00001")], []);
  assert.deepStrictEqual(q.diffs[0], { system_id: "SME00001", g: "<unreviewed>", source_id: "3", why: "unexpected" });
  // PROBEWORD in an extra scan cell, and the dry run's per-metric summary of a shifted key
  const sc = V.compare(new Map([[K("PROBEWORD|2026-12-28|pmr.scan|started"), cell(1)]]), new Map());
  assert.ok(!JSON.stringify(sc).includes("PROBEWORD"));
  const by = require("../cli").by_metric(new Map([[cell_key("S|probeword", "2026-12-28", "pmr.scan", "started"), cell(2)],
    [cell_key("SME00001", "2026-12-28", "pmr.scan", "started"), cell(1)], [cell_key("SME00001", "2026-12-28", "pmr.PROBEWORD", ""), cell(4)]]));
  assert.ok(!JSON.stringify(by).includes("probeword") && !JSON.stringify(by).includes("PROBEWORD"));
  assert.deepStrictEqual(by, { "pmr.scan": 3, "<unreviewed>": 4 }, "the metric is the tuple's own, whatever the system id holds");
  const c = V.compare(new Map([[cell_key("S", "2026-12-28", "pmr.hw", MARK), cell(1)], [cell_key("S", "2026-12-28", `pmr.${MARK}`, "x"), cell(1)]]), new Map());
  assert.ok(c.diffs.length === 2 && !JSON.stringify(c).includes(MARK));
});

test("the independent SQL requires no rules / mask / extract code; its facts range is pinned and equals 013's", () => {
  const src = require("fs").readFileSync(require.resolve("../verify"), "utf8");
  assert.doesNotMatch(src, /require\("\.\/(rules|mask|extract|load)"\)/);
  const E = require("../extract");
  assert.deepStrictEqual([V.HISTORY_START, V.PART_END], ["2026-07-01", "2029-01-01"]);
  assert.deepStrictEqual([E.HISTORY_START, E.PART_END], [V.HISTORY_START, V.PART_END]);
  for (const q of [V.NAMED_SQL, V.TRACE_SQL, V.SEV_MEMBERS_SQL]) assert.match(q, /btrim\(event_type, E' \\t\\r\\n'\)|ELSE -1 END/);
});

test("Codex MRI round 2 P3-3: impossible calendar dates and times are refused, not rolled over", () => {
  const { args } = require("../cli");
  const now = new Date("2026-12-28T12:00:00Z");
  assert.throws(() => args(["backfill", "--from", "2026-02-30", "--to", "2026-03-05"], now), /2026-02-30 is not a calendar date/);
  assert.throws(() => args(["verify", "--from", "2026-13-01", "--to", "2026-12-02"], now), /not a calendar date/);
  assert.throws(() => args(["verify", "--from", "2026-12-01T24:00Z", "--to", "2026-12-02"], now), /not a valid time/);
  assert.throws(() => args(["verify", "--from", "2026-12-01T10:60Z", "--to", "2026-12-02"], now), /not a valid time/);
  assert.strictEqual(args(["backfill", "--from", "2028-02-29", "--to", "2028-03-01"], new Date("2028-03-02T00:00:00Z")).from, "2028-02-29");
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
  const want = () => ({ cells: new Map([[K("S|2026-12-28|pmr.scan|"), cell(2)]]), members: [member(1, "pmr.error", "scu")] });
  const got_cells = () => new Map([[K("S|2026-12-28|pmr.scan|"), cell(mode === "cells" ? 1 : 2)]]);
  const got_groups = () => [{ capture: {}, facts: mode === "severity" ? [] : [fact(1, "pmr.error", "scu|other")] }];
  L.run_dry = async () => ({ plan: { groups: 1, batches: 1 }, stats: {}, cells: got_cells(), groups: got_groups(), captures: got_groups().map((b) => b.capture) });
  V.expected = async () => want();
  V.stored = async () => ({ cells: got_cells(), groups: 1, severity: V.severity_members(got_groups()[0].facts, want().members) });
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

// Codex MRI round 4 P2-2: a '|' in a stored system id no longer moves a field
test("an extra scan fact under system 'S|X|pmr.error' is a cell difference, not an unverified severity fact", () => {
  const r = V.compare(new Map([[cell_key("S|X|pmr.error", "2026-12-01", "pmr.scan", ""), cell(1)]]), new Map());
  assert.deepStrictEqual([r.cells, r.diffs.length, r.unverified.severity_family_facts], [1, 1, 0]);
  assert.strictEqual(r.diffs[0].key, "<unreviewed>|2026-12-01|pmr.scan|");
  // a metric named after an inherited property: a difference, no TypeError
  const c = V.compare(new Map([[cell_key("S", "2026-12-01", "constructor", "x"), cell(1)], [cell_key("S|X|constructor", "2026-12-01", "pmr.scan", ""), cell(1)]]), new Map());
  assert.strictEqual(c.diffs.length, 2);
  assert.ok(c.diffs.every((d) => !d.key.includes("constructor")));
  const { dim_ok, metric_ok } = require("../vocab");
  assert.strictEqual(metric_ok("constructor"), false);
  assert.strictEqual(dim_ok("toString", "x"), false);
});

// Codex MRI round 4 P2-3: every printed system id follows the shared rule; the objects used for queries keep theirs
test("redact_out: system, system_id and systems entries redacted at any depth; the input is not changed", () => {
  const { redact_out } = require("../vocab");
  const plan = { range: { from: "a", to: "b", system: "PROBEWORD" }, differ: [{ system_id: "PROBEWORD", g: "x", min_id: "11" }, { system_id: "SME00001" }],
    stats: { daily: [{ system_id: "S|probeword", deleted: 1 }], systems: ["SME00002", "probeword"], when: new Date(0) }, none: { system: null } };
  const out = redact_out(plan);
  assert.ok(!JSON.stringify(out).toLowerCase().includes("probeword"));
  assert.deepStrictEqual([out.range.system, out.differ[0].system_id, out.differ[1].system_id, out.stats.daily[0].system_id, out.stats.systems, out.none.system],
    ["<unreviewed>", "<unreviewed>", "SME00001", "<unreviewed>", ["SME00002", "<unreviewed>"], null]);
  assert.strictEqual(plan.differ[0].system_id, "PROBEWORD", "the input is untouched");
  assert.ok(out.stats.when instanceof Date);
});

test("main: verify --system PROBEWORD and a reconcile plan print no raw id (database stubbed)", async () => {
  const dbmod = require.resolve(path.join(__dirname, "..", "..", "db"));
  const pgp = require("pg-promise")();
  const real = require.cache[dbmod];
  const L = require("../load");
  const orig = { expected: V.expected, stored: V.stored, reconcile_plan: L.reconcile_plan };
  require.cache[dbmod] = { id: dbmod, filename: dbmod, loaded: true, exports: { pgp, connect: () => ({ tx: async (m, fn) => fn({}), $pool: { end: async () => {} } }) } };
  V.expected = async () => ({ cells: new Map(), members: [] });
  V.stored = async () => ({ cells: new Map(), groups: 0, severity: { compared: 0, n_diffs: 0, diffs: [] } });
  L.reconcile_plan = async () => ({ since: "x", basis: "days", sweep: null, watermark: 500, groups: 1, differ: [{ system_id: "PROBEWORD", g: "g", min_id: "11", source_rows: 1, stored_rows: null }] });
  const out = process.stdout.write;
  let printed = "";
  process.stdout.write = (s) => { printed += s; return true; };
  try {
    const { main } = require("../cli");
    assert.strictEqual(await main(["verify", "--from", "2026-12-28", "--to", "2026-12-29", "--system", "PROBEWORD"]), 0);
    assert.strictEqual(await main(["reconcile"]), 0);
  } finally {
    process.stdout.write = out;
    Object.assign(V, { expected: orig.expected, stored: orig.stored });
    L.reconcile_plan = orig.reconcile_plan;
    if (real) require.cache[dbmod] = real; else delete require.cache[dbmod];
  }
  assert.ok(printed.includes("<unreviewed>") && !printed.includes("PROBEWORD"), printed);
});
