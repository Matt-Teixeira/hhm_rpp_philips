"use strict";
// Counting contract (PLAN-PHILIPS-CV-INSIGHTS.md §8.4, Q36-Q38; §8.5 unit tests): every counterexample from
// both Codex design rounds, each independent of arrival order and capture packaging. Synthetic rows only.
const test = require("node:test");
const assert = require("node:assert");
const { row, group, run, count, status_at, key_set, shuffle } = require("./helpers");
const { stretches, count_second } = require("../count");
const { hash10 } = require("../rules");

const G1 = "2026-11-03T12:00:00.000000Z";
const G2 = "2026-11-04T12:00:00.000000Z";
const G3 = "2026-11-05T12:00:00.000000Z";

// Same result whatever order the groups (and their spans / rows) arrive in.
function both_orders(groups) {
  const a = run(groups);
  const b = run(groups.slice().reverse());
  const c = run(shuffle(groups, 7));
  assert.deepStrictEqual(key_set(b.facts), key_set(a.facts), "arrival order changed the facts");
  assert.deepStrictEqual(key_set(c.facts), key_set(a.facts), "arrival order changed the facts");
  return a;
}

test("stretches cut where device time goes up; each runs newest-first", () => {
  const st = stretches([{ id: 1, t: "c" }, { id: 2, t: "b" }, { id: 3, t: "b" }, { id: 4, t: "d" }, { id: 5, t: "a" }]);
  assert.deepStrictEqual(st.map((s) => [s.lo, s.hi, s.id_lo, s.id_hi]), [["b", "c", 1, 3], ["a", "d", 4, 5]]);
});

test("round 1: a window duplicated inside one file counts once (exact inside, edge at its ends)", () => {
  const win = () => [row("10:30:00", "A"), row("10:15:00", "X"), row("10:00:00", "B")];
  const r = both_orders([group("S", G1, [...win(), ...win()])]);
  assert.strictEqual(count(r.facts, "X"), 1);
  assert.deepStrictEqual(status_at(r.facts, "10:15:00"), ["exact"]);
  assert.strictEqual(count(r.facts, "A"), 1);
  assert.deepStrictEqual(status_at(r.facts, "10:30:00"), ["edge"]);
});

test("round 1: a 2 h clock step back counts both visits (different content at the revisited second)", () => {
  // newest-first: the second visit (after the clock was set back), then the first visit
  const second = [row("12:00:00", "P2"), row("11:00:00", "X"), row("11:00:00", "Z"), row("10:00:00", "Q2")];
  const first = [row("12:00:00", "P1"), row("11:00:00", "X"), row("11:00:00", "Y"), row("10:00:00", "Q1")];
  const one = both_orders([group("S", G1, [...second, ...first])]);
  assert.strictEqual(count(one.facts, "X"), 2);
  assert.deepStrictEqual(status_at(one.facts, "11:00:00"), ["added"]);
  const two = both_orders([group("S", G1, second), group("S", G2, first)]);
  assert.deepStrictEqual(key_set(two.facts), key_set(one.facts), "capture packaging changed the facts");
});

test("documented limit (a): a revisited second with identical content counts once", () => {
  const visit = (p) => [row("12:00:00", `P${p}`), row("11:00:00", "X"), row("10:00:00", `Q${p}`)];
  const r = both_orders([group("S", G1, [...visit(2), ...visit(1)])]);
  assert.strictEqual(count(r.facts, "X"), 1);
  assert.deepStrictEqual(status_at(r.facts, "11:00:00"), ["exact"]);
});

test("round 1: A+B / B+C only at edges is a lower bound, status edge", () => {
  // three same-identity events at s; one export ends at s holding two, the next starts at s holding two
  const r = both_orders([
    group("S", G1, [row("10:00:10", "P"), row("10:00:00", "X"), row("10:00:00", "X")]),
    group("S", G2, [row("10:00:00", "X"), row("10:00:00", "X"), row("09:59:50", "Q")]),
  ]);
  assert.strictEqual(count(r.facts, "X"), 2);
  assert.deepStrictEqual(status_at(r.facts, "10:00:00"), ["edge"]);
});

const XSEG = { error_type: "Information", technical_event_id: 10000015, category: "X-Ray Generator", description: "X-Segment Statistics" };
const COUNTERS = require("../rules").TUBE_COUNTERS;
const memo = (unit, vals) => `XSUnitName = ADU; UnitSerialNumber = ${unit}; ${Object.entries(vals).map(([k, v]) => `${k} = ${v}`).join("; ")}; CFactorLargeFocus = 0.99`;
const full = (base) => Object.fromEntries(COUNTERS.map((c, i) => [c, base + i]));
const tube = (facts) => facts.filter((f) => f.metric_key === "pcv.tube_counter");

test("round 1: a subset export and a full export, both orders: dims and values fixed by their report", () => {
  const R1 = full(100), R2 = full(200);
  const sub = group("S", G1, [row("10:00:10", "P"), row("10:00:00", { ...XSEG, memo: memo("U1", R1) }), row("09:59:50", "Q")]);
  const all = group("S", G2, [row("10:00:20", "P2"), row("10:00:00", { ...XSEG, memo: memo("U1", R1) }), row("10:00:00", { ...XSEG, memo: memo("U1", R2) }), row("09:59:40", "Q2")]);
  const r = both_orders([sub, all]);
  const t = tube(r.facts);
  assert.strictEqual(t.length, 38);
  const u = hash10("U1");
  for (const [i, c] of COUNTERS.entries()) {
    const vals = t.filter((f) => f.dim === `${u}/${c}`).map((f) => [f.occurrence, f.value_num]).sort((a, b) => a[0] - b[0]);
    assert.deepStrictEqual(vals.map((v) => v[1]).sort((a, b) => a - b), [100 + i, 200 + i], c);
  }
  assert.deepStrictEqual(status_at(r.facts, "10:00:00"), ["resolved"]);
});

test("round 2 P2-1: an I2-truncated old 10000015 copy and its full new copy give 19 facts, both orders", () => {
  const vals = full(1000);
  const truncated = memo("U1", { [COUNTERS[0]]: vals[COUNTERS[0]] });
  const old = group("S", G1, [row("10:00:10", "P"), row("10:00:00", { ...XSEG, memo: truncated, thread_name: null }), row("09:59:50", "Q")]);
  const neu = group("S", G2, [row("10:00:20", "P"), row("10:00:00", { ...XSEG, memo: memo("U1", vals), thread_name: "T1", subsystem_number: 3 }), row("09:59:40", "Q")]);
  const r = both_orders([old, neu]);
  assert.strictEqual(tube(r.facts).length, 19);
  assert.strictEqual(new Set(tube(r.facts).map((f) => f.dim)).size, 19);
});

test("round 2 P2-2: a copied window plus one delayed row: X once, Y once, resolved", () => {
  const w1 = [row("10:00:05", "A"), row("10:00:03", "X"), row("10:00:01", "B")];
  const w2 = [row("10:00:05", "A"), row("10:00:03", "X"), row("10:00:03", "Y"), row("10:00:01", "B")];
  const one = both_orders([group("S", G1, [...w1, ...w2])]);
  assert.strictEqual(count(one.facts, "X"), 1);
  assert.strictEqual(count(one.facts, "Y"), 1);
  assert.deepStrictEqual(status_at(one.facts, "10:00:03"), ["resolved"]);
  const two = both_orders([group("S", G1, w1), group("S", G2, w2)]);
  assert.deepStrictEqual(key_set(two.facts), key_set(one.facts));
});

test("round 2 P2-3: the five-row out-of-order input: X once, split (a lower bound)", () => {
  const r = both_orders([group("S", G1, [row("10:00:04", "A"), row("10:00:02", "X"), row("10:00:01", "B"), row("10:00:02", "X"), row("10:00:00", "C")])]);
  assert.strictEqual(count(r.facts, "X"), 1);
  assert.deepStrictEqual(status_at(r.facts, "10:00:02"), ["split"]);
});

test("round 2 P2-4: {X,Y} / {X,Z} within one group and across two, both orders: X twice, added", () => {
  const v1 = [row("10:00:05", "A"), row("10:00:03", "X"), row("10:00:03", "Y"), row("10:00:01", "B")];
  const v2 = [row("10:00:06", "C"), row("10:00:03", "X"), row("10:00:03", "Z"), row("10:00:00", "D")];
  for (const groups of [[group("S", G1, [...v1, ...v2])], [group("S", G1, [...v2, ...v1])], [group("S", G1, v1), group("S", G2, v2)], [group("S", G1, v2), group("S", G2, v1)]]) {
    const r = both_orders(groups);
    assert.strictEqual(count(r.facts, "X"), 2);
    assert.strictEqual(count(r.facts, "Y"), 1);
    assert.strictEqual(count(r.facts, "Z"), 1);
    assert.deepStrictEqual(status_at(r.facts, "10:00:03"), ["added"]);
  }
});

test("Q38: two reports with conflicting counter values at one second are two reports", () => {
  const a = { ...full(10), ArcingCounter: 5 }, b = { ...full(10), ArcingCounter: 7 };
  const r = both_orders([group("S", G1, [row("10:00:10", "P"), row("10:00:00", { ...XSEG, memo: memo("U1", a) }), row("10:00:00", { ...XSEG, memo: memo("U1", b) }), row("09:59:50", "Q")])]);
  const arc = tube(r.facts).filter((f) => f.dim.endsWith("/ArcingCounter")).map((f) => f.value_num).sort();
  assert.deepStrictEqual(arc, [5, 7]);
  assert.strictEqual(tube(r.facts).length, 38);
});

test("A2: two units (biplane) at one second stay two reports: each unit's 19 counters once", () => {
  const r = both_orders([group("S", G1, [row("10:00:10", "P"), row("10:00:00", { ...XSEG, memo: memo("U1", full(1)) }), row("10:00:00", { ...XSEG, memo: memo("U2", full(5)) }), row("09:59:50", "Q")])]);
  const t = tube(r.facts);
  assert.strictEqual(t.length, 38);
  assert.strictEqual(new Set(t.map((f) => `${f.dim}|${f.occurrence}`)).size, 38);
  assert.ok(t.every((f) => f.occurrence === 1));
});

test("two files in one capture: a newer second file starts a stretch; the gap between them is not covered", () => {
  const older = [row("10:30:00", "A"), row("10:15:00", "X"), row("10:00:00", "B")];
  const newer = [row("12:00:00", "C"), row("11:30:00", "Y"), row("11:00:00", "D")];
  const r = both_orders([group("S", G1, [...older, ...newer])]);
  assert.deepStrictEqual(r.spans.map((s) => [s.lo.slice(11), s.hi.slice(11)]), [["10:00:00", "10:30:00"], ["11:00:00", "12:00:00"]]);
  assert.strictEqual(count(r.facts, "X"), 1);
  assert.strictEqual(count(r.facts, "Y"), 1);
});

test("a same-second repeat inside one export counts twice (real repeats stay)", () => {
  const r = both_orders([group("S", G1, [row("10:00:10", "P"), row("10:00:05", "X"), row("10:00:05", "X"), row("10:00:00", "Q")])]);
  assert.strictEqual(count(r.facts, "X"), 2);
  assert.deepStrictEqual(status_at(r.facts, "10:00:05"), ["exact"]);
});

test("count_second: a function of the set of views", () => {
  const v = (g, whole, pairs) => ({ g, whole, content: new Map(pairs) });
  const views = [v("a", true, [["X", 1], ["Y", 1]]), v("b", true, [["X", 1], ["Z", 1]]), v("c", false, [["X", 1]])];
  const r1 = count_second(views);
  const r2 = count_second(views.slice().reverse());
  assert.deepStrictEqual([...r1.counts].sort(), [...r2.counts].sort());
  assert.strictEqual(r1.status, r2.status);
  assert.strictEqual(r1.counts.get("X"), 2);
});

test("three groups, nested and equal views of one window, any order: one snapshot", () => {
  const w = (extra) => [row("10:00:05", "A"), row("10:00:03", "X"), ...extra, row("10:00:01", "B")];
  const r = both_orders([group("S", G1, w([])), group("S", G2, w([row("10:00:03", "Y")])), group("S", G3, w([]))]);
  assert.strictEqual(count(r.facts, "X"), 1);
  assert.strictEqual(count(r.facts, "Y"), 1);
});

test("an edge view holding more than every whole view: the larger count, status split (lower bound)", () => {
  // the whole view holds X once at s; another export ends at s holding X twice
  const r = both_orders([
    group("S", G1, [row("10:00:05", "A"), row("10:00:03", "X"), row("10:00:01", "B")]),
    group("S", G2, [row("10:00:03", "X"), row("10:00:03", "X"), row("10:00:02", "C")]),
  ]);
  assert.strictEqual(count(r.facts, "X"), 2);
  assert.deepStrictEqual(status_at(r.facts, "10:00:03"), ["split"]);
});

test("Codex CV-2 P2-2: whole {X,Y}, whole {X,Z}, edge {X,W}: split, the max of every view (X once), any packaging", () => {
  const v1 = [row("10:00:05", "A"), row("10:00:03", "X"), row("10:00:03", "Y"), row("10:00:01", "B")];
  const v2 = [row("10:00:06", "C"), row("10:00:03", "X"), row("10:00:03", "Z"), row("10:00:00", "D")];
  const ve = [row("10:00:03", "X"), row("10:00:03", "W"), row("10:00:02", "E")];
  for (const groups of [
    [group("S", G1, v1), group("S", G2, v2), group("S", G3, ve)],
    [group("S", G1, [...v1, ...v2]), group("S", G2, ve)],
    [group("S", G1, ve), group("S", G2, [...v2, ...v1])],
  ]) {
    const r = both_orders(groups);
    for (const [sym, n] of [["X", 1], ["Y", 1], ["Z", 1], ["W", 1]]) assert.strictEqual(count(r.facts, sym), n, sym);
    assert.deepStrictEqual(status_at(r.facts, "10:00:03"), ["split"]);
  }
  const v = (g, whole, pairs) => ({ g, whole, content: new Map(pairs) });
  const c = count_second([v("a", true, [["X", 2], ["Y", 1]]), v("b", true, [["X", 1], ["Z", 1]]), v("c", false, [["X", 1], ["W", 1]])]);
  assert.strictEqual(c.status, "split");
  assert.deepStrictEqual([...c.counts].sort(), [["W", 1], ["X", 2], ["Y", 1], ["Z", 1]]);
});

test("occurrences run on across reports: one identity, two reports, dims numbered 1 and 2", () => {
  const a = { ...full(10), ArcingCounter: 5 }, b = { ...full(10), ArcingCounter: 7 };
  const r = run([group("S", G1, [row("10:00:10", "P"), row("10:00:00", { ...XSEG, memo: memo("U1", a) }), row("10:00:00", { ...XSEG, memo: memo("U1", b) }), row("09:59:50", "Q")])]);
  for (const c of COUNTERS) assert.deepStrictEqual(tube(r.facts).filter((f) => f.dim.endsWith(`/${c}`)).map((f) => f.occurrence).sort(), [1, 2], c);
});

test("history start: a stretch across 2026-05-01 is clipped; nothing before it is touched or counted", () => {
  const r = run([group("S", G1, [row("2026-05-01T00:00:10", "A"), row("2026-05-01T00:00:00", "X"), row("2026-04-30T23:59:50", "Y"), row("2026-04-30T23:59:40", "Z")])]);
  assert.deepStrictEqual(r.spans.map((s) => [s.lo, s.hi]), [["2026-05-01T00:00:00", "2026-05-01T00:00:10"]]);
  assert.deepStrictEqual(r.days.map((d) => d.local_day), ["2026-05-01"]);
  assert.strictEqual(count(r.facts, "Y") + count(r.facts, "Z"), 0);
  assert.strictEqual(count(r.facts, "X"), 1);
  assert.deepStrictEqual(status_at(r.facts, "2026-05-01T00:00:00"), ["edge"], "the clipped lo is an edge");
});

test("lod rows and untimed rows take no part in stretches", () => {
  const rows = [row("10:00:05", "A"), row("10:00:09", "L", { lod: true }), row("10:00:03", "X"), row("10:00:01", "B")];
  const r = run([group("S", G1, rows)]);
  assert.strictEqual(r.spans.length, 1);
  assert.deepStrictEqual(status_at(r.facts, "10:00:03"), ["exact"]);
  assert.strictEqual(count(r.facts, "L"), 0);
});

test("partition end: a stretch reaching past 2028-12 touches no day beyond it", () => {
  const { span_days } = require("../extract");
  assert.deepStrictEqual(span_days({ lo: "2028-12-31T23:00:00", hi: "2029-01-02T00:00:00" }), ["2028-12-31"]);
  assert.deepStrictEqual(span_days({ lo: "2029-01-01T00:00:00", hi: "2029-01-02T00:00:00" }), []);
});
