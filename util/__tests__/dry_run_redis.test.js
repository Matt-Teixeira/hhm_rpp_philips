"use strict";
// Codex MRI round 5 P1-1 (the dry-run trace): a skipped Redis write is recorded with its key and value LENGTHS only;
// MULTI is recorded and sends nothing. Runs in a temp folder (the trace goes to ./dry_run_output).
const test = require("node:test");
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

test("DRY_RUN redis: SET and MULTI record keys and lengths, never values; nothing reaches the client", async () => {
  const MARK = "PROBEWORDzz";
  const keep = { cwd: process.cwd(), dry: process.env.DRY_RUN };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmr-dry-"));
  process.chdir(dir);
  process.env.DRY_RUN = "1";
  const sent = [];
  try {
    const { guardRedis } = require("../dry_run");
    const client = { set: async (...a) => sent.push(a), multi: () => { throw new Error("real multi"); }, get: async () => "x" };
    const g = guardRedis(client);
    await g.set("SME00000.f.dat", `2026-12-09\t21:00:00\t${MARK}`);
    await g.multi().set("SME00000.f.dat", `line ${MARK}`).set("SME00000.f.dat.pos", '{"pos":1}').del("SME00000.g.dat.pos").exec();
    const files = fs.readdirSync(path.join(dir, "dry_run_output"));
    const trace = files.map((f) => fs.readFileSync(path.join(dir, "dry_run_output", f), "utf8")).join("");
    assert.ok(!trace.includes(MARK), trace);
    assert.match(trace, /-- \[redis\] SET SME00000\.f\.dat <\d+ chars>/);
    assert.match(trace, /-- \[redis\] DEL SME00000\.g\.dat\.pos\n/);
    assert.deepStrictEqual(sent, []);
  } finally {
    process.chdir(keep.cwd);
    if (keep.dry === undefined) delete process.env.DRY_RUN; else process.env.DRY_RUN = keep.dry;
  }
});
