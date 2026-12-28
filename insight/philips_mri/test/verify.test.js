"use strict";
const test = require("node:test");
const assert = require("node:assert");
const V = require("../verify");
const { args } = require("../cli");

const cell = (n, max = null) => ({ n, max });

test("compare: equal cells pass; a changed count, a changed maximum, a missing and an extra cell are each reported", () => {
  const want = new Map([["S|2026-12-28|pmr.scan|", cell(5)], ["S|2026-12-28|pmr.gradient_temp|hotspot", cell(10, 41.5)],
    ["S|2026-12-28|pmr.trace|I|recon", cell(1000)]]);
  const same = new Map([...want].map(([k, v]) => [k, { ...v }]));
  same.set("S|2026-12-28|pmr.error|scu|other", cell(7)); // not comparable: ignored
  assert.deepStrictEqual(V.compare(same, want).diffs, []);
  const probes = [
    (m) => m.set("S|2026-12-28|pmr.scan|", cell(4)),
    (m) => m.set("S|2026-12-28|pmr.gradient_temp|hotspot", cell(10, 41.4)),
    (m) => m.delete("S|2026-12-28|pmr.trace|I|recon"),
    (m) => m.set("S|2026-12-28|pmr.image|", cell(1)),
    (m) => m.set("S|2026-12-29|pmr.trace|S|other", cell(3)),
  ];
  for (const p of probes) {
    const got = new Map([...same].map(([k, v]) => [k, { ...v }]));
    p(got);
    assert.strictEqual(V.compare(got, want).diffs.length, 1, p.toString());
  }
});

test("identity: severity rows + E / W / F skips = the source's E / W / F rows, per group; a missing group is reported", () => {
  const sk = (o = {}) => ({ continuation: 1, dump: 2, ignore: 3, console: 0, spectrometer_dump: 1, ...o });
  const caps = [{ system_id: "S", capture_datetime: "g1", skipped: sk() }, { system_id: "T", capture_datetime: "g2", skipped: sk({ ignore: 0 }) }];
  const sev = new Map([["S|g1", 10], ["T|g2", 4]]);
  assert.deepStrictEqual(V.identity(caps, sev, new Map([["S|g1", 17], ["T|g2", 8]])).diffs, []);
  assert.strictEqual(V.identity(caps, sev, new Map([["S|g1", 18], ["T|g2", 8]])).diffs.length, 1, "a lost row");
  assert.strictEqual(V.identity(caps, sev, new Map([["S|g1", 17], ["T|g2", 8], ["U|g3", 2]])).diffs.length, 1, "a group never read");
});

test("the independent SQL uses no rules / mask / extract wording beyond the window and the subsystem list", () => {
  const src = require("fs").readFileSync(require.resolve("../verify"), "utf8");
  assert.doesNotMatch(src, /require\("\.\/(rules|mask)"\)/);
  assert.match(src, /require\("\.\/extract"\)/, "only HISTORY_START / PART_END");
  assert.deepStrictEqual(V.NAMED.map(([m, d]) => `${m}:${d}`), ["pmr.scan:", "pmr.scan_aborted:", "pmr.image:", "pmr.gradient_temp:hotspot",
    "pmr.gradient_load:max", "pmr.coil:receivers_not_warmed_up", "pmr.physio:battery_low", "pmr.hw:fek_powered_down"]);
});

test("cli args", () => {
  const now = new Date("2026-12-28T15:00:00Z");
  assert.deepStrictEqual(args([], now), { cmd: "dry-run", apply: false, system: null, batches: null, from: "2026-12-28T13:00:00.000Z", to: "2026-12-28T15:00:00.000Z" });
  assert.strictEqual(args(["--apply"], now).cmd, "apply");
  assert.throws(() => args(["--apply", "--from", "2026-12-01"], now), /watermark/);
  assert.throws(() => args(["verify"], now), /--from, --to/);
  assert.throws(() => args(["--dry-run", "--apply"], now), /exclude/);
  assert.throws(() => args(["--system", "sme1; drop"], now), /system id/);
  assert.throws(() => args(["--from", "2026-12-02", "--to", "2026-12-01"], now), /before/);
  assert.throws(() => args(["reconcile", "--system", "SME1"], now), /only --apply/);
});
