"use strict";
const test = require("node:test");
const assert = require("node:assert");
const g = require("../cv_backfill_guard");

test("parse_list: tabs or spaces, comments and blank lines ignored", () => {
  assert.deepStrictEqual(g.parse_list("# head\nSME00001\tdaily_2026_05_11\n\n  SME00002 daily_20260925  # note\n"), [
    { sme: "SME00001", folder: "daily_2026_05_11" },
    { sme: "SME00002", folder: "daily_20260925" },
  ]);
});

test("allow_set: exact (system, folder) pairs only", () => {
  const s = g.allow_set("SME00001\tdaily_2026_05_11\n");
  assert.ok(s.has(g.key("SME00001", "daily_2026_05_11")));
  assert.ok(!s.has(g.key("SME00001", "daily_2026_05_08")));
  assert.ok(!s.has(g.key("SME00002", "daily_2026_05_11")));
});

test("default guard: refuses over 10%, loads at or under", () => {
  assert.strictEqual(g.covered_refusal(0, 1000, false), null);
  assert.strictEqual(g.covered_refusal(100, 1000, false), null);
  assert.match(g.covered_refusal(101, 1000, false), /already covered/);
});

test("the four held-back folders (§7.16): refused by default, loaded when allowed", () => {
  for (const [covered, records] of [[418, 1134], [326, 3022], [385, 1180], [159, 1226]]) {
    assert.match(g.covered_refusal(covered, records, false), /already covered/);
    assert.strictEqual(g.covered_refusal(covered, records, true), null);
  }
});

test("allowed folders: still refused over 50% (a whole duplicate never gets through)", () => {
  assert.strictEqual(g.covered_refusal(500, 1000, true), null);
  assert.match(g.covered_refusal(501, 1000, true), /even with --allow-covered/);
  assert.match(g.covered_refusal(222223, 222717, true), /even with --allow-covered/); // SME20596 daily_2026_08_05
});
