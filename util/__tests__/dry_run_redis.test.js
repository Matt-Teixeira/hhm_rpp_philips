"use strict";
// The dry-run trace (Codex MRI round 5 P1-1, round 6 P1-1, round 7 P1-1 / P3-4): a skipped Redis write is recorded with its key and value
// LENGTHS only; the monitor checkpoint EVAL with its keys and argument lengths, nothing sent; a skipped Postgres write
// with its parameters' SHAPE only. The WHOLE trace file is checked. Runs in a temp folder (./dry_run_output).
const test = require("node:test");
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const MARK = "PROBEWORDzz";
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pmr-dry-")); // the trace file is chosen once per process

async function in_dry_run(fn) {
  const keep = { cwd: process.cwd(), dry: process.env.DRY_RUN, pgo: process.env.PGOPTIONS };
  const dir = DIR;
  process.chdir(dir);
  process.env.DRY_RUN = "1";
  try {
    await fn();
    const out = path.join(dir, "dry_run_output");
    return fs.readdirSync(out).map((f) => fs.readFileSync(path.join(out, f), "utf8")).join("");
  } finally {
    process.chdir(keep.cwd);
    if (keep.dry === undefined) delete process.env.DRY_RUN; else process.env.DRY_RUN = keep.dry;
    if (keep.pgo === undefined) delete process.env.PGOPTIONS; else process.env.PGOPTIONS = keep.pgo;
  }
}

test("DRY_RUN redis: SET and the checkpoint EVAL record keys and lengths, never values; nothing reaches the client; MULTI is refused", async () => {
  const sent = [];
  const trace = await in_dry_run(async () => {
    const { guardRedis } = require("../dry_run");
    const client = { set: async (...a) => sent.push(a), eval: async (...a) => sent.push(a), multi: () => sent.push("multi"), get: async () => "x" };
    const g = guardRedis(client);
    await g.set("SME00000.f.dat", `2026-12-09\t21:00:00\t${MARK}`);
    const r = await g.eval("local l = redis.call('GET', KEYS[1])", { keys: ["SME00000.f.dat", "SME00000.f.dat.pos"], arguments: [`old ${MARK}`, "", `line ${MARK}`, '{"pos":1}'] });
    assert.strictEqual(r, 1);
    assert.throws(() => g.multi(), /not allow-listed/);
  });
  assert.ok(!trace.includes(MARK), trace);
  assert.match(trace, /-- \[redis\] SET SME00000\.f\.dat <\d+ chars>/);
  assert.match(trace, /-- \[redis\] EVAL <script \d+ chars> keys SME00000\.f\.dat SME00000\.f\.dat\.pos args <\d+ chars> <0 chars> <\d+ chars> <9 chars>/);
  assert.deepStrictEqual(sent, []);
});

test("DRY_RUN postgres: a skipped write records its parameters' shape only (the monitor JSON, a log message)", async () => {
  const sent = [];
  const trace = await in_dry_run(async () => {
    const { guardPg, shape } = require("../dry_run");
    const db = { none: async (...a) => { sent.push(a); }, any: async (q) => { sent.push(q); return []; } };
    guardPg(db);
    await db.none("INSERT INTO mag.philips_mri_json(capture_time, system_id, monitoring_data) VALUES($1, $2, $3)",
      ["2026-12-28T00:00:00.000-05:00", "SME00000", { monitor_Spikes_ScanName: [{ host_date: "2026-12-09", scan_name: MARK }] }]);
    await db.none("UPDATE t SET m = $1", [Buffer.from(MARK), 3, null, [MARK]]);
    assert.deepStrictEqual(await db.any("SELECT 1"), []);
    assert.strictEqual(shape(["ab", 1, { a: MARK }]), "[<string 2>, <number>, <object 1 keys>]");
  });
  assert.ok(!trace.includes(MARK), trace);
  assert.match(trace, /-- \[pg\.none\] INSERT mag\.philips_mri_json \(~1 rows\)\n-- sql: <\d+ chars> values: \[<string 29>, <string 8>, <object 1 keys>\]\n\n/);
  assert.ok(!trace.includes("-- systems:"), "a statement's text or values never name systems (round 8 P1-1)");
  assert.match(trace, /values: \[<Buffer 11 bytes>, <number>, null, <array 1>\]/);
  assert.deepStrictEqual(sent, ["SELECT 1"], "only the read reached the database");
});

// Codex MRI round 7 P1-1: a statement already formatted with its values (the RMMU job's pgp.helpers.insert) has no
// parameter array; its text is not written. The header parity_check reads (operation, table, row estimate) stays.
test("DRY_RUN postgres: a preformatted bulk insert (pgp.helpers.insert) writes no SQL text; the parity header stays", async () => {
  const trace = await in_dry_run(async () => {
    const { guardPg } = require("../dry_run");
    const pgp = require("pg-promise")({ noWarnings: true });
    const cs = new pgp.helpers.ColumnSet(["system_id", "description"], { table: { table: "philips_mri_rmmu_magnet", schema: "mag" } });
    const sql = pgp.helpers.insert([{ system_id: "SME00001", description: `${MARK} one` }, { system_id: "SME00001", description: "two" }], cs);
    const db = { any: async () => { throw new Error("sent"); } };
    guardPg(db);
    await db.any(sql);
  });
  assert.ok(!trace.includes(MARK), trace);
  assert.match(trace, /-- \[pg\.any\] INSERT mag\.philips_mri_rmmu_magnet \(~2 rows\)\n-- sql: <\d+ chars>\n\n/);
  assert.ok(!trace.includes("-- systems:"));
});

// Codex MRI round 7 P3-4: a raw command's first argument is not always a key (EVAL's is the script)
test("DRY_RUN redis: a raw sendCommand records the name and argument lengths only", async () => {
  const sent = [];
  const trace = await in_dry_run(async () => {
    const { guardRedis } = require("../dry_run");
    const g = guardRedis({ sendCommand: async (a) => sent.push(a) });
    await g.sendCommand(["EVAL", `return '${MARK}'`, "0"]);
    await g.sendCommand(["SET", "SME00000.f.dat", `v ${MARK}`]);
  });
  assert.ok(!trace.includes(MARK), trace);
  assert.match(trace, /-- \[redis\] EVAL <\d+ chars> <1 chars>\n/);
  assert.deepStrictEqual(sent, []);
});

// Codex MRI round 8 P1-1: the systems line came from the statement text, so a device value shaped like a system id
// (a payload token) reached the trace and parity. Systems now come only from the job's own system list.
test("DRY_RUN systems: only note_systems writes them (ids of the form SME + 5 digits); a token in a payload is never a system", async () => {
  const PAYLOAD_ID = "SME00009";
  const trace = await in_dry_run(async () => {
    const { guardPg, note_systems } = require("../dry_run");
    const pgp = require("pg-promise")({ noWarnings: true });
    const db = { none: async () => { throw new Error("sent"); }, any: async () => { throw new Error("sent"); } };
    guardPg(db);
    note_systems(["SME00000", "SME00000", "x' OR 1=1", 7, `${MARK}`]);
    await db.none("INSERT INTO mag.philips_mri_json(capture_time, system_id, monitoring_data) VALUES($1, $2, $3)",
      ["2026-12-28T00:00:00.000-05:00", "SME00000", { monitor_Spikes_ScanName: [{ scan_name: PAYLOAD_ID }] }]);
    const cs = new pgp.helpers.ColumnSet(["system_id", "description"], { table: { table: "philips_mri_rmmu_magnet", schema: "mag" } });
    await db.any(pgp.helpers.insert([{ system_id: "SME00000", description: `seen on ${PAYLOAD_ID}` }], cs));
  });
  const { systems_of } = require("../dry_run");
  assert.ok(!trace.includes(PAYLOAD_ID), trace);
  assert.ok(!trace.includes(MARK), trace);
  assert.deepStrictEqual(trace.split("\n").filter((l) => /systems/.test(l)), ["-- run-systems v1: SME00000"]);
  assert.deepStrictEqual(systems_of(trace), ["SME00000"]);
  assert.deepStrictEqual(systems_of(`-- [pg.none] ${PAYLOAD_ID} INSERT\n-- sql: x ${PAYLOAD_ID}\n-- run-systems v1: SME00001 bad SME0000x\nINSERT ${PAYLOAD_ID}`), ["SME00001"]);
  // round 9 P3-2: a trace from before (its "-- systems:" lines came from SQL text and values) has no run list: null
  assert.strictEqual(systems_of(`-- [pg.none] INSERT t (~1 rows)\n-- systems: SME00000 ${PAYLOAD_ID}\n`), null);
  assert.deepStrictEqual(systems_of("-- run-systems v1:\n"), [], "a run with no systems is a list, not a missing one");
});

test("note_systems outside a dry run writes nothing", () => {
  const keep = process.env.DRY_RUN;
  delete process.env.DRY_RUN;
  try {
    const before = fs.existsSync(path.join(DIR, "dry_run_output")) ? fs.readdirSync(path.join(DIR, "dry_run_output")).map((f) => fs.readFileSync(path.join(DIR, "dry_run_output", f), "utf8")).join("") : "";
    require("../dry_run").note_systems(["SME00002"]);
    const after = fs.existsSync(path.join(DIR, "dry_run_output")) ? fs.readdirSync(path.join(DIR, "dry_run_output")).map((f) => fs.readFileSync(path.join(DIR, "dry_run_output", f), "utf8")).join("") : "";
    assert.strictEqual(after, before);
    assert.ok(!after.includes("SME00002"));
  } finally {
    if (keep !== undefined) process.env.DRY_RUN = keep;
  }
});

// Codex MRI round 9 P3-2: a key or path with a line break cannot start a record of its own in the trace
test("DRY_RUN trace: line breaks inside a key or a path are escaped; parity sees only the run list", async () => {
  const PAYLOAD_ID = "SME00008";
  const trace = await in_dry_run(async () => {
    const { guardRedis, note_systems } = require("../dry_run");
    note_systems(["SME00000"]);
    const g = guardRedis({ set: async () => {}, eval: async () => {} });
    const file = `x\n-- run-systems v1: ${PAYLOAD_ID}\r\n.dat\u2028-- run-systems v1: ${PAYLOAD_ID}`;
    await g.set(`SME00000.${file}`, "v");
    await g.eval("return 1", { keys: [`SME00000.${file}`, `SME00000.${file}.pos`], arguments: ["0", "0", "l", "{}"] });
  });
  const { systems_of } = require("../dry_run");
  assert.deepStrictEqual(systems_of(trace), ["SME00000"]);
  assert.ok(!trace.split("\n").some((l) => l.startsWith("-- run-systems v1: SME00008")), trace);
  assert.match(trace, /x\\n-- run-systems v1: SME00008\\r\\n\.dat\\u2028/);
});

// logcurrent and STT insert inside db.tx (Codex MRI round 1 P3.1). The dry run refused db.tx, so a smoke test on prod
// logged an error where the live run inserts (2026-12-30). The callback now runs against the guarded db.
test("DRY_RUN postgres: db.tx / db.task run the callback against the guarded db: writes recorded, reads pass, nothing sent", async () => {
  const sent = [];
  const trace = await in_dry_run(async () => {
    const { guardPg } = require("../dry_run");
    const db = { none: async (q) => { sent.push(q); }, any: async (q) => { sent.push(q); return [{ n: 1 }]; }, tx: async () => { throw new Error("real tx"); }, task: async () => { throw new Error("real task"); }, txIf: async () => {} };
    guardPg(db);
    const r = await db.tx(async (t) => {
      await t.none("INSERT INTO log.philips_mri_logcurrent(system_id, message) VALUES ('SME00000', 'x')");
      return t.any("SELECT 1");
    });
    assert.deepStrictEqual(r, [{ n: 1 }]);
    assert.strictEqual(await db.task("tag", async (t) => t.none("UPDATE t SET a = 1")), null);
    await assert.rejects(() => db.tx(async () => { throw new Error("inner"); }), /inner/);
    assert.throws(() => db.txIf(async () => {}), /not supported/);
  });
  assert.deepStrictEqual(sent, ["SELECT 1"], "only the read reached the database");
  assert.match(trace, /-- \[pg\.none\] INSERT log\.philips_mri_logcurrent/);
  assert.match(trace, /-- \[pg\.none\] UPDATE t/);
});
