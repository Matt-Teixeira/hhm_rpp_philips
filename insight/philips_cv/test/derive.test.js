"use strict";
// CV-3 derive (PLAN-PHILIPS-CV-INSIGHTS.md §9): the pending protocol (Q40) and the extract recording it,
// codes (Q43, labels Q35), the JS references of the derived queries (coverage Q41, capabilities,
// inventory), the leak check, the generated category map, the CLI. Synthetic inputs only; the SQL is
// checked against these JS references in the rehearsal (verify_derive.js D).
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const { merge_pending, scope_from_pending, PENDING_FULL_DAYS } = require("../pending");
const { build_codes, category_of } = require("../derive");
const { coverage_js, capabilities_js, inventory_js, same_rows, label_problem, dim_problem } = require("../verify_derive");
const { CODE_CATEGORY } = require("../code_categories");
const { GROUP } = require("../rules");
const { LABELS } = require("../labels_reviewed");
const { build, render, DEFAULT_TSV } = require("../tools/build_code_categories");
const { args } = require("../cli");
const { row, group, fake_store, batch, run } = require("./helpers");
const { TUBE_COUNTERS } = require("../rules");
const { diff } = require("../extract");

const G1 = "2026-11-03T12:00:00.000000Z";
const G2 = "2026-11-04T12:00:00.000000Z";

test("Q40 merge_pending: days added, sorted, deduped; full stays full; too many days or a bad day -> full", () => {
  let p = merge_pending({}, "S1", ["2026-11-03", "2026-11-01"]);
  p = merge_pending(p, "S1", ["2026-11-01", "2026-11-02"]);
  assert.deepStrictEqual(p, { S1: ["2026-11-01", "2026-11-02", "2026-11-03"] });
  const before = JSON.stringify(p);
  merge_pending(p, "S2", ["2026-11-05"]);
  assert.strictEqual(JSON.stringify(p), before, "input not modified");
  assert.deepStrictEqual(merge_pending({ S1: "full" }, "S1", ["2026-11-09"]), { S1: "full" });
  const many = Array.from({ length: PENDING_FULL_DAYS + 1 }, (_, i) => `2026-10-${String(i + 1).padStart(2, "0")}`.replace("2026-10-32", "2026-11-01"));
  assert.strictEqual(merge_pending({}, "S1", many).S1, "full");
  assert.strictEqual(merge_pending({}, "S1", ["2026-11-3"]).S1, "full");
  assert.deepStrictEqual(merge_pending({ S1: ["2026-11-01"] }, "S1", []), { S1: ["2026-11-01"] });
  assert.deepStrictEqual(scope_from_pending({ S2: "full", S1: ["2026-11-02", "2026-11-01"], S3: [], S4: ["x"] }),
    [{ system_id: "S1", scope: ["2026-11-01", "2026-11-02"] }, { system_id: "S2", scope: "full" }, { system_id: "S3", scope: "full" }, { system_id: "S4", scope: "full" }]);
});

test("Q40 the extract records the days whose facts changed, in the batch; an unchanged re-read records none", async () => {
  const v1 = group("S", G1, [row("2026-11-03T10:00:05", "A"), row("2026-11-03T10:00:03", "X"), row("2026-11-04T10:00:01", "B")]);
  const store = fake_store();
  const s1 = await batch(store, [v1], [v1]);
  assert.deepStrictEqual(store.st.pending, { S: ["2026-11-03", "2026-11-04"] });
  assert.strictEqual(s1.days_pending, 2);
  store.st.pending = {}; // derive cleared it
  const s2 = await batch(store, [v1], [v1]);
  assert.strictEqual(s2.days_rebuilt, 2);
  assert.strictEqual(s2.days_pending, 0);
  assert.deepStrictEqual(store.st.pending, {});
  // a later export holds 10:00:03 whole with a second X: only that day changes
  const v2 = group("S", G2, [row("2026-11-03T10:00:04", "C"), row("2026-11-03T10:00:03", "X"), row("2026-11-03T10:00:03", "X"), row("2026-11-03T10:00:02", "D")]);
  await batch(store, [v1, v2], [v2]);
  assert.deepStrictEqual(store.st.pending, { S: ["2026-11-03"] });
});

test("Q43 category_of: the map, os:<source>, a code not in the map", () => {
  const code = [...CODE_CATEGORY.keys()].find((k) => CODE_CATEGORY.get(k) === "Archiving and Networking");
  assert.deepStrictEqual(category_of(code), { category: "Archiving and Networking", viewer_group: "connectivity" });
  assert.deepStrictEqual(category_of("os:sshd"), { category: "sshd", viewer_group: "os" });
  assert.deepStrictEqual(category_of("os:other"), { category: "other", viewer_group: "os" });
  assert.deepStrictEqual(category_of("999999999"), { category: "other", viewer_group: "other" });
});

test("codes: n and systems summed, first / last, error_type mode (ties: the smaller), labels reviewed or generic", () => {
  const reviewed = [...LABELS.keys()].find((k) => CODE_CATEGORY.has(k));
  const rows = [
    { code_key: reviewed, system_id: "S1", error_type: "Warning", n: 2, first_seen: "2026-11-02T10:00:00", last_seen: "2026-11-05T10:00:00" },
    { code_key: reviewed, system_id: "S2", error_type: "Error", n: 2, first_seen: "2026-11-01T09:00:00", last_seen: "2026-11-03T10:00:00" },
    { code_key: reviewed, system_id: "S2", error_type: "", n: 5, first_seen: "2026-11-04T09:00:00", last_seen: "2026-11-04T10:00:00" },
    { code_key: "999999999", system_id: "S1", error_type: "Information", n: 1, first_seen: "2026-11-06T00:00:01", last_seen: "2026-11-06T00:00:01" },
    { code_key: "os:sshd", system_id: "S1", error_type: "", n: 3, first_seen: "2026-11-07T00:00:00", last_seen: "2026-11-07T00:00:02" },
  ];
  const c = build_codes(rows);
  assert.deepStrictEqual(c.map((x) => x.code_key), [reviewed, "999999999", "os:sshd"].sort());
  const r = c.find((x) => x.code_key === reviewed);
  assert.deepStrictEqual([r.n, r.systems, r.first_seen, r.last_seen, r.error_type], [9, 2, "2026-11-01T09:00:00", "2026-11-05T10:00:00", "Error"]);
  assert.deepStrictEqual([r.label, r.label_reviewed], [LABELS.get(reviewed), true]);
  const u = c.find((x) => x.code_key === "999999999");
  assert.deepStrictEqual([u.category, u.viewer_group, u.label, u.label_reviewed], ["other", "other", "other code 999999999", false]);
  const o = c.find((x) => x.code_key === "os:sshd");
  assert.deepStrictEqual([o.category, o.viewer_group, o.label, o.error_type], ["sshd", "os", "os code os:sshd", null]);
  for (const x of c) assert.strictEqual(label_problem(x), null);
});

test("leak check: a label not in the two forms or a dim outside its vocabulary is reported", () => {
  assert.ok(label_problem({ code_key: "999999999", viewer_group: "other", label: "Operator typed text", label_reviewed: false }));
  const k = [...LABELS.keys()][0];
  assert.ok(label_problem({ code_key: k, viewer_group: "other", label: "something else", label_reviewed: true }));
  assert.strictEqual(dim_problem("pcv.inventory", "sw_version=5.1.2"), null);
  assert.ok(dim_problem("pcv.inventory", "sw_version=R5 build x"));
  assert.ok(dim_problem("pcv.inventory", "tube_serial=ABC123"), "a serial must be a 10-hex hash");
  assert.strictEqual(dim_problem("pcv.temperature", "detector"), null);
  assert.ok(dim_problem("pcv.temperature", "Room 12"));
  assert.ok(dim_problem("pcv.unknown", "x"));
});

test("Q41 coverage: union of spans per day, across midnight, adjacent seconds joined, gaps as no_data, accuracy joined", () => {
  const spans = [
    { system_id: "S1", lo: "2026-11-01T22:00:00", hi: "2026-11-02T01:00:00" },      // across midnight
    { system_id: "S1", lo: "2026-11-02T01:00:01", hi: "2026-11-02T02:00:00" },      // one second later: joins
    { system_id: "S1", lo: "2026-11-02T00:30:00", hi: "2026-11-02T00:40:00" },      // inside: nothing added
    { system_id: "S1", lo: "2026-11-04T00:00:00", hi: "2026-11-04T23:59:59" },      // a full day after a gap day
    { system_id: "S1", lo: "2026-11-05T08:00:00", hi: "2026-11-05T08:00:00" },      // ... ended: the device logged past it
    { system_id: "S2", lo: "2026-11-02T10:00:00", hi: "2026-11-02T10:00:00" },      // one second
  ];
  const days = [{ system_id: "S1", local_day: "2026-11-02", n_exact: 7, n_resolved: 0, n_added: 0, n_split: 1, n_edge: 2, frozen: false }];
  const r = coverage_js(spans, days);
  const at = (s, d) => r.find((x) => x.system_id === s && x.local_day === d);
  assert.deepStrictEqual(r.map((x) => `${x.system_id} ${x.local_day} ${x.state}`),
    ["S1 2026-11-01 partial", "S1 2026-11-02 partial", "S1 2026-11-03 no_data", "S1 2026-11-04 full", "S1 2026-11-05 partial", "S2 2026-11-02 partial"]);
  assert.deepStrictEqual([at("S1", "2026-11-01").covered_seconds, at("S1", "2026-11-01").intervals], [7200, 1]);
  assert.deepStrictEqual([at("S1", "2026-11-02").covered_seconds, at("S1", "2026-11-02").intervals], [7201, 1]);
  assert.strictEqual(at("S1", "2026-11-04").covered_seconds, 86400);
  assert.strictEqual(at("S2", "2026-11-02").covered_seconds, 1);
  assert.deepStrictEqual([at("S1", "2026-11-02").n_exact, at("S1", "2026-11-02").n_edge], [7, 2]);
  assert.deepStrictEqual([at("S1", "2026-11-03").n_exact, at("S1", "2026-11-03").frozen], [null, false]);
});

test("capabilities and inventory: first / last, days, n; biplane serials both current, a replaced one not", () => {
  const daily = [
    { system_id: "S1", local_day: "2026-11-01", metric_key: "pcv.error", dim: "1", n: "3", first_at: "2026-11-01T01:00:00", last_at: "2026-11-01T02:00:00" },
    { system_id: "S1", local_day: "2026-11-03", metric_key: "pcv.error", dim: "2", n: "1", first_at: "2026-11-03T01:00:00", last_at: "2026-11-03T01:00:00" },
    { system_id: "S1", local_day: "2026-11-03", metric_key: "pcv.error", dim: "1", n: "2", first_at: "2026-11-03T05:00:00", last_at: "2026-11-03T06:00:00" },
  ];
  assert.deepStrictEqual(capabilities_js(daily), [{ system_id: "S1", metric_key: "pcv.error", first_day: "2026-11-01", last_day: "2026-11-03", days: 2, n: "6" }]);
  const inv = [
    { system_id: "S1", dim: "tube_serial=aaaaaaaaaa", n: "1", first_at: "2026-11-01T08:00:00", last_at: "2026-11-01T08:00:00" },
    { system_id: "S1", dim: "tube_serial=bbbbbbbbbb", n: "1", first_at: "2026-11-05T08:00:00", last_at: "2026-11-05T08:00:00" },
    { system_id: "S1", dim: "tube_serial=cccccccccc", n: "2", first_at: "2026-11-01T08:00:00", last_at: "2026-11-05T09:00:00" },
    { system_id: "S1", dim: "sw_version=5.1.2", n: "1", first_at: "2026-11-02T00:00:00", last_at: "2026-11-02T00:00:00" },
  ];
  const r = inventory_js(inv);
  const cur = (v) => r.find((x) => x.value === v).current;
  assert.deepStrictEqual([cur("aaaaaaaaaa"), cur("bbbbbbbbbb"), cur("cccccccccc"), cur("5.1.2")], [false, true, true, true]);
  assert.deepStrictEqual(r.find((x) => x.value === "cccccccccc"), { system_id: "S1", field: "tube_serial", value: "cccccccccc",
    first_seen: "2026-11-01T08:00:00", last_seen: "2026-11-05T09:00:00", n: "2", current: true });
});

test("same_rows compares multisets (a duplicated row is a difference)", () => {
  assert.strictEqual(same_rows([{ a: 1 }, { a: 1 }], [{ a: 1 }]).diffs, 1);
  assert.strictEqual(same_rows([{ a: 1, b: 2 }], [{ b: 2, a: 1 }]).diffs, 0);
});

test("Q43 code_categories.js: every category in rules.js GROUP or 'other'; regenerating from CV-2a gives the same file", () => {
  assert.ok(CODE_CATEGORY.size >= 800);
  for (const [k, v] of CODE_CATEGORY) {
    assert.match(k, /^[0-9]+$/);
    assert.ok(v === "other" || Object.prototype.hasOwnProperty.call(GROUP, v), `category of ${k}`);
  }
  if (!fs.existsSync(DEFAULT_TSV)) return; // the CV-2a output lives outside the repo
  const file = fs.readFileSync(require.resolve("../code_categories"), "utf8");
  assert.strictEqual(render(build(fs.readFileSync(DEFAULT_TSV, "utf8"))), file);
});

test("cli: derive / derive --apply [--full] / verify-derive", () => {
  assert.deepStrictEqual([args(["derive"]).cmd, args(["derive"]).apply], ["derive", false]);
  assert.deepStrictEqual([args(["derive", "--apply", "--full"]).apply, args(["derive", "--apply", "--full"]).full], [true, true]);
  assert.throws(() => args(["derive", "--full"]), /--full needs --apply/);
  assert.throws(() => args(["derive", "--system", "S1"]), /derive takes only/);
  assert.throws(() => args(["--apply", "--full"]), /--full is only for derive/);
  assert.throws(() => args(["verify-derive", "--apply"]), /takes no options/);
  assert.strictEqual(args(["verify-derive"]).cmd, "verify-derive");
});


test("CV-3 review P2-3: a fully covered day is full only once the device has logged past it", () => {
  const day = { system_id: "S", lo: "2026-12-01T00:00:00", hi: "2026-12-01T23:59:59" };
  const before = coverage_js([day], []);
  assert.deepStrictEqual(before.map((x) => [x.local_day, x.covered_seconds, x.state]), [["2026-12-01", 86400, "partial"]]);
  const after = coverage_js([day, { system_id: "S", lo: "2026-12-02T00:00:00", hi: "2026-12-02T00:00:00" }], []);
  assert.deepStrictEqual(after.map((x) => [x.local_day, x.state]), [["2026-12-01", "full"], ["2026-12-02", "partial"]]);
  // one span running past midnight also ends the day
  const across = coverage_js([{ system_id: "S", lo: "2026-12-01T00:00:00", hi: "2026-12-02T00:10:00" }], []);
  assert.deepStrictEqual(across.map((x) => [x.local_day, x.state]), [["2026-12-01", "full"], ["2026-12-02", "partial"]]);
});

test("CV-3 review P2-2: a same-day software upgrade leaves only the new version current; hardware keeps the day rule", () => {
  const r = inventory_js([
    { system_id: "S", dim: "sw_version=1.0", n: "1", first_at: "2026-12-01T09:00:00", last_at: "2026-12-01T09:00:00" },
    { system_id: "S", dim: "sw_version=2.0", n: "1", first_at: "2026-12-01T15:00:00", last_at: "2026-12-01T15:00:00" },
    { system_id: "S", dim: "tube_serial=aaaaaaaaaa", n: "1", first_at: "2026-12-01T09:00:00", last_at: "2026-12-01T09:00:00" },
    { system_id: "S", dim: "tube_serial=bbbbbbbbbb", n: "1", first_at: "2026-12-01T15:00:00", last_at: "2026-12-01T15:00:00" },
  ]);
  const cur = (v) => r.find((x) => x.value === v).current;
  assert.deepStrictEqual([cur("1.0"), cur("2.0"), cur("aaaaaaaaaa"), cur("bbbbbbbbbb")], [false, true, true, true]);
});

// codes n (CV-3 review P2-1): counted events = distinct (system, source capture, source id), as CODES_ROWS_SQL.
const events_of = (facts, code) => new Set(facts.filter((f) => f.code_key === code).map((f) => `${f.system_id}|${f.source_capture_datetime}|${f.source_id}`)).size;
const XSEG = { error_type: "Information", technical_event_id: 10000015, category: "X-Ray Generator", description: "X-Segment Statistics" };
const memo = (unit, base) => `XSUnitName = ADU; UnitSerialNumber = ${unit}; ${TUBE_COUNTERS.map((c, i) => `${c} = ${base + i}`).join("; ")}; CFactorLargeFocus = 0.99`;

test("CV-3 review P2-1: codes n counts events: one 19-counter report = 1, two biplane units = 2, a copied export changes nothing", () => {
  const one = run([group("S", G1, [row("10:00:10", "P"), row("10:00:05", { ...XSEG, memo: memo("U1", 100) }), row("10:00:00", "Q")])]);
  assert.strictEqual(one.facts.filter((f) => f.metric_key === "pcv.tube_counter").length, 19);
  assert.strictEqual(events_of(one.facts, "10000015"), 1);
  const two = run([group("S", G1, [row("10:00:10", "P"), row("10:00:05", { ...XSEG, memo: memo("U1", 100) }), row("10:00:05", { ...XSEG, memo: memo("U2", 500) }), row("10:00:00", "Q")])]);
  const tube = two.facts.filter((f) => f.metric_key === "pcv.tube_counter");
  assert.strictEqual(tube.length, 38);
  assert.ok(tube.every((f) => f.occurrence === 1), "the per-dimension occurrence can't tell the two units apart");
  assert.strictEqual(events_of(two.facts, "10000015"), 2);
  const rows = () => [row("10:00:10", "P"), row("10:00:05", { ...XSEG, memo: memo("U1", 100) }), row("10:00:05", { ...XSEG, memo: memo("U2", 500) }), row("10:00:00", "Q")];
  const copied = run([group("S", G1, rows()), group("S", G2, rows())]);
  assert.strictEqual(events_of(copied.facts, "10000015"), 2);
  assert.strictEqual(events_of(copied.facts, String(require("./helpers").code_of("P"))), 1);
});

test("CV-3 review P2-1: a rebuild that moves an event's source row updates it, so two events never share a source", async () => {
  // G2 first: X once at 10:00:03 (whole); then G1, an earlier capture, holds a non-nested whole view: X twice
  const g2 = group("S", G2, [row("10:00:05", "A"), row("10:00:03", "X"), row("10:00:03", "Y"), row("10:00:01", "B")]);
  const g1 = group("S", G1, [row("10:00:06", "C"), row("10:00:03", "X"), row("10:00:03", "Z"), row("10:00:00", "D")]);
  const store = fake_store();
  await batch(store, [g2], [g2]);
  const s = await batch(store, [g1, g2], [g1]);
  const xs = [...store.st.facts.values()].filter((f) => f.code_key === String(require("./helpers").code_of("X")));
  assert.strictEqual(xs.length, 2);
  assert.strictEqual(new Set(xs.map((f) => `${f.source_capture_datetime}|${f.source_id}`)).size, 2);
  assert.ok(s.facts_updated >= 1, "occurrence 1 moved to G1's row: an update, not a keep");
  // diff: a changed source is an update
  const f = { host_local: "t", event_hash: "h", occurrence: 1, metric_key: "m", dim: "", code_key: "1", error_type: null, value_num: null, status: "exact", rule_version: 1, source_id: 5, source_capture_datetime: "g1" };
  assert.strictEqual(diff([{ ...f, id: "9", source_id: "4" }], [f]).update.length, 1);
  assert.strictEqual(diff([{ ...f, id: "9", source_id: "5" }], [f]).keep, 1);
});
