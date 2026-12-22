"use strict";
// node --test insight/philips_cv/test/   (no DB needed)
// CV-5 (PLAN-PHILIPS-CV-INSIGHTS.md §10): the vendored wrapper, the kill switch and DRY_RUN, run_stage (lock
// order, steps, reconcile due), the run_log summaries, the reconciliation row, the extract core's bounds, the
// derive watermark, the rolled-back rehearsal, PHI in logs and job state, and the root index.js hook.
// Modelled on hhm_rpp_ge insight/mri/test/stage.test.js.
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("module");
const stage = require("../stage");
const load = require("../load");
const derive = require("../derive");
// NOT required at the top: ../index (checked to load nothing when off) and ../../stage_wrapper.
const WRAPPER = path.join(__dirname, "..", "..", "stage_wrapper.js");
const CV_INDEX = path.join(__dirname, "..", "index.js");
const ROOT_INDEX = path.join(__dirname, "..", "..", "..", "index.js");

// ---------------------------------------------------------------- vendored wrapper (Q49)

test("insight/stage_wrapper.js is hhm_rpp_ge's insight/stage_wrapper.js, byte-identical (GE 1a659ef, unchanged at dfd5dea)", () => {
  const sha = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
  const mine = sha(WRAPPER);
  assert.strictEqual(mine, "148e8487d9a0477c69a7a985a1d0954c7d607c180b19750a6dbb42b51c56d5e1");
  const ge = path.join(os.homedir(), "hep3/hhm_rpp_ge/insight/stage_wrapper.js");
  if (fs.existsSync(ge)) assert.strictEqual(mine, sha(ge), "hhm_rpp_ge changed its stage_wrapper.js: re-vendor (reviewed) and update the checksum");
});

test("isolation: the wrapper loads only ./db and crypto; the caller loads only the wrapper, ./stage, ./safe_error and util/dry_run", () => {
  const req = (f) => [...fs.readFileSync(f, "utf8").matchAll(/require\(\s*["'`]([^"'`]+)["'`]\s*\)/g)].map((m) => m[1]).sort();
  assert.deepStrictEqual(req(WRAPPER), ["./db", "crypto"]);
  assert.deepStrictEqual(req(CV_INDEX), ["../../util/dry_run", "../stage_wrapper", "./safe_error", "./stage"]);
  assert.deepStrictEqual(req(path.join(__dirname, "..", "safe_error.js")), [], "safe_error has no dependency");
});

// ---------------------------------------------------------------- fakes

function fakeDb({ got = true, unlockThrows = false } = {}) {
  const calls = [];
  const sco = {
    one: async (q, p) => {
      if (/pg_try_advisory_lock/.test(q)) { calls.push(`lock:${p[0]}`); return { got }; }
      if (/pg_advisory_unlock/.test(q)) { calls.push(`unlock:${p[0]}`); if (unlockThrows) throw new Error("connection lost"); return { ok: true }; }
      throw new Error(`unexpected query ${q}`);
    },
    done: (kill) => { calls.push(kill ? "kill" : "release"); if (sco.onKill && kill) sco.onKill(); },
  };
  const db = { connect: async () => sco, $pool: { end: async () => { calls.push("end"); } } };
  return { db, calls, sco };
}

function fakeStage({ preflight = async () => ({}), result = null, throws = null } = {}) {
  const calls = [];
  return {
    calls, LOCK_KEY: "insight_philips_cv", stage_preflight: preflight, summarize: stage.summarize, step_warnings: stage.step_warnings,
    run_stage: async (conn, opts) => { calls.push(opts); if (throws) throw throws; return result; },
  };
}

const extractResult = (over = {}) => ({ watermark_before: 100, watermark: 120, behind_groups: 0, behind_rows: 0, systems: ["SME00001"],
  stats: { ...load.new_stats("apply"), groups: 1, rows: 20, batches: 1, facts_inserted: 3, days_rebuilt: 1, days_pending: 1, meta: { rows: 5, inserted: 0, skipped: {} } }, ...over });
const deriveResult = (over = {}) => ({ stats: { full: false, extract_watermark: "120", systems: 1, daily: [{ system_id: "SME00001", scope: 1, deleted: 2, inserted: 3 }],
  codes: { codes: 10, reviewed: 4, other: 1 } }, pending_after: {}, ...over });
const WM = (e, d) => ({ philips_cv_extract: e, philips_cv_derive: d });
const okResult = () => ({ today: "2026-12-06", ok: true, failed: null, error: null, watermarks: WM(120, 120), watermarks_equal: true,
  steps: { extract: { ...extractResult(), ms: 5 }, derive: { ...deriveResult(), ms: 4 } } });

function logger({ throws = false } = {}) {
  const events = [];
  const add = async (type, run_log, func, tag, note, err) => { events.push({ type, func, tag, note, err }); if (throws) throw new Error("logger broke"); };
  return { events, add };
}

async function withEnv(vars, fn) {
  const old = {};
  for (const [k, v] of Object.entries(vars)) { old[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}
const on = (fn) => withEnv({ INSIGHT_PHILIPS_CV_ENABLED: "true", DRY_RUN: undefined }, fn);
const RUN_LOG = { run_id: "6f1c0d3e-6a51-4f43-9a52-0d1b5c7e2a10", log_events: [] };
const steps_of = (l) => l.events.map((e) => `${e.type}:${e.note.step}`);

// ---------------------------------------------------------------- switch, DRY_RUN (Q48)

test("insight/philips_cv/index.js has no top-level require, and off loads not even the wrapper", async () => {
  const src = fs.readFileSync(CV_INDEX, "utf8");
  assert.ok(!/require\(/.test(src.split("async function run_philips_cv_insight")[0].replace(/const dry_run = .*\n/, "")), "no top-level require");
  assert.strictEqual(require.cache[WRAPPER], undefined, "nothing loaded the wrapper yet");
  const { run_philips_cv_insight } = require("../index");
  await withEnv({ INSIGHT_PHILIPS_CV_ENABLED: undefined }, () => run_philips_cv_insight(RUN_LOG, logger().add));
  assert.strictEqual(require.cache[WRAPPER], undefined, "off: the wrapper is not loaded");
});

test("kill switch: off unless exactly INSIGHT_PHILIPS_CV_ENABLED=true (GE's switches don't turn it on); off connects to nothing and logs nothing", async () => {
  const { run_philips_cv_insight } = require("../index");
  for (const v of [undefined, "", "false", "TRUE", "True", "1", "yes", " true", "true "]) {
    const l = logger();
    let connected = false;
    const r = await withEnv({ INSIGHT_PHILIPS_CV_ENABLED: v, INSIGHT_ENABLED: "true", INSIGHT_CV_ENABLED: "true", INSIGHT_MRI_ENABLED: "true" },
      () => run_philips_cv_insight(RUN_LOG, l.add, { connect: () => { connected = true; throw new Error("must not connect"); } }));
    assert.deepStrictEqual(r, { skipped: "disabled" }, String(v));
    assert.strictEqual(connected, false);
    assert.deepStrictEqual(l.events, []);
  }
});

test("DRY_RUN: on but a dry run (every value util/dry_run accepts) -> nothing: no wrapper, no connection, no event (plan §10.1)", async () => {
  const { run_philips_cv_insight } = require("../index");
  const { isDryRun } = require("../../../util/dry_run");
  for (const v of ["1", "true", "yes", "TRUE", "Yes"]) {
    const l = logger();
    let connected = false;
    const r = await withEnv({ INSIGHT_PHILIPS_CV_ENABLED: "true", DRY_RUN: v },
      () => run_philips_cv_insight(RUN_LOG, l.add, { connect: () => { connected = true; throw new Error("must not connect"); } }));
    assert.strictEqual(await withEnv({ DRY_RUN: v }, async () => isDryRun()), true, v);
    assert.deepStrictEqual(r, { skipped: "dry_run" }, v);
    assert.strictEqual(connected, false);
    assert.deepStrictEqual(l.events, []);
  }
  // not a dry run: the stage runs
  for (const v of [undefined, "", "0", "no"]) {
    const s = fakeStage({ result: okResult() });
    await withEnv({ INSIGHT_PHILIPS_CV_ENABLED: "true", DRY_RUN: v }, () => run_philips_cv_insight(RUN_LOG, logger().add, { connect: () => fakeDb().db, stage: s }));
    assert.strictEqual(s.calls.length, 1, String(v));
  }
});

test("in a fresh process, run_philips_cv_insight with the switch off loads no module at all and logs nothing", () => {
  const { spawnSync } = require("child_process");
  const script = `
    const Module = require("module");
    const orig = Module._load;
    const idx = require(${JSON.stringify(CV_INDEX)});
    const loaded = [];
    Module._load = function (req, ...rest) { loaded.push(req); return orig.call(this, req, ...rest); };
    const events = [];
    idx.run_philips_cv_insight({ log_events: [] }, async (...a) => events.push(a)).then((r) => {
      process.stdout.write(JSON.stringify({ r, loaded, events: events.length }));
    });`;
  const env = { ...process.env, INSIGHT_PHILIPS_CV_ENABLED: "" };
  const out = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", env });
  assert.strictEqual(out.status, 0, out.stderr);
  assert.deepStrictEqual(JSON.parse(out.stdout), { r: { skipped: "disabled" }, loaded: [], events: 0 });
});

// ---------------------------------------------------------------- through the vendored wrapper

test("on: the insight_philips_cv lock for the whole stage, an event per step and a summary, unlock and pool closed", async () => {
  const { run_philips_cv_insight, FUNC, APP_NAME } = require("../index");
  const d = fakeDb();
  const s = fakeStage({ result: okResult() });
  const l = logger();
  let mode = null;
  let opts = null;
  const r = await on(() => run_philips_cv_insight(RUN_LOG, l.add, { connect: (m, o) => { mode = m; opts = o; return d.db; }, stage: s }));
  assert.strictEqual(mode, "writer");
  assert.strictEqual(opts.applicationName, "insight_philips_cv_stage");
  assert.deepStrictEqual([FUNC, APP_NAME], ["run_philips_cv_insight", "insight_philips_cv_stage"]);
  assert.deepStrictEqual(d.calls, ["lock:insight_philips_cv", "unlock:insight_philips_cv", "release", "end"]);
  assert.strictEqual(s.calls[0].run_id, RUN_LOG.run_id, "job_state.last_run_id = the PHILIPS_CV run's id");
  assert.deepStrictEqual(Object.keys(s.calls[0]), ["now", "run_id"]);
  assert.deepStrictEqual(steps_of(l), ["INFO:extract", "INFO:derive", "INFO:summary"]);
  assert.ok(l.events.every((e) => e.func === "run_philips_cv_insight" && e.tag === "DETAILS"));
  assert.deepStrictEqual(l.events[2].note.watermarks, WM(120, 120));
  assert.deepStrictEqual(r, { ok: true, failed: null, watermarks: WM(120, 120), watermarks_equal: true });
});

test("the backfill tool's lock busy: no step, a WARN summary with failed = backfill_lock (never a clean INFO)", async () => {
  const { run_philips_cv_insight } = require("../index");
  const res = { today: "2026-12-06", steps: {}, ok: false, failed: "backfill_lock", error: new Error("busy"), watermarks: null, watermarks_equal: false };
  const l = logger();
  const r = await on(() => run_philips_cv_insight(RUN_LOG, l.add, { connect: () => fakeDb().db, stage: fakeStage({ result: res }) }));
  assert.deepStrictEqual(steps_of(l), ["WARN:summary"]);
  assert.strictEqual(l.events[0].note.failed, "backfill_lock");
  assert.strictEqual(r.ok, false);
});

test("warnings: a backlog, a reconcile difference, frozen touches, pending left, a slow derive -> WARN events carrying them", async () => {
  const { run_philips_cv_insight } = require("../index");
  const res = okResult();
  res.steps = {
    reconcile: { groups: 2021, differ: 3, repaired: 2, left: 1, done_on: "2026-12-05", ms: 26000 },
    extract: { ...extractResult({ behind_groups: 4, behind_rows: 80000 }), ms: 5 },
    derive: { ...deriveResult({ pending_after: { SME00002: ["2026-12-05"] } }), ms: 31000 },
  };
  res.steps.extract.stats.frozen_touches = 2;
  res.watermarks_equal = false;
  const l = logger();
  await on(() => run_philips_cv_insight(RUN_LOG, l.add, { connect: () => fakeDb().db, stage: fakeStage({ result: res }) }));
  assert.deepStrictEqual(steps_of(l), ["WARN:reconcile", "WARN:extract", "WARN:derive", "WARN:summary"]);
  assert.deepStrictEqual(l.events[0].note.warnings, ["reconciliation: 3 groups differed from their exports row (2 re-read, 1 left for the next run)"]);
  assert.deepStrictEqual(l.events[1].note.warnings, ["extract is 4 groups / 80000 rows behind (one batch per run; the next runs catch up)", "2 touches of frozen days (counted, not applied)"]);
  assert.strictEqual(l.events[2].note.warnings.length, 2);
  assert.match(l.events[2].note.warnings[1], /derive took 31000 ms/);
});

test("lock held / preflight refused / a failed step / never rejects", async () => {
  const { run_philips_cv_insight } = require("../index");
  // the primary lock held: INFO skip
  let d = fakeDb({ got: false });
  let s = fakeStage({ result: okResult() });
  let l = logger();
  assert.deepStrictEqual(await on(() => run_philips_cv_insight(RUN_LOG, l.add, { connect: () => d.db, stage: s })), { skipped: "lock" });
  assert.deepStrictEqual(d.calls, ["lock:insight_philips_cv", "release", "end"]);
  assert.deepStrictEqual(steps_of(l), ["INFO:lock"]);
  // preflight (no extract watermark): WARN and skip
  d = fakeDb();
  s = fakeStage({ preflight: async () => { throw new Error("no philips_cv_extract watermark: run the first `cli.js --apply` (runbook steps 8-10) first"); } });
  l = logger();
  const r = await on(() => run_philips_cv_insight(RUN_LOG, l.add, { connect: () => d.db, stage: s }));
  assert.strictEqual(r.skipped, "preflight");
  assert.strictEqual(s.calls.length, 0);
  assert.deepStrictEqual(steps_of(l), ["WARN:preflight"]);
  // a failed step: ERROR + WARN summary
  const res = okResult();
  res.steps = { extract: { error: "canceling statement due to statement timeout", ms: 120000 } };
  Object.assign(res, { ok: false, failed: "extract", error: new Error("canceling statement due to statement timeout"), watermarks_equal: false });
  l = logger();
  await on(() => run_philips_cv_insight(RUN_LOG, l.add, { connect: () => fakeDb().db, stage: fakeStage({ result: res }) }));
  assert.deepStrictEqual(steps_of(l), ["ERROR:extract", "WARN:summary"]);
  // never rejects: no login, a throwing stage + unlock, a throwing logger, a missing wrapper
  l = logger();
  let x = await on(() => run_philips_cv_insight(RUN_LOG, l.add, { connect: () => { throw new Error("INSIGHT_PG_USER / INSIGHT_PG_PW not set"); }, stage: fakeStage() }));
  assert.match(x.error, /INSIGHT_PG_USER/);
  d = fakeDb({ unlockThrows: true });
  x = await on(() => run_philips_cv_insight(RUN_LOG, logger().add, { connect: () => d.db, stage: fakeStage({ throws: new Error("connection terminated") }) }));
  assert.match(x.error, /connection terminated/);
  x = await on(() => run_philips_cv_insight(RUN_LOG, logger({ throws: true }).add, { connect: () => fakeDb().db, stage: fakeStage({ result: okResult() }) }));
  assert.strictEqual(x.ok, true);
  const broken = { get run_insight_stage() { throw new Error("Cannot find module '../stage_wrapper'"); } };
  l = logger();
  x = await on(() => run_philips_cv_insight(RUN_LOG, l.add, { wrapper: broken }));
  assert.match(x.error, /Cannot find module/);
  assert.deepStrictEqual(l.events.map((e) => [e.type, e.func, e.tag, e.note.step]), [["ERROR", "run_philips_cv_insight", "CATCH", "stage"]]);
  x = await on(() => run_philips_cv_insight(RUN_LOG, logger({ throws: true }).add, { wrapper: broken }));
  assert.match(x.error, /Cannot find module/);
});

test("deadline: a stage past it is abandoned: ERROR, connection killed, pool closed, nothing logged after", async () => {
  const { run_philips_cv_insight } = require("../index");
  const d = fakeDb();
  let rejectStage;
  const s = fakeStage();
  s.run_stage = () => new Promise((_, rej) => { rejectStage = rej; });
  d.sco.onKill = () => rejectStage(new Error("Connection terminated"));
  const l = logger();
  const r = await on(() => run_philips_cv_insight(RUN_LOG, l.add, { connect: () => d.db, stage: s, deadline_ms: 60 }));
  assert.deepStrictEqual(r, { error: "deadline" });
  assert.deepStrictEqual(d.calls, ["lock:insight_philips_cv", "kill", "end"]);
  assert.deepStrictEqual(steps_of(l), ["ERROR:deadline"]);
  assert.match(l.events[0].err.message, /^Philips CV insight stage exceeded 60 ms/);
  await new Promise((res) => setTimeout(res, 20));
  assert.strictEqual(l.events.length, 1);
});

// ---------------------------------------------------------------- run_stage (§10.3, §10.4)

// A connection for run_stage: the backfill lock, the reconcile row and the state reads.
function stageConn({ backfill = true, reconcile_row = null, wm = [120, 120], pending = {}, codes = false } = {}) {
  const calls = [];
  const conn = {
    calls,
    one: async (q, p) => {
      if (/pg_try_advisory_lock/.test(q)) { calls.push(`lock:${p[0]}`); return { got: backfill }; }
      if (/pg_advisory_unlock/.test(q)) { calls.push(`unlock:${p[0]}`); return { ok: true }; }
      throw new Error(`unexpected one ${q}`);
    },
    any: async (q) => {
      if (/job_name = ANY/.test(q)) return [{ job_name: "philips_cv_extract", w: String(wm[0]) }, { job_name: "philips_cv_derive", w: String(wm[1]) }];
      throw new Error(`unexpected any ${q}`);
    },
    oneOrNone: async (q, p) => {
      if (/last_run_stats -> 'pending'/.test(q)) return { p: pending };
      if (/codes_pending/.test(q)) return { c: codes };
      if (p && p[0] === load.RECONCILE_JOB) return reconcile_row;
      throw new Error(`unexpected oneOrNone ${q}`);
    },
  };
  return conn;
}
function recSteps({ fail = null } = {}) {
  const order = [];
  const mk = (name, result) => async (c, o) => { order.push({ name, o }); if (fail === name) throw new Error(`${name} failed`); return result; };
  return { order, steps: { reconcile: mk("reconcile", { groups: 2021, differ: 0, repaired: 0, left: 0, done_on: "2026-12-06" }), extract: mk("extract", extractResult()), derive: mk("derive", deriveResult()) } };
}
const NOW = new Date("2026-12-06T00:18:30Z");

test("run_stage: the backfill lock before any step; reconcile only when due (first run of the UTC date), then extract -> derive; unlocked", async () => {
  // no reconcile row: due
  let c = stageConn();
  let f = recSteps();
  let r = await stage.run_stage(c, { now: NOW, run_id: "r1", steps: f.steps });
  assert.deepStrictEqual(f.order.map((x) => x.name), ["reconcile", "extract", "derive"]);
  assert.deepStrictEqual(c.calls, ["lock:philips_cv_backfill", "unlock:philips_cv_backfill"]);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.today, "2026-12-06");
  assert.strictEqual(r.watermarks_equal, true);
  assert.strictEqual(f.order[0].o.now, NOW);
  assert.strictEqual(f.order[1].o.run_id, "r1");
  // done today: not due
  c = stageConn({ reconcile_row: { last_run_status: "ok", last_run_stats: { done_on: "2026-12-06" } } });
  f = recSteps();
  await stage.run_stage(c, { now: NOW, steps: f.steps });
  assert.deepStrictEqual(f.order.map((x) => x.name), ["extract", "derive"]);
  // done yesterday, or a run today that left groups: due
  for (const row of [{ last_run_stats: { done_on: "2026-12-05" } }, { last_run_stats: { done_on: "2026-12-05", left: 3 } }, { last_run_stats: {} }]) {
    f = recSteps();
    await stage.run_stage(stageConn({ reconcile_row: row }), { now: NOW, steps: f.steps });
    assert.strictEqual(f.order[0].name, "reconcile", JSON.stringify(row));
  }
  // force / off
  f = recSteps();
  await stage.run_stage(stageConn({ reconcile_row: { last_run_stats: { done_on: "2026-12-06" } } }), { now: NOW, reconcile: "force", steps: f.steps });
  assert.strictEqual(f.order[0].name, "reconcile");
  f = recSteps();
  await stage.run_stage(stageConn(), { now: NOW, reconcile: "off", steps: f.steps });
  assert.deepStrictEqual(f.order.map((x) => x.name), ["extract", "derive"]);
});

test("run_stage: the backfill tool holds its lock -> no step, no unlock of a lock not held; a failed step stops the rest and still unlocks", async () => {
  let c = stageConn({ backfill: false });
  let f = recSteps();
  let r = await stage.run_stage(c, { now: NOW, steps: f.steps });
  assert.deepStrictEqual(f.order, []);
  assert.deepStrictEqual(c.calls, ["lock:philips_cv_backfill"]);
  assert.deepStrictEqual([r.ok, r.failed, r.watermarks_equal], [false, "backfill_lock", false]);
  for (const fail of ["reconcile", "extract", "derive"]) {
    c = stageConn();
    f = recSteps({ fail });
    r = await stage.run_stage(c, { now: NOW, steps: f.steps });
    assert.strictEqual(f.order[f.order.length - 1].name, fail, "nothing after the failed step");
    assert.deepStrictEqual([r.ok, r.failed, r.watermarks_equal], [false, fail, false]);
    assert.strictEqual(r.steps[fail].error, `${fail} failed`);
    assert.deepStrictEqual(c.calls, ["lock:philips_cv_backfill", "unlock:philips_cv_backfill"]);
  }
  // locked: the caller holds it (the rehearsal): no lock query at all
  c = stageConn();
  r = await stage.run_stage(c, { now: NOW, locked: true, steps: recSteps().steps });
  assert.deepStrictEqual(c.calls, []);
  assert.strictEqual(r.ok, true);
});

test("watermarks_equal (Q52): extract = derive watermark AND nothing pending AND codes paid AND the run ok", async () => {
  const cases = [[{}, true], [{ wm: [120, 100] }, false], [{ pending: { SME00002: ["2026-12-05"] } }, false], [{ codes: true }, false], [{ wm: [120, 0] }, false]];
  for (const [o, want] of cases) {
    const r = await stage.run_stage(stageConn(o), { now: NOW, reconcile: "off", steps: recSteps().steps });
    assert.strictEqual(r.watermarks_equal, want, JSON.stringify(o));
  }
  assert.strictEqual(stage.state_equal({ watermarks: WM(null, null), pending: [], codes_owed: false }), false);
});

test("stage_preflight: the apply preflight, then an extract watermark (the stage never bootstraps history)", async () => {
  const saved = { pre: load.preflight, job: load.read_job };
  try {
    load.preflight = async () => ({ user: "insight_writer", schema_version: 10 });
    load.read_job = async () => null;
    await assert.rejects(stage.stage_preflight({}), /no philips_cv_extract watermark/);
    load.read_job = async () => ({ watermark_id: "5" });
    assert.deepStrictEqual(await stage.stage_preflight({}), { user: "insight_writer", schema_version: 10 });
    load.preflight = async () => { throw new Error("insight schema version 9 < 10: apply migration 010 first"); };
    await assert.rejects(stage.stage_preflight({}), /schema version 9/);
  } finally { Object.assign(load, { preflight: saved.pre, read_job: saved.job }); }
});

test("STEPS: the real cores, one batch each", async () => {
  const saved = { r: load.reconcile_step, e: load.extract_step, d: derive.derive_step };
  const seen = [];
  try {
    load.reconcile_step = async (c, o) => { seen.push(["reconcile", o.max_batches]); return {}; };
    load.extract_step = async (c, o) => { seen.push(["extract", o.max_batches]); return {}; };
    derive.derive_step = async (c, o) => { seen.push(["derive", o.run_id]); return {}; };
    await stage.STEPS.reconcile(null, { run_id: "x" });
    await stage.STEPS.extract(null, { run_id: "x" });
    await stage.STEPS.derive(null, { run_id: "x" });
  } finally { Object.assign(load, { reconcile_step: saved.r, extract_step: saved.e }); derive.derive_step = saved.d; }
  assert.deepStrictEqual(seen, [["reconcile", 1], ["extract", 1], ["derive", "x"]]);
});

// ---------------------------------------------------------------- the extract core and reconciliation

test("plan_batches: one batch leaves the rest counted (groups, rows); final_watermark moves to the top only with no candidate", () => {
  const listed = [{ system_id: "A", g: "g1", min_id: "101", max_id: "110" }, { system_id: "B", g: "g2", min_id: "111", max_id: "200" }, { system_id: "C", g: "g3", min_id: "201", max_id: "205" }];
  const totals = new Map([["A|g1", { n: 10, max_id: 110 }], ["B|g2", { n: 90, max_id: 200 }], ["C|g3", { n: 5, max_id: 205 }]]);
  const p = load.plan_batches(listed, totals, new Map(), 100, { batch_rows: 50, max_batches: 1 });
  assert.deepStrictEqual([p.batches.length, p.batches[0].groups.length, p.left_groups, p.left_rows, p.batches[0].watermark], [1, 1, 2, 95, 110]);
  // every listed group already accounted for: no candidate, the watermark moves to the top listed id
  const exp = new Map([["A|g1", { rows_read: 10, max_id: 110 }], ["B|g2", { rows_read: 90, max_id: 200 }], ["C|g3", { rows_read: 5, max_id: 205 }]]);
  const q = load.plan_batches(listed, totals, exp, 100, { max_batches: 1 });
  assert.deepStrictEqual([q.batches.length, q.candidates, q.left_groups], [0, 0, 0]);
  assert.strictEqual(load.final_watermark(q, 100, 100), 205);
  assert.strictEqual(load.final_watermark(q, 100, 100, { system: "A" }), 100, "a one-system run never moves it");
  assert.strictEqual(load.final_watermark(q, 100, 100, { override: true }), 100, "a reconciliation re-read never moves it");
  assert.strictEqual(load.final_watermark(p, 100, 110), 110, "with candidates: the last batch's watermark");
  assert.strictEqual(load.final_watermark({ batches: [], candidates: 0, top: 90 }, 100, 100), 100, "never backwards");
});

test("reconcile_step: done for the UTC date only when nothing is left; a partial repair stays due; a failure keeps the last done date", async () => {
  const writes = [];
  const conn = (row) => ({
    oneOrNone: async () => row,
    tx: async (cb) => cb({ none: async (q, p) => writes.push({ status: p[3], stats: JSON.parse(p[4]) }) }),
  });
  const differ = [{ system_id: "A", g: "g1", min_id: "5" }, { system_id: "B", g: "g2", min_id: "6" }];
  // nothing differs: done today, no re-read
  let applied = 0;
  let r = await load.reconcile_step(conn(null), { run_id: "r", now: NOW, plan_fn: async () => ({ groups: 2021, differ: [] }), apply_fn: async () => { applied++; } });
  assert.deepStrictEqual([r.done_on, r.left, applied], ["2026-12-06", 0, 0]);
  assert.deepStrictEqual(writes.pop(), { status: "ok", stats: { done_on: "2026-12-06", groups: 2021, differ: 0, repaired: 0, left: 0 } });
  // two differ, one batch repairs one: left 1, not done (yesterday's date kept), due again
  let opts = null;
  const prev = { last_run_status: "ok", last_run_stats: { done_on: "2026-12-05" } };
  r = await load.reconcile_step(conn(prev), { run_id: "r", now: NOW, max_batches: 1, plan_fn: async () => ({ groups: 2021, differ }),
    apply_fn: async (c, o) => { opts = o; return { behind_groups: 1, systems: ["A"] }; } });
  assert.deepStrictEqual([r.done_on, r.repaired, r.left], ["2026-12-05", 1, 1]);
  assert.deepStrictEqual([opts.max_batches, opts.groups_override], [1, differ]);
  { const w = writes.pop(); assert.strictEqual(load.reconcile_is_due({ last_run_status: w.status, last_run_stats: w.stats }, "2026-12-06"), true); }
  // all repaired: done
  r = await load.reconcile_step(conn(prev), { now: NOW, plan_fn: async () => ({ groups: 2021, differ }), apply_fn: async () => ({ behind_groups: 0, systems: ["A", "B"] }) });
  assert.strictEqual(r.done_on, "2026-12-06");
  { const w = writes.pop(); assert.strictEqual(load.reconcile_is_due({ last_run_status: w.status, last_run_stats: w.stats }, "2026-12-06"), false); }
  // a failure: status error, the last done date kept, the error is the message only
  const pgErr = Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014", detail: "Failing row contains (PATIENT_DOE_SYNTH)" });
  await assert.rejects(load.reconcile_step(conn(prev), { now: NOW, plan_fn: async () => { throw pgErr; } }), /canceling statement/);
  const w = writes.pop();
  assert.strictEqual(w.status, "error");
  assert.strictEqual(w.stats.done_on, "2026-12-05");
  assert.doesNotMatch(JSON.stringify(w.stats), /PATIENT_DOE_SYNTH/);
});

test("extract_step: a failure records status error with the message only (never a PG error's detail / query) and rethrows", async () => {
  const writes = [];
  const pgErr = Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014",
    detail: "Key (memo)=(PatientName=DOE^JANE_SYNTH) ...", where: "SQL statement \"... MRN-SYNTH-0042 ...\"", query: "SELECT ... 'ExamID-SYNTH-77' ..." });
  const conn = {
    oneOrNone: async () => ({ watermark_id: "100" }),
    // the listing finds nothing (no batch); the next query (the systems for run_meta) fails inside the recorded part
    any: async (q) => { if (q === load.LIST_SQL) return []; throw pgErr; },
    tx: async (cb) => cb({ none: async (q, p) => writes.push({ watermark: p[1], status: p[4], stats: p[5] }) }),
  };
  await assert.rejects(load.extract_step(conn, { run_id: "r", max_batches: 1 }), /canceling statement/);
  assert.strictEqual(writes.length, 1);
  assert.deepStrictEqual([writes[0].watermark, writes[0].status], [100, "error"]);
  assert.strictEqual(JSON.parse(writes[0].stats).error, "canceling statement due to statement timeout");
  assert.doesNotMatch(writes[0].stats, /SYNTH/);
});

// ---------------------------------------------------------------- derive watermark (Q52)

test("derive_step: on success derive's watermark = the extract watermark it read; on failure unchanged (null)", async () => {
  const writes = [];
  const conn = (fail) => ({
    oneOrNone: async (q) => {
      if (/watermark_id::text AS w/.test(q)) return { w: "120" };
      if (/'pending'/.test(q)) return { p: fail ? { SME00001: ["2026-12-05"] } : {} };
      if (/codes_pending/.test(q)) return { c: false };
      throw new Error(`unexpected ${q}`);
    },
    tx: async (cb) => cb({
      none: async (q, p) => { if (/last_run_finished_at/.test(q)) writes.push({ status: p[3], watermark: p[5] }); },
      oneOrNone: async () => ({ p: { SME00001: ["2026-12-05"] } }),
      result: async () => { throw new Error("statement timeout"); },
    }),
  });
  await derive.derive_step(conn(false), { run_id: "r" });
  assert.deepStrictEqual(writes.pop(), { status: "ok", watermark: "120" });
  await assert.rejects(derive.derive_step(conn(true), { run_id: "r" }), /statement timeout/);
  assert.deepStrictEqual(writes.pop(), { status: "error", watermark: null });
  // the SQL keeps the old value on null
  assert.match(fs.readFileSync(path.join(__dirname, "..", "derive.js"), "utf8"), /watermark_id = coalesce\(\$6::bigint, watermark_id\)/);
});

// ---------------------------------------------------------------- PHI (Q54, plan §10.7)

// The REAL Philips logger (utils/logger/log.js), with only its DB requires stubbed (no connection).
function realAddLogEvent() {
  const LOG = path.join(__dirname, "..", "..", "..", "utils", "logger", "log.js");
  const orig = Module._load;
  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === LOG && request === "../db/pg-pool") return {};
    if (parent && parent.filename === LOG && request === "../db/sql/pg-helpers") return { pg_column_sets: {} };
    return orig.call(this, request, parent, isMain);
  };
  try { delete require.cache[LOG]; return require(LOG)[0]; } finally { Module._load = orig; }
}

test("PHI: a failing step whose PG error carries synthetic identifiers in detail / where / query, and step results with fact arrays: none reaches the run log", async () => {
  const addLogEvent = realAddLogEvent();
  const SECRETS = ["DOE^JANE_SYNTH", "MRN-SYNTH-0042", "ExamID-SYNTH-77", "Series-SYNTH-9", "memo text synth", "10.11.12.13", "host-synth.local", "SN-SYNTH-123"];
  const pgErr = Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014",
    detail: `Failing row contains (${SECRETS.join(", ")})`, where: `PL/pgSQL ${SECRETS[1]}`, query: `SELECT '${SECRETS[4]}' FROM x WHERE h = '${SECRETS[6]}'`,
    hint: SECRETS[7] });
  const res = okResult();
  res.steps.extract.facts = SECRETS.map((s) => ({ dim: s })); // a fact array on the step result
  res.steps.extract.rows = [{ memo: SECRETS[4], description: SECRETS[0] }];
  res.steps.derive = { error: pgErr.message, ms: 120000 };
  Object.assign(res, { ok: false, failed: "derive", error: pgErr, watermarks_equal: false });
  const run_log = { run_id: RUN_LOG.run_id, log_events: [] };
  const { run_philips_cv_insight } = require("../index");
  await on(() => run_philips_cv_insight(run_log, addLogEvent, { connect: () => fakeDb().db, stage: fakeStage({ result: res }) }));
  const text = JSON.stringify(run_log.log_events);
  assert.deepStrictEqual(run_log.log_events.map((e) => `${e.type}:${e.note.step}`), ["INFO:extract", "ERROR:derive", "WARN:summary"]);
  assert.match(text, /canceling statement due to statement timeout/, "the message is kept");
  for (const s of SECRETS) assert.ok(!text.includes(s), `run log leaks ${s}`);
  // the outer catch (a failed require) uses the same logger: message + stack only
  const run_log2 = { run_id: RUN_LOG.run_id, log_events: [] };
  const broken = { get run_insight_stage() { throw pgErr; } };
  await on(() => run_philips_cv_insight(run_log2, addLogEvent, { wrapper: broken }));
  for (const s of SECRETS) assert.ok(!JSON.stringify(run_log2.log_events).includes(s), `outer catch leaks ${s}`);
});

test("PHI: summaries pick fields; every logged value is a count, id, watermark, key or closed-vocabulary dim", () => {
  const ex = { ...extractResult(), ms: 1, facts: [{ dim: "LEAK" }], source_rows: [{ memo: "LEAK" }] };
  const sum = stage.summarize("extract", ex);
  assert.ok(!JSON.stringify(sum).includes("LEAK"));
  assert.deepStrictEqual(Object.keys(sum), ["ms", "from", "to", "groups", "rows", "batches", "reread", "facts", "days_rebuilt", "days_pending", "frozen_touches",
    "skipped", "seconds", "meta_inserted", "behind_groups", "behind_rows"]);
  assert.deepStrictEqual(Object.keys(stage.summarize("derive", { ...deriveResult(), ms: 1 })), ["ms", "to", "systems", "days", "full", "daily", "codes", "pending_after"]);
  assert.deepStrictEqual(Object.keys(stage.summarize("reconcile", { groups: 1, differ: 0, repaired: 0, left: 0, done_on: "2026-12-06", ms: 1, systems: ["A"] })),
    ["ms", "groups", "differ", "repaired", "left", "done_on"]);
  assert.deepStrictEqual(stage.summarize("derive", { error: "x", ms: 2 }), { error: "x", ms: 2 });
});

// ---------------------------------------------------------------- the rehearsal (§10.8)

// A DB-free rehearsal: the stage behind by `behind` batches; extract fails in run `fail_at` (abort: as an SQL
// error outside a savepoint, every later query fails with 25P02 until the rollback, review MRI5B P3).
function rehearsalDb({ behind = 2, fail_at = null, abort = false, verify_ok = true, others_change = false } = {}) {
  const calls = [];
  let left = behind;
  let n = 0;
  let aborted = false;
  let others_reads = 0;
  const seen = { aborted_queries: 0 };
  const guard = () => { if (aborted) { seen.aborted_queries++; throw Object.assign(new Error("current transaction is aborted"), { code: "25P02" }); } };
  const conn = {
    one: async (q, p) => {
      guard();
      if (/pg_try_advisory_lock/.test(q)) { calls.push(`lock:${p[0]}`); return { got: true }; }
      if (/pg_advisory_unlock/.test(q)) { calls.push(`unlock:${p[0]}`); return { ok: true }; }
      if (q === stage.JOB_STATE_SQL) return { h: "same" };
      if (q === stage.COUNTS_SQL) return { facts: 1 };
      if (q === stage.OTHERS_SQL) return { findings: others_change && others_reads++ ? "b" : "a", finding_catalog: "c", metric_catalog: "d", job_state: "e" };
      if (q === derive.FINGERPRINT_SQL) return { daily: "x", codes: "y", daily_rows: 1, code_rows: 1 };
      throw new Error(`unexpected one ${q.slice(0, 50)}`);
    },
    any: async (q) => {
      guard();
      if (/job_name = ANY/.test(q)) return [{ job_name: "philips_cv_extract", w: "7" }, { job_name: "philips_cv_derive", w: "7" }];
      if (q === derive.SYSTEMS_SQL) return [{ system_id: "SME00001" }];
      throw new Error(`unexpected any ${q.slice(0, 50)}`);
    },
    oneOrNone: async (q) => { guard(); if (/'pending'/.test(q)) return { p: {} }; if (/codes_pending/.test(q)) return { c: false }; return { watermark_id: "7" }; },
    result: async () => ({ rowCount: 0 }),
    none: async () => {},
    tx: async (a, b) => {
      const cb = typeof a === "function" ? a : b;
      if (typeof a !== "function") calls.push(a.mode === stage.REHEARSAL_TX_MODE ? "tx:repeatable read" : "tx:other");
      try { return await cb(conn); } finally { if (typeof a !== "function") { aborted = false; calls.push("rollback"); } }
    },
  };
  const steps = {
    reconcile: async () => ({ groups: 10, differ: 0, repaired: 0, left: 0, done_on: "2026-12-06", systems: [] }),
    extract: async () => {
      if (++n === fail_at) {
        if (abort) { aborted = true; throw Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }); }
        throw new Error("extract probe failed");
      }
      const was = left;
      left = Math.max(0, left - 1);
      return extractResult({ behind_groups: left, systems: was ? [`SME0000${was}`] : [] });
    },
    derive: async () => deriveResult(),
  };
  const verified = [];
  const deps = { steps, verify_stored: async (t, { system }) => { verified.push(system); return { ok: verify_ok, facts: { n_diffs: verify_ok ? 0 : 1 }, status: { n_diffs: 0 } }; },
    verify_derive: async () => ({ ok: true }) };
  return { db: { task: async (cb) => cb(conn) }, calls, deps, seen, verified };
}
async function withPreflight(fn) {
  const saved = { pre: load.preflight, job: load.read_job, dd: derive.derive_daily, rc: derive.rebuild_codes };
  load.preflight = async () => ({ user: "insight_writer", schema_version: 10 });
  load.read_job = async () => ({ watermark_id: "7" });
  derive.derive_daily = async () => ({});
  derive.rebuild_codes = async () => ({});
  try { return await fn(); } finally { Object.assign(load, { preflight: saved.pre, read_job: saved.job }); Object.assign(derive, { derive_daily: saved.dd, rebuild_codes: saved.rc }); }
}

test("rehearsal: both locks, one REPEATABLE READ transaction rolled back; catch-up runs until nothing is behind, then a forced reconciliation and a no-rows run; checks on the touched systems", async () => {
  const f = rehearsalDb({ behind: 2 });
  const lines = [];
  const r = await withPreflight(() => stage.rehearse_stage(f.db, { log: (s) => lines.push(s), deps: f.deps }));
  assert.strictEqual(r.ok, true, lines.join("\n"));
  assert.strictEqual(r.rolled_back, true);
  assert.deepStrictEqual(r.runs.map((x) => x.label), ["run 1, catch-up", "run 2, catch-up", "run 3, reconcile (forced due)", "run 4, no new rows"]);
  assert.ok(r.runs[2].steps.reconcile && !r.runs[3].steps.reconcile && !r.runs[0].steps.reconcile);
  assert.deepStrictEqual(f.verified, ["SME00001", "SME00002"], "verify for the touched systems only");
  assert.deepStrictEqual(r.checks.not_run, []);
  assert.strictEqual(r.job_state_unchanged_after_rollback, true);
  assert.deepStrictEqual(f.calls, ["lock:insight_philips_cv", "lock:philips_cv_backfill", "tx:repeatable read", "rollback", "unlock:philips_cv_backfill", "unlock:insight_philips_cv"]);
});

test("rehearsal: a failure (also an aborting SQL error) stops it: structured result, the original error, no SQL after it, rolled back, unlocked", async () => {
  for (const abort of [false, true]) {
    for (const fail_at of [1, 2, 3]) {
      const f = rehearsalDb({ behind: 2, fail_at, abort });
      const lines = [];
      const r = await withPreflight(() => stage.rehearse_stage(f.db, { log: (s) => lines.push(s), deps: f.deps }));
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.rolled_back, true);
      assert.strictEqual(r.runs.length, fail_at);
      assert.strictEqual(r.runs[fail_at - 1].failed, "extract");
      if (abort) assert.strictEqual(r.runs[fail_at - 1].error, "canceling statement due to statement timeout", "the original error, not 25P02");
      assert.strictEqual(r.checks.stopped_after_failure, true);
      assert.ok(r.checks.not_run.length >= 1);
      assert.strictEqual(r.after, null);
      if (abort) assert.strictEqual(f.seen.aborted_queries, 1, "only run_stage's own state read meets the aborted transaction");
      assert.deepStrictEqual(f.calls.slice(-3), ["rollback", "unlock:philips_cv_backfill", "unlock:insight_philips_cv"]);
    }
  }
});

test("rehearsal: not caught up within max_runs, a failed verify, or a changed non-Philips row is a FAIL", async () => {
  let f = rehearsalDb({ behind: 5 });
  let r = await withPreflight(() => stage.rehearse_stage(f.db, { max_runs: 3, deps: f.deps }));
  assert.deepStrictEqual([r.ok, r.checks.caught_up, r.runs.length], [false, false, 3]);
  f = rehearsalDb({ behind: 1, verify_ok: false });
  r = await withPreflight(() => stage.rehearse_stage(f.db, { deps: f.deps }));
  assert.deepStrictEqual([r.ok, r.checks.verify.ok], [false, false]);
  f = rehearsalDb({ behind: 1, others_change: true });
  r = await withPreflight(() => stage.rehearse_stage(f.db, { deps: f.deps }));
  assert.deepStrictEqual([r.ok, r.checks.others_unchanged.same], [false, false]);
});

test("cli stage: --rehearse only; the database name is asked before the rehearsal", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "cli.js"), "utf8");
  const branch = src.slice(src.indexOf('if (a.cmd === "stage") {'));
  assert.ok(branch.indexOf('await confirm(db, { what: "STAGE", apply: false })') > 0);
  assert.ok(branch.indexOf("await confirm(db") < branch.indexOf("rehearse_stage(db"));
});

// ---------------------------------------------------------------- the root hook (Q48)

test("root index.js: one hook, inside the PHILIPS_CV branch, after the system loop, before the run is finalized", () => {
  // DEV_docker's index.js (S4 merge): the run log is persisted by finalizeRun() in onBoot's `finally`, so the
  // hook must sit inside the try, after the system loop: a failure there is an ERROR event (-> partial), never
  // an escape that skips the system loop or the run_outcome event.
  const src = fs.readFileSync(ROOT_INDEX, "utf8");
  const from = src.indexOf("            // PHILIPS CV INSIGHT STAGE (PLAN-PHILIPS-CV-INSIGHTS.md §10)");
  const branch = src.indexOf('if (shell_value[0] === "PHILIPS_CV") {', from);
  assert.ok(from > 0 && branch > from && src.slice(from, branch).split("\n").slice(0, -1).every((l) => l.trim().startsWith("//")), "the comment sits directly above");
  const block = src.slice(from, src.indexOf("\n            }\n", branch) + 14);
  assert.match(block, /const \{ run_philips_cv_insight \} = require\("\.\/insight\/philips_cv"\);\n\s+await run_philips_cv_insight\(run_log, addLogEvent\);/);
  assert.match(block, /addLogEvent\(E, run_log, "run_philips_cv_insight", cat, null, error\)/);
  const loop = src.indexOf("await determineManufacturer(job_id, system, run_log);");
  const catcher = src.indexOf("    } catch (error) {\n        fatal_error = error;");
  const finalize = src.indexOf("await finalizeRun(run_log, fatal_error);", catcher);
  assert.ok(loop > 0 && loop < from && from < catcher && catcher < finalize, "loop < hook < onBoot catch < finalizeRun");
  const rest = src.slice(0, from) + src.slice(from + block.length);
  assert.doesNotMatch(rest, /insight\/philips_cv|run_philips_cv_insight|stage_wrapper|INSIGHT_PHILIPS_CV/);
});

// ---------------------------------------------------------------- Codex CV-5 review (P2-1..3)

test("Codex CV-5 P2-1: connection errors carry the host / IP in their MESSAGE: masked in the run log (real logger), job_state, records and CLI", async () => {
  const addLogEvent = realAddLogEvent();
  const { run_philips_cv_insight } = require("../index");
  const HOST = "db-synth-17.example.internal";
  const cases = [
    Object.assign(new Error(`getaddrinfo ENOTFOUND ${HOST}`), { code: "ENOTFOUND", hostname: HOST }),
    Object.assign(new Error("connect ECONNREFUSED 10.20.30.40:5432"), { code: "ECONNREFUSED", address: "10.20.30.40" }),
    Object.assign(new Error("connect ETIMEDOUT [fd00:abcd::17]:5432"), { code: "ETIMEDOUT" }),
    new Error(`Hostname/IP does not match certificate's altnames: Host: ${HOST}. is not in the cert's altnames: DNS:other-synth.example.internal`),
    new Error(`timeout expired connecting to ${HOST}`),
  ];
  // the docker .env names the DB host PGHOST (PG_HOST is the pre-docker name, still masked: see below)
  await withEnv({ PGHOST: HOST, PG_HOST: undefined }, async () => {
    for (const err of cases) {
      const run_log = { run_id: RUN_LOG.run_id, log_events: [] };
      await on(() => run_philips_cv_insight(run_log, addLogEvent, { connect: () => { throw err; }, stage: fakeStage() }));
      const text = JSON.stringify(run_log.log_events);
      assert.deepStrictEqual(run_log.log_events.map((e) => `${e.type}:${e.note.step}`), ["ERROR:stage"], err.message);
      for (const s of [HOST, "10.20.30.40", "fd00:abcd::17", "other-synth"]) assert.ok(!text.includes(s), `${s} leaks from: ${err.message}`);
      assert.match(text, /<host>|<ip>/);
      // the outer catch (a failed require) masks too
      const rl2 = { run_id: RUN_LOG.run_id, log_events: [] };
      await on(() => run_philips_cv_insight(rl2, addLogEvent, { wrapper: { get run_insight_stage() { throw err; } } }));
      for (const s of [HOST, "10.20.30.40", "fd00:abcd::17"]) assert.ok(!JSON.stringify(rl2.log_events).includes(s), `outer catch leaks ${s}`);
    }
    // job_state stats.error (extract_step) and the rehearsal record
    const writes = [];
    const conn = { oneOrNone: async () => ({ watermark_id: "1" }), any: async (q) => { if (q === load.LIST_SQL) return []; throw cases[1]; },
      tx: async (cb) => cb({ none: async (q, p) => writes.push(p[5]) }) };
    await assert.rejects(load.extract_step(conn, {}));
    assert.ok(!writes[0].includes("10.20.30.40") && writes[0].includes("<ip>"));
    const rec = stage.run_record("x", { ok: false, failed: "extract", error: cases[0], steps: { extract: { error: require("../safe_error").safe_message(cases[0]), ms: 1 } } });
    assert.ok(!JSON.stringify(rec).includes(HOST));
  });
  // the mask keeps what is useful: codes, clock times, paths, safe PG messages
  const { mask, safe_error } = require("../safe_error");
  assert.strictEqual(mask("canceling statement due to statement timeout"), "canceling statement due to statement timeout");
  assert.strictEqual(mask("source row 134107797 at 2026-11-03T12:30:45 outside its span"), "source row 134107797 at 2026-11-03T12:30:45 outside its span");
  assert.strictEqual(mask("connect ECONNREFUSED 10.20.30.40:5432"), "connect ECONNREFUSED <ip>");
  // every configured host key is masked by value, docker and pre-docker names alike
  for (const k of ["PGHOST", "PG_HOST", "REDIS_HOST", "REDIS_IP"]) {
    await withEnv({ PGHOST: undefined, PG_HOST: undefined, REDIS_HOST: undefined, REDIS_IP: undefined, [k]: "cfg-synth-host" }, async () => {
      assert.strictEqual(mask("timeout expired connecting to cfg-synth-host"), "timeout expired connecting to <host>", k);
    });
  }
  // a host that is not configured (a typo in .env, a replica): masked by its DNS error code
  await withEnv({ PGHOST: undefined, PG_HOST: undefined, REDIS_HOST: undefined, REDIS_IP: undefined }, async () => {
    assert.strictEqual(mask("getaddrinfo ENOTFOUND replica-synth.example.internal"), "getaddrinfo ENOTFOUND <host>");
    assert.strictEqual(mask("getaddrinfo EAI_AGAIN replica-synth"), "getaddrinfo EAI_AGAIN <host>");
  });
  const se = safe_error(Object.assign(new Error("connect ECONNREFUSED 10.20.30.40:5432"), { code: "ECONNREFUSED", detail: "LEAK" }));
  assert.strictEqual(se.code, "ECONNREFUSED");
  assert.match(se.stack, /^Error \[ECONNREFUSED\]: connect ECONNREFUSED <ip>\n\s+at /);
  assert.ok(!JSON.stringify({ s: se.stack, m: se.message, d: se.detail }).includes("LEAK"));
});

test("Codex CV-5 P2-2: a later failed or partial run (stage or manual) on the same UTC date makes the reconciliation due again", async () => {
  const today = "2026-12-02";
  const due = load.reconcile_is_due;
  assert.strictEqual(due({ last_run_status: "ok", last_run_stats: { done_on: today, left: 0 } }, today), false, "done today");
  assert.strictEqual(due({ last_run_status: "error", last_run_stats: { done_on: today, left: 0, error: "statement timeout" } }, today), true, "failed after a success today");
  assert.strictEqual(due({ last_run_status: "ok", last_run_stats: { done_on: today, left: 1 } }, today), true, "partial after a success today");
  assert.strictEqual(due({ last_run_status: "ok", last_run_stats: { done_on: "2026-12-01", left: 0 } }, today), true, "yesterday");
  assert.strictEqual(due(null, today), true);
  // the real sequence: morning success -> noon manual repair fails -> the next stage run reconciles
  let row = null;
  const conn = { oneOrNone: async () => row, tx: async (cb) => cb({ none: async (q, p) => { row = { last_run_status: p[3], last_run_stats: JSON.parse(p[4]) }; } }) };
  const differ = [{ system_id: "A", g: "g1", min_id: "5" }];
  await load.reconcile_step(conn, { now: new Date(`${today}T00:18:00Z`), plan_fn: async () => ({ groups: 9, differ: [] }) });
  assert.strictEqual(due(row, today), false);
  await assert.rejects(load.reconcile_step(conn, { now: new Date(`${today}T12:00:00Z`), plan_fn: async () => ({ groups: 9, differ }),
    apply_fn: async () => { throw new Error("canceling statement due to statement timeout"); } }));
  assert.deepStrictEqual([row.last_run_status, row.last_run_stats.done_on], ["error", today]);
  assert.strictEqual(due(row, today), true, "the 12:48 stage run retries");
  const f = recSteps();
  await stage.run_stage(stageConn({ reconcile_row: row }), { now: new Date(`${today}T12:48:00Z`), steps: f.steps });
  assert.strictEqual(f.order[0].name, "reconcile");
});

test("Codex CV-5 P2-3: the rehearsal fails as incomplete when its forced reconciliation leaves repairs (two systems, one repair batch)", async () => {
  const f = rehearsalDb({ behind: 1 });
  f.deps.steps.reconcile = async () => ({ groups: 10, differ: 2, repaired: 1, left: 1, done_on: "2026-12-01", systems: ["SME00001"] });
  const lines = [];
  const r = await withPreflight(() => stage.rehearse_stage(f.db, { log: (s) => lines.push(s), deps: f.deps }));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.checks.caught_up, true, "the ordinary extract is caught up");
  assert.strictEqual(r.checks.reconcile_left, 1);
  assert.ok(lines.some((l) => /INCOMPLETE: the forced reconciliation left 1 groups/.test(l)));
  assert.strictEqual(r.rolled_back, true);
  // and nothing left: PASS
  const g = rehearsalDb({ behind: 1 });
  const r2 = await withPreflight(() => stage.rehearse_stage(g.db, { deps: g.deps }));
  assert.deepStrictEqual([r2.ok, r2.checks.reconcile_left], [true, 0]);
});
