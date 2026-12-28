"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { build_group, cell_class } = require("../extract");
const { plan_batches, final_watermark } = require("../load");

const G = "2026-12-09T21:48:00.000000Z";
const agg = (day, event_type, subsystem, n, extra = {}) => ({ day, event_type, subsystem, row_type: "D", n, min_id: "1", max_id: String(n),
  lo: day ? `${day}T01:00:00.000000` : null, hi: day ? `${day}T23:00:00.000000` : null, ...extra });
const row = (id, t, event_type, subsystem, message) => ({ id: String(id), t, event_type, subsystem, message });

test("build_group: capture row, skip counts, trace tallies from the aggregates; facts and image tallies from the rows", () => {
  const aggs = [
    agg("2026-12-09", "I", "RECON", 1000, { min_id: "100", max_id: "2000" }),
    agg("2026-12-09", "S", "oc-scan-engine", 50, { min_id: "90", max_id: "1500" }),
    agg("2026-12-09", "E", "SCU", 7),
    agg("2026-12-10", "I", "weird.host.exe", 3, { lo: "2026-12-10T00:00:00.120000", hi: "2026-12-10T00:00:01.000000" }),
    agg(null, "I", "RECON", 4),
    agg("1980-01-04", "I", "RECON", 2),
    agg("2026-12-09", "I", "RECON", 1, { row_type: "X" }),
  ];
  const rows = [
    row(101, "2026-12-09T10:00:00.450000", "E", "SCU", "MRLog(data): Oid = 1; Eid = 2; Tnm = x; Y.Z: failed"),
    row(102, "2026-12-09T10:00:00.460000", "E", "SCU", "> continued text"),
    row(103, "2026-12-09T10:01:00.000000", "I", "RECON", "[ 3] 12:01:02 Image produced: M_FFE"),
    row(104, "2026-12-09T10:01:00.010000", "I", "RECON", "[ 3] 12:01:02 Image produced: M_FFE"),
    row(105, "2026-12-09T10:02:00.000000", "I", "oc-scan-engine", "hotspot max temps[ 4]: 25.4 deg 41.5 deg 30 deg 26.1 deg"),
    row(106, "2026-12-09T10:02:00.000000", "I", "oc-scan-engine", "hotspot max temps[ 4]: n/a"),
    row(107, "2026-12-09T10:03:00.000000", "I", "Examcards", "nothing a rule wants"),
    row(108, "2026-12-09T10:04:00.000000", "F", "SCANNER", "SUSPEND_MONITOR(DUMP): >12, 0x3fa0"),
  ];
  const b = build_group("S1", G, aggs, rows);
  assert.deepStrictEqual({ ...b.capture, skipped: undefined }, { system_id: "S1", capture_datetime: G, rows_read: 1067, min_id: 1, max_id: 2000,
    lo: "2026-12-09T01:00:00.000000", hi: "2026-12-10T00:00:01.000000", skipped: undefined, rule_version: 1, in_range: 1060 });
  assert.deepStrictEqual(b.capture.skipped, { no_time: 4, row_type: 1, before_history: 2, outside_partitions: 0, continuation: 1, dump: 0, ignore: 0,
    console: 0, spectrometer_dump: 1, gradient_unparsed: 1, prefilter_extra: 1, ewf: { "E|scu": 1, "F|scanner": 1 } });
  const tl = b.tallies.map((x) => `${x.local_day}|${x.metric_key}|${x.dim}|${x.n}`).sort();
  assert.deepStrictEqual(tl, ["2026-12-09|pmr.image||2", "2026-12-09|pmr.trace|I|recon|1000", "2026-12-09|pmr.trace|S|oc-scan-engine|50",
    "2026-12-10|pmr.trace|I|other|3"]);
  assert.deepStrictEqual(b.facts.map((f) => `${f.source_id}|${f.host_local}|${f.metric_key}|${f.dim}|${f.value_num}`), [
    "101|2026-12-09T10:00:00.450000|pmr.error|scu|other|null",
    "105|2026-12-09T10:02:00.000000|pmr.gradient_temp|hotspot|41.5",
  ]);
  for (const f of b.facts) { assert.strictEqual(f.source_capture_datetime, G); assert.strictEqual(f.rule_version, 1); }
});

test("build_group refuses a prefiltered row outside the range and an empty group", () => {
  assert.throws(() => build_group("S1", G, [agg("2026-12-09", "E", "SCU", 1)], [row(1, "2026-06-30T23:59:59.000000", "E", "SCU", "x")]), /outside the facts range/);
  assert.throws(() => build_group("S1", G, [agg("2026-12-09", "E", "SCU", 1)], [row(1, null, "E", "SCU", "x")]), /outside the facts range/);
  assert.throws(() => build_group("S1", G, [], []), /empty capture group/);
});

test("cell_class: range edges", () => {
  assert.strictEqual(cell_class({ row_type: "D", day: "2026-07-01" }), null);
  assert.strictEqual(cell_class({ row_type: "D", day: "2026-06-30" }), "before_history");
  assert.strictEqual(cell_class({ row_type: "D", day: "2028-12-31" }), null);
  assert.strictEqual(cell_class({ row_type: "D", day: "2029-01-01" }), "outside_partitions");
  assert.strictEqual(cell_class({ row_type: "D", day: null }), "no_time");
  assert.strictEqual(cell_class({ row_type: "", day: "2026-12-01" }), "row_type");
});

test("plan_batches: interleaved ids never jumped over; unchanged groups skipped; re-reads flagged; gone groups ignored", () => {
  const listed = [
    { system_id: "A", g: "g1", min_id: "100", max_id: "199" },
    { system_id: "B", g: "g2", min_id: "150", max_id: "160" },   // interleaves with A
    { system_id: "C", g: "g3", min_id: "300", max_id: "399" },
    { system_id: "D", g: "g4", min_id: "400", max_id: "450" },   // stored, unchanged
    { system_id: "E", g: "g5", min_id: "500", max_id: "510" },   // gone
  ];
  const totals = new Map([["A|g1", { n: 90, max_id: 199 }], ["B|g2", { n: 11, max_id: 160 }], ["C|g3", { n: 100, max_id: 399 }],
    ["D|g4", { n: 51, max_id: 450 }], ["E|g5", { n: 0, max_id: 0 }]]);
  const stored = new Map([["D|g4", { rows_read: 51, max_id: "450" }], ["C|g3", { rows_read: 50, max_id: "350" }]]);
  const p = plan_batches(listed, totals, stored, 99, { batch_rows: 110 });
  assert.deepStrictEqual(p.batches.map((b) => b.groups.map((g) => g.system_id).join("")), ["AB", "C"]);
  assert.deepStrictEqual(p.batches.map((b) => b.watermark), [299, 510]);
  assert.strictEqual(p.unchanged, 2);
  assert.strictEqual(p.batches[1].groups[0].reread, true);
  const one = plan_batches(listed, totals, stored, 99, { batch_rows: 110, max_batches: 1 });
  assert.deepStrictEqual([one.batches.length, one.left_groups, one.left_rows], [1, 1, 100]);
  assert.strictEqual(final_watermark(one, 99, 299), 299);
  assert.strictEqual(final_watermark({ candidates: 0, top: 510 }, 99, 99), 510);
  assert.strictEqual(final_watermark(p, 99, 510, { system: "A" }), 99, "a one-system run never moves the shared watermark");
});
