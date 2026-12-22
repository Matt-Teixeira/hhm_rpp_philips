"use strict";
// The batch path (load.js process_batch with a store that has db_store's semantics): rebuild per system-day
// and the fact diff (Q37), correction by a later export, frozen days, re-read groups, arrival order through
// batches; the watermark frontier (round 1 P2-4). Synthetic rows only.
const test = require("node:test");
const assert = require("node:assert");
const { row, group, count, key_set, fake_store, fake_conn, batch, code_of } = require("./helpers");
const { plan_batches, attached_ranges, is_attached, gkey, process_batch, new_stats, DAY_ROWS_SQL } = require("../load");
const { diff } = require("../extract");

const G1 = "2026-11-03T12:00:00.000000Z";
const G2 = "2026-11-04T12:00:00.000000Z";
const G3 = "2026-11-05T12:00:00.000000Z";
const JUNE_ON = "FOR VALUES FROM ('2026-06-01 00:00:00+00') TO ('2027-01-01 00:00:00+00')";
const JULY_ON = "FOR VALUES FROM ('2026-07-01 00:00:00+00') TO ('2027-01-01 00:00:00+00')";
const facts = (store) => [...store.st.facts.values()];
const by_key = (store) => new Map(facts(store).map((f) => [`${f.host_local}|${f.event_hash}|${f.occurrence}|${f.metric_key}|${f.dim}`, f]));

test("rebuild twice: identical rows, unchanged rows keep their id; a re-read of the same group changes nothing", async () => {
  const gA = group("S", G1, [row("10:00:05", "A"), row("10:00:03", "X"), row("10:00:03", "X"), row("10:00:01", "B")]);
  const store = fake_store();
  await batch(store, [gA], [gA]);
  const before = by_key(store);
  assert.strictEqual(count(facts(store), "X"), 2);
  const s2 = await batch(store, [gA], [gA]);
  assert.deepStrictEqual(by_key(store), before);
  assert.deepStrictEqual([s2.facts_inserted, s2.facts_updated, s2.facts_deleted], [0, 0, 0]);
  assert.strictEqual(s2.facts_kept, before.size);
});

test("round 2 P2-2: a wrong earlier result is corrected by a later clean export (delete), ids of the rest kept", async () => {
  // group 1 holds two stretches at s that are not nested: X counts twice (added)
  const v1 = [row("10:00:05", "A"), row("10:00:03", "X"), row("10:00:03", "Y"), row("10:00:01", "B")];
  const v2 = [row("10:00:06", "A"), row("10:00:03", "X"), row("10:00:03", "Z"), row("10:00:00", "B")];
  const g1 = group("S", G1, [...v1, ...v2]);
  // a later, cleaner export holds the whole second once: {X, Y, Z} (both earlier views nested in it)
  const g2 = group("S", G2, [row("10:00:07", "C"), row("10:00:03", "X"), row("10:00:03", "Y"), row("10:00:03", "Z"), row("09:59:59", "D")]);
  const store = fake_store();
  await batch(store, [g1, g2], [g1]);
  assert.strictEqual(count(facts(store), "X"), 2);
  const y_id = facts(store).find((f) => f.dim === String(code_of("Y"))).id;
  const s = await batch(store, [g1, g2], [g2]);
  assert.strictEqual(count(facts(store), "X"), 1);
  assert.strictEqual(s.facts_deleted, 1);
  const y = facts(store).find((f) => f.dim === String(code_of("Y")));
  assert.strictEqual(y.id, y_id, "an unchanged fact keeps its id (only its status is updated)");
  assert.strictEqual(y.status, "resolved");
  // and the same facts whatever order the two groups arrived in
  const other = fake_store();
  await batch(other, [g1, g2], [g2]);
  await batch(other, [g1, g2], [g1]);
  assert.deepStrictEqual(key_set(facts(other)), key_set(facts(store)));
});

test("an earlier lower bound is raised by a later export that holds the second whole", async () => {
  const g1 = group("S", G1, [row("10:00:03", "X"), row("10:00:03", "X"), row("10:00:01", "B")]); // s = hi: edge
  const g2 = group("S", G2, [row("10:00:05", "A"), row("10:00:03", "X"), row("10:00:03", "X"), row("10:00:03", "X"), row("10:00:01", "B")]);
  const store = fake_store();
  await batch(store, [g1, g2], [g1]);
  assert.strictEqual(count(facts(store), "X"), 2);
  await batch(store, [g1, g2], [g2]);
  assert.strictEqual(count(facts(store), "X"), 3);
});

test("arrival order through batches and capture packaging: same stored facts", async () => {
  const gs = [
    group("S", G1, [row("10:00:05", "A"), row("10:00:03", "X"), row("10:00:01", "B")]),
    group("S", G2, [row("10:00:05", "A"), row("10:00:03", "X"), row("10:00:03", "Y"), row("10:00:01", "B")]),
    group("S", G3, [row("10:00:06", "C"), row("10:00:03", "X"), row("10:00:03", "Z"), row("10:00:00", "D")]),
  ];
  const results = [];
  for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0]]) {
    const store = fake_store();
    for (const i of order) await batch(store, gs, [gs[i]]);
    results.push(key_set(facts(store)));
  }
  const together = fake_store();
  await batch(together, gs, gs);
  results.push(key_set(facts(together)));
  for (const r of results) assert.deepStrictEqual(r, results[0]);
});

test("frozen day: a touch never rebuilds it; the touch is counted on the day and in the group's skipped", async () => {
  const old = group("S", "2026-06-20T12:00:00.000000Z", [row("10:00:05", "A"), row("10:00:03", "X"), row("10:00:01", "B")]);
  const neu = group("S", G1, [row("10:00:06", "A"), row("10:00:03", "X"), row("10:00:03", "X"), row("10:00:00", "B")]);
  const store = fake_store();
  assert.ok(!is_attached(attached_ranges([JULY_ON]), old.g) && is_attached(attached_ranges([JUNE_ON]), old.g));
  await batch(store, [old], [old], { bounds: [JUNE_ON] });
  const before = by_key(store);
  assert.strictEqual(count(facts(store), "X"), 1);
  // June detached; a new export touches the same day
  const s = await batch(store, [old, neu], [neu], { bounds: [JULY_ON] });
  assert.deepStrictEqual(by_key(store), before, "frozen day unchanged");
  assert.strictEqual(s.frozen_touches, 1);
  const d = store.st.days.get("S|2026-11-03");
  assert.deepStrictEqual([d.frozen, d.frozen_touches], [true, 1]);
  assert.strictEqual(store.st.exports.get(gkey("S", G1)).skipped.frozen_day, 4);
});

test("Codex CV-2 P2-1: a detach landing during a batch fails it; the next batch freezes the day, nothing deleted", async () => {
  const old = group("S", "2026-06-20T12:00:00.000000Z", [row("10:00:05", "A"), row("10:00:03", "X"), row("10:00:01", "B")]);
  const neu = group("S", G1, [row("10:00:06", "C"), row("10:00:03", "X"), row("10:00:00", "E")]);
  const store = fake_store();
  await batch(store, [old], [old], { bounds: [JUNE_ON] });
  const before = by_key(store);
  // bounds read at the batch's start still hold June; June is detached before its day rows are read
  // (the source no longer returns June's rows), so the read after the rows differs: the batch fails
  const detach_mid = (n, sqls) => (sqls.includes(DAY_ROWS_SQL) ? [JULY_ON] : [JUNE_ON]);
  const tx = fake_store();               // a copy of the store for the failing batch (its writes roll back)
  await batch(tx, [old], [old], { bounds: [JUNE_ON] });
  await assert.rejects(process_batch(fake_conn([neu], { bounds: detach_mid }), tx, [{ system_id: "S", g: neu.g }], { stats: new_stats("t") }),
    /attached partitions changed/);
  // the next run: June gone; the day freezes, A and B stay
  const s = await batch(store, [neu], [neu], { bounds: [JULY_ON] });
  assert.deepStrictEqual(by_key(store), before);
  assert.strictEqual(s.frozen_touches, 1);
  assert.strictEqual(count(facts(store), "A"), 1);
  assert.strictEqual(count(facts(store), "B"), 1);
});

test("Codex CV-2 P2-1: a frozen day stays frozen when its month is attached again", async () => {
  const old = group("S", "2026-06-20T12:00:00.000000Z", [row("10:00:05", "A"), row("10:00:03", "X"), row("10:00:01", "B")]);
  const t1 = group("S", G1, [row("10:00:09", "C"), row("10:00:08", "E")]);
  const t2 = group("S", G2, [row("10:00:06", "A"), row("10:00:03", "X"), row("10:00:03", "X"), row("10:00:00", "B")]);
  const store = fake_store();
  await batch(store, [old], [old], { bounds: [JUNE_ON] });
  const before = by_key(store);
  await batch(store, [old, t1], [t1], { bounds: [JULY_ON] });          // detached: frozen
  const s = await batch(store, [old, t1, t2], [t2], { bounds: [JUNE_ON] }); // attached again, a fuller view
  assert.deepStrictEqual(by_key(store), before, "never rebuilt");
  assert.strictEqual(count(facts(store), "X"), 1);
  assert.strictEqual(s.days_rebuilt, 0);
  assert.strictEqual(s.frozen_touches, 1);
  const d = store.st.days.get("S|2026-11-03");
  assert.deepStrictEqual([d.frozen, d.frozen_touches], [true, 2]);
});

test("a re-read group replaces its spans and rebuilds the days its old spans covered", async () => {
  const v1 = group("S", G1, [row("2026-11-04T10:00:05", "A"), row("2026-11-04T10:00:03", "X"), row("2026-11-04T10:00:01", "B")]);
  const store = fake_store();
  await batch(store, [v1], [v1]);
  assert.strictEqual(count(facts(store), "X"), 1);
  // the same group now holds other rows (a late commit appended to it; its rows moved to another day)
  const v2 = { ...v1, rows: [...v1.rows.map((r) => ({ ...r, lod: true })), ...group("S", G1, [row("2026-11-05T10:00:05", "C"), row("2026-11-05T10:00:01", "D")]).rows] };
  const s = await batch(store, [v2], [v2]);
  assert.strictEqual(count(facts(store), "X"), 0, "the old day was rebuilt from the group's new content");
  assert.strictEqual(count(facts(store), "C"), 1);
  assert.ok(s.days_rebuilt >= 2);
});

test("19 tube-counter dims and 2 inventory dims are all stored, and a second pass adds none", async () => {
  const { TUBE_COUNTERS } = require("../rules");
  const memo = `UnitSerialNumber = U1; ${TUBE_COUNTERS.map((c, i) => `${c} = ${i + 1}`).join("; ")}`;
  const g = group("S", G1, [row("10:00:05", "A"),
    row("10:00:03", { error_type: "Information", technical_event_id: 10000015, category: "X-Ray Generator", description: "X-Segment Statistics", memo }),
    row("10:00:03", { error_type: "Information", technical_event_id: 10000013, category: "X-Ray Generator", description: "Adaptation Data", memo: "TubeSerialNumber = T1; GeneratorSerialNumber = G1" }),
    row("10:00:01", "B")]);
  const store = fake_store();
  await batch(store, [g], [g]);
  assert.strictEqual(facts(store).filter((f) => f.metric_key === "pcv.tube_counter").length, 19);
  assert.strictEqual(facts(store).filter((f) => f.metric_key === "pcv.inventory").length, 2);
  const s = await batch(store, [g], [g]);
  assert.strictEqual(s.facts_inserted, 0);
});

test("Codex CV-2 P2-3: dry-run accuracy = the final day results, whatever the batch boundaries", async () => {
  const { run_dry, LIST_RANGE_SQL, TOTALS_SQL, META_SQL } = require("../load");
  const g1 = group("S", G1, [row("10:00:03", "X")]);
  const g2 = group("S", G2, [row("10:00:05", "A"), row("10:00:03", "X"), row("10:00:01", "B")]);
  const dry = async (n1) => {
    const src = fake_conn([g1, g2]);
    const c = { async any(sql, p) {
      if (sql === LIST_RANGE_SQL) return [g1, g2].map((x) => ({ system_id: "S", g: x.g, min_id: String(x.rows[0].id), max_id: String(x.rows[x.rows.length - 1].id) }));
      if (sql === TOTALS_SQL) return [g1, g2].map((x) => ({ system_id: "S", g: x.g, n: x === g1 ? n1 : x.rows.length, max_id: String(x.rows[x.rows.length - 1].id) }));
      if (sql === META_SQL) return [];
      return src.any(sql, p);
    } };
    return run_dry(c, { from: "2026-11-01", to: "2026-12-01" });
  };
  const one = await dry(1);       // one batch
  const two = await dry(50000);   // G1 alone (as if it held 50,000 lod rows): two batches, the day rebuilt twice
  assert.deepStrictEqual([one.plan.batches, two.plan.batches], [1, 2]);
  for (const r of [one, two]) assert.deepStrictEqual(r.seconds, { n_exact: 1, n_resolved: 0, n_added: 0, n_split: 0, n_edge: 2 });
  assert.strictEqual(two.stats.seconds_rebuilt.n_edge, 3, "work counter: every rebuild");
});

test("diff: insert new, delete gone, update changed in place, keep equal", () => {
  const f = (occ, status, extra = {}) => ({ host_local: "2026-11-03T10:00:00", event_hash: "aa", occurrence: occ, metric_key: "pcv.error", dim: "1",
    code_key: "1", error_type: "Error", value_num: null, status, rule_version: 1, ...extra });
  const d = diff([{ ...f(1, "exact"), id: "7" }, { ...f(2, "exact"), id: "8" }, { ...f(3, "exact"), id: "9" }], [f(1, "exact"), f(2, "resolved"), f(4, "exact")]);
  assert.deepStrictEqual([d.keep, d.update.map((x) => x.id), d.delete.map((x) => x.id), d.insert.map((x) => x.occurrence)], [1, ["8"], ["9"], [4]]);
  assert.throws(() => diff([], [f(1, "exact"), f(1, "exact")]), /built twice/);
});

// ---------------------------------------------------------------- watermark frontier (round 1 P2-4)
const L = (system_id, g, min_id, max_id) => ({ system_id, g, min_id: String(min_id), max_id: String(max_id) });
const T = (entries) => new Map(entries.map(([s, g, n, max]) => [gkey(s, g), { n, max_id: max }]));

test("watermark: interleaved groups are never jumped over; a batch limit; a restart", () => {
  // A has ids 101 and 104; B has 102 and 103. A alone fills a batch.
  const listed = [L("S", "A", 101, 104), L("S", "B", 102, 103)];
  const totals = T([["S", "A", 60000, 104], ["S", "B", 2, 103]]);
  const p = plan_batches(listed, totals, new Map(), 100, { max_batches: 1 });
  assert.deepStrictEqual(p.batches.map((b) => [b.groups.map((g) => g.g), b.watermark]), [[["A"], 101]]);
  // restart from 101: A shows again (id 104 > 101) but equals its exports row; B is taken; the watermark reaches the top
  const exp = new Map([[gkey("S", "A"), { rows_read: 60000, max_id: "104" }]]);
  const p2 = plan_batches([L("S", "A", 104, 104), L("S", "B", 102, 103)], totals, exp, 101);
  assert.deepStrictEqual(p2.batches.map((b) => [b.groups.map((g) => g.g), b.watermark]), [[["B"], 104]]);
  assert.strictEqual(p2.unchanged, 1);
});

test("watermark: whole groups up to the batch size, a larger group alone, never backwards", () => {
  const listed = [L("S", "a", 1, 10), L("S", "b", 11, 20), L("S", "c", 21, 30), L("S", "d", 31, 40)];
  const totals = T([["S", "a", 20000, 10], ["S", "b", 20000, 20], ["S", "c", 90000, 30], ["S", "d", 5, 40]]);
  const p = plan_batches(listed, totals, new Map(), 0);
  assert.deepStrictEqual(p.batches.map((b) => [b.groups.map((g) => g.g).join(""), b.watermark]), [["ab", 20], ["c", 30], ["d", 40]]);
  const q = plan_batches([], new Map(), new Map(), 55);
  assert.deepStrictEqual([q.batches.length, q.top], [0, 55]);
});

test("watermark: a changed group (late rows) is re-read; an equal one is not", () => {
  const exp = new Map([[gkey("S", "a"), { rows_read: 10, max_id: "10" }], [gkey("S", "b"), { rows_read: 10, max_id: "20" }]]);
  const p = plan_batches([L("S", "a", 9, 10), L("S", "b", 20, 20)], T([["S", "a", 10, 10], ["S", "b", 11, 20]]), exp, 8);
  assert.deepStrictEqual(p.batches.flatMap((b) => b.groups.map((g) => [g.g, g.reread])), [["b", true]]);
});

test("attached ranges: bounds from the catalog; DEFAULT holds everything", () => {
  const r = attached_ranges(["FOR VALUES FROM ('2026-07-01 00:00:00+00') TO ('2026-08-01 00:00:00+00')"]);
  assert.ok(is_attached(r, "2026-07-31T23:59:59.999999Z"));
  assert.ok(!is_attached(r, "2026-08-01T00:00:00.000000Z"));
  assert.ok(is_attached(attached_ranges(["DEFAULT"]), "1999-01-01T00:00:00.000000Z"));
  assert.throws(() => attached_ranges(["FOR VALUES IN (1)"]), /unreadable/);
});
