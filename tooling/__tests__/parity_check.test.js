"use strict";
// tooling/parity_check.js counts prod rows only for the systems a dry run's run-systems record lists (Codex MRI round 8
// P1-1, round 9 P3-2). Run in a child process with dotenv, the pool and the dry-run installer stubbed: no database is
// opened; queries are captured.
const test = require("node:test");
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const root = path.join(__dirname, "..", "..");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmr-parity-"));
const pre = path.join(dir, "pre.js");
fs.writeFileSync(pre, `
const path = require("path");
const root = ${JSON.stringify(root)};
const put = (rel, exports) => { const id = require.resolve(path.join(root, rel)); require.cache[id] = { id, filename: id, loaded: true, exports }; };
put("node_modules/dotenv", { config: () => ({}) });
put("utils/db/pg-pool.js", { one: async (q, v) => { console.log("QUERY " + JSON.stringify(v[3])); return { n: 0 }; } });
const dr = require(path.join(root, "util/dry_run.js"));
dr.install = () => {};
`);
const run = (text) => {
  const f = path.join(dir, `t${Math.random().toString(36).slice(2)}.sql`);
  fs.writeFileSync(f, text);
  return spawnSync("node", ["-r", pre, path.join(root, "tooling/parity_check.js"), f, "2026-12-01T00:00:00Z"], { encoding: "utf8", cwd: dir });
};

test("parity: only the run-systems record's ids reach the query", () => {
  const r = run("-- run-systems v1: SME00000\n-- [pg.none] INSERT mag.philips_mri_json (~1 rows)\n-- sql: <9 chars> values: [SME00009]\n-- systems: SME00007\n");
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(r.stdout.split("\n").filter((l) => l.startsWith("QUERY")), ['QUERY ["SME00000"]']);
});

test("parity: a trace without a run-systems record (written before round 9) is refused, nothing queried", () => {
  const r = run("-- [pg.none] INSERT mag.philips_mri_json (~1 rows)\n-- systems: SME00000 SME00009\n");
  assert.strictEqual(r.status, 2);
  assert.match(r.stderr, /no run-systems record/);
  assert.ok(!r.stdout.includes("QUERY"));
});
