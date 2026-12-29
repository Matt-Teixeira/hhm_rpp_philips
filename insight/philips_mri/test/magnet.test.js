"use strict";
// 'system|day|dim|value' -> the tuple key (Codex MRI round 4 P2-2)
const MK = (s) => require("../vocab").cell_key(...s.split("|"));
// The magnet extract (plan §9.3), no DB: content keys, fixed dims, skips, batches and replay against a stub.
const test = require("node:test");
const assert = require("node:assert");
const M = require("../magnet");
const VM = require("../verify_magnet");

const rm = (o = {}) => ({ id: "1", g: "2026-12-28T00:18:00.000000Z", system_id: "S1", year: 2026, mo: 2, dy: 2, hr: 10, mn: 11, ss: 12, hs: 13, event: "05", data: "1", descr: "FLD_ON", ...o });
const st = (o = {}) => ({ id: "1", g: "2026-12-28T00:18:00.000000Z", system_id: "S1", host_date: "2026-12-01", host_time: "09:00:00.81", header_1: "MMU: Magnet pres. level [hPa]",
  header_2: "MMU_pressure", category: "N", status_value: "12.50", test_result_2: null, test_result: "Passed", ...o });

test("RMMU: events 01-11 by a fixed map; the 12/13/14 value record skipped; name mismatch and bad times skipped", () => {
  const f = M.rmmu_fact(rm()).fact;
  assert.deepStrictEqual({ ...f, event_hash: f.event_hash.length }, { system_id: "S1", source: "rmmu_magnet", event_hash: 32, host_local: "2026-02-02T10:11:12.130000",
    metric_key: "pmr.magnet_event", dim: "FLD_ON", value_num: null });
  assert.deepStrictEqual(Object.values(M.RMMU_EVENTS).length, 11);
  for (const [o, why] of [[{ event: "12", descr: "LHe1" }, "value_record"], [{ event: "14", descr: "BH_PWR" }, "value_record"], [{ event: "15", descr: "X" }, "event_unknown"],
    [{ descr: "FLD_OFF" }, "event_mismatch"], [{ mo: 2, dy: 30 }, "bad_time"], [{ mo: 13 }, "bad_time"], [{ hs: 100 }, "bad_time"], [{ year: null }, "bad_time"], [{ hr: 24 }, "bad_time"]]) {
    assert.strictEqual(M.rmmu_fact(rm(o)).skip, why, JSON.stringify(o));
  }
  assert.strictEqual(M.rmmu_fact(rm({ year: 2024, mo: 2, dy: 29 })).fact.host_local, "2024-02-29T10:11:12.130000");
  assert.ok(M.rmmu_fact(rm({ descr: " FLD_ON " })).fact, "the name is compared trimmed");
});

test("RMMU content key: system, device time, event, data, descr; the file header and line number are not content", () => {
  const h = (o) => M.rmmu_fact(rm(o)).fact.event_hash.toString("hex");
  assert.strictEqual(h({}), h({ id: "99", lineno: 7, hospital_name: "X", g: "2026-12-29T00:00:00.000000Z" }));
  for (const o of [{ system_id: "S2" }, { hs: 14 }, { data: "2" }, { dy: 3 }]) assert.notStrictEqual(h(o), h({}), JSON.stringify(o));
});

test("STT: dim from the fixed key list else other; Error 1, Passed 0; other results and undated rows skipped", () => {
  assert.deepStrictEqual([M.stt_fact(st()).fact.dim, M.stt_fact(st()).fact.value_num, M.stt_fact(st()).fact.host_local], ["MMU_pressure", 0, "2026-12-01T09:00:00.81"]);
  assert.deepStrictEqual([M.stt_fact(st({ test_result: "Error" })).fact.value_num, M.stt_fact(st({ header_2: "Site typed key" })).fact.dim], [1, "other"]);
  assert.strictEqual(M.stt_fact(st({ test_result: "Unknown" })).skip, "result_other");
  assert.strictEqual(M.stt_fact(st({ test_result: null })).skip, "result_other");
  assert.strictEqual(M.stt_fact(st({ host_date: null })).skip, "no_time");
});

test("STT content key: every field but message; a numeric value compares as SQL numeric (12.50 = 12.5)", () => {
  const h = (o) => M.stt_fact(st(o)).fact.event_hash.toString("hex");
  assert.strictEqual(h({ message: "a truncated cop" }), h({ message: "a truncated copy of the message" }));
  assert.strictEqual(h({ status_value: "12.50" }), h({ status_value: "12.5" }));
  assert.strictEqual(h({ status_value: "12.0" }), h({ status_value: "12" }));
  for (const o of [{ header_1: "other label" }, { category: "M" }, { status_value: "12.51" }, { test_result_2: "x" }, { host_time: "09:00:00.82" }]) assert.notStrictEqual(h(o), h({}), JSON.stringify(o));
});

test("build: one fact per content, the lowest source id and its capture kept; skips counted", () => {
  const b = M.build("rmmu_magnet", [rm({ id: "30", g: "c30" }), rm({ id: "10", g: "c10" }), rm({ id: "20" }), rm({ id: "40", event: "12", descr: "LHe1" }), rm({ id: "50", hs: 50 })]);
  assert.strictEqual(b.facts.size, 2);
  const first = [...b.facts.values()].find((f) => f.host_local.endsWith("13" + "0000"));
  assert.deepStrictEqual([first.first_source_id, first.first_capture_datetime, first.rule_version], [10, "c10", 1]);
  assert.strictEqual(b.skips.value_record, 1);
  assert.deepStrictEqual(M.cells_of(b.facts.values()), new Map([[MK("S1|2026-02-02|FLD_ON|"), 2]]));
  assert.deepStrictEqual(M.cells_of(M.build("stt_magnet", [st(), st({ test_result: "Error", id: "2" })]).facts.values()), new Map([[MK("S1|2026-12-01|MMU_pressure|0"), 1], [MK("S1|2026-12-01|MMU_pressure|1"), 1]]));
  // Codex MRI round 2 P3-1: the same event on another device day is another cell
  assert.deepStrictEqual([...M.cells_of(M.build("rmmu_magnet", [rm({ dy: 3 })]).facts.values()).keys()], [MK("S1|2026-02-03|FLD_ON|")]);
});

test("no text column is read: hospital, serial and message never selected", () => {
  for (const s of Object.values(M.SOURCES)) assert.doesNotMatch(s.cols, /hospital|serial|message|system_reference/);
  for (const q of Object.values(VM.SQL)) assert.doesNotMatch(q, /hospital|serial|message/);
  const src = require("fs").readFileSync(require.resolve("../verify_magnet"), "utf8");
  assert.doesNotMatch(src, /require\("\.\/(magnet|rules|mask)"\)/, "verify is independent of the extract");
});

test("replay starts one day before the last successful run; none on a first run or after a failed one", () => {
  assert.strictEqual(M.replay_since(null), null);
  assert.strictEqual(M.replay_since({ last_run_status: "error", last_run_started_at: "2026-12-28T00:00:00Z" }), null);
  assert.strictEqual(M.replay_since({ last_run_status: "ok", last_run_started_at: "2026-12-28T00:00:00Z" }), "2026-12-27T00:00:00.000Z");
});

test("apply_source: the window replay below the watermark, then id batches, each with its watermark; new content inserted", async () => {
  const rows = Array.from({ length: 5 }, (_, i) => rm({ id: String(101 + i), hs: i }));
  const log = [];
  const t = {
    async any(sql, p) {
      if (/^insert into "insight"/i.test(sql)) {
        assert.match(sql, /ON CONFLICT \(system_id, source, event_hash\) DO UPDATE\s+SET first_source_id = EXCLUDED.first_source_id, first_capture_datetime = EXCLUDED.first_capture_datetime\s+WHERE EXCLUDED.first_source_id < insight.philips_mri_magnet_facts.first_source_id\s+RETURNING \(xmax = 0\) AS inserted, system_id, to_char\(host_local, 'YYYY-MM-DD'\) AS d$/);
        const n = (sql.match(/\('S1'/g) || []).length;
        log.push(["insert", n]);
        return Array.from({ length: n }, () => ({ inserted: true, system_id: "S1", d: "2026-02-02" }));
      }
      if (/capture_datetime >= \$1/.test(sql)) { log.push(["replay", p]); return [rm({ id: "50", hs: 77 })]; }
      log.push(["after", p]);
      return rows.filter((r) => Number(r.id) > p[0]).slice(0, p[1]);
    },
    async oneOrNone(sql, p) { assert.match(sql, /FOR UPDATE/); return pend.length ? { p: pend[pend.length - 1] } : null; },
    async none(sql, p) { if (/INSERT INTO insight.job_state/.test(sql)) { assert.strictEqual(p[0], "philips_mri_derive"); pend.push(JSON.parse(p[1])); } },
    async tx(mode, fn) { if (typeof mode === "function") return mode(t); return fn(t); },
  };
  const jobs = [];
  const pend = [];
  const L = { rr_tx: {}, read_job: async () => ({ watermark_id: "100", last_run_status: "ok", last_run_started_at: "2026-12-28T00:00:00Z",
    last_run_stats: { full_replay_at: "2026-12-28T00:00:00.000Z", facts_total: 40 } }),
    write_job: async (c, j) => { jobs.push(j.watermark_id); totals.push(j.stats.facts_total); marks.push([j.started_at, j.status, j.stats.full_replay_at]); } };
  const totals = [];
  const marks = [];
  const r = await M.apply_source(t, L, "rmmu_magnet", { run_id: "r", batch: 2, started_at: new Date("2026-12-28T06:00:00Z") });
  // the cumulative insert count, written with each batch (Codex MRI round 3 P2-3) and with the replay transaction
  // (round 4 P2-5): 40 before, +1 replayed, +2, +2, +1
  assert.deepStrictEqual(totals, [41, 43, 45, 46, 46]);
  // the replay's row keeps the last run's start, status and full replay time (the next window is unchanged)
  assert.deepStrictEqual(marks[0], ["2026-12-28T00:00:00Z", "ok", "2026-12-28T00:00:00.000Z"]);
  assert.deepStrictEqual(log.filter((x) => x[0] !== "insert").map((x) => x[0] === "replay" ? `replay ${x[1][0]} <= ${x[1][1]}` : `after ${x[1][0]}`),
    ["replay 2026-12-27T00:00:00.000Z <= 100", "after 100", "after 102", "after 104"]);
  assert.deepStrictEqual(jobs, [100, 102, 104, 105, 105]);
  assert.deepStrictEqual([r.watermark, r.read, r.facts, r.replayed, r.inserted], [105, 5, 5, 1, 6]);
  // derive's pending days, written in each inserting transaction (§10.2)
  assert.deepStrictEqual(pend[pend.length - 1], { S1: ["2026-02-02"] });
  assert.strictEqual(pend.length, 4);
});

// Codex MRI round 2 P2-2
test("apply_source: once every FULL_REPLAY_MS every row up to the watermark is replayed; a lower id moves provenance only (no pending)", async () => {
  const below = [rm({ id: "40", hs: 1 }), rm({ id: "41", hs: 2 }), rm({ id: "42", hs: 3 })]; // 42 became visible late, captured long ago
  const log = [], pend = [];
  const t = {
    async any(sql, p) {
      if (/^insert into "insight"/i.test(sql)) {
        const n = (sql.match(/\('S1'/g) || []).length;
        log.push(["insert", n]);
        // first row: known content seen under a lower id (an update, xmax <> 0); the rest new
        return Array.from({ length: n }, (_, i) => ({ inserted: i > 0, system_id: "S1", d: "2026-02-02" }));
      }
      if (/src.id > \$1 AND src.id <= \$2/.test(sql)) { log.push(["range", p]); return below.filter((r) => Number(r.id) > p[0] && Number(r.id) <= p[1]).slice(0, p[2]); }
      if (/capture_datetime >= \$1/.test(sql)) { log.push(["window", p]); return []; }
      log.push(["after", p]);
      return [];
    },
    async oneOrNone() { return pend.length ? { p: pend[pend.length - 1] } : null; },
    async none(sql, p) { if (/INSERT INTO insight.job_state/.test(sql)) pend.push(JSON.parse(p[1])); },
    async tx(mode, fn) { if (typeof mode === "function") return mode(t); return fn(t); },
  };
  const jobs = [];
  const job = { watermark_id: "100", last_run_status: "ok", last_run_started_at: "2026-12-27T00:00:00Z", last_run_stats: { full_replay_at: "2026-12-27T00:00:00.000Z" } };
  const L = { rr_tx: {}, read_job: async () => job, write_job: async (c, j) => jobs.push({ w: j.watermark_id, stats: JSON.parse(JSON.stringify(j.stats)) }) };
  const r = await M.apply_source(t, L, "rmmu_magnet", { run_id: "r", batch: 2, started_at: new Date("2026-12-28T00:00:00Z") });
  assert.deepStrictEqual(log.filter((x) => x[0] !== "insert").map((x) => `${x[0]} ${x[1][0]}`), ["range 0", "range 41", "after 100"]);
  assert.ok(!log.some((x) => x[0] === "window"), "the window replay ran as well");
  assert.deepStrictEqual([r.replay, r.replayed, r.inserted, r.provenance, r.full_replay_at], ["full", 3, 1, 2, "2026-12-28T00:00:00.000Z"]);
  assert.strictEqual(jobs[jobs.length - 1].stats.full_replay_at, "2026-12-28T00:00:00.000Z");
  // the window replay while the last full one is recent
  log.length = 0;
  job.last_run_stats.full_replay_at = "2026-12-28T00:00:00.000Z";
  const r2 = await M.apply_source(t, L, "rmmu_magnet", { run_id: "r", batch: 2, started_at: new Date("2026-12-28T01:00:00Z") });
  assert.deepStrictEqual([r2.replay, log[0][0], r2.full_replay_at], ["window", "window", "2026-12-28T00:00:00.000Z"]);
  // a first run (watermark 0) reads everything: no replay, and it counts as a complete read
  log.length = 0;
  Object.assign(job, { watermark_id: "0", last_run_stats: {} });
  const r3 = await M.apply_source(t, L, "rmmu_magnet", { run_id: "r", batch: 2, started_at: new Date("2026-12-28T02:00:00Z") });
  assert.deepStrictEqual([r3.replay, r3.full_replay_at], ["none", "2026-12-28T02:00:00.000Z"]);
});

test("verify_magnet compare: every key of both sides", () => {
  const want = new Map([[MK("S1|FLD_ON|"), 2], [MK("S1|MMU_pressure|1"), 1]]);
  assert.deepStrictEqual(VM.compare(new Map(want), want).diffs, []);
  assert.strictEqual(VM.compare(new Map([[MK("S1|FLD_ON|"), 2]]), want).diffs.length, 1);
  assert.strictEqual(VM.compare(new Map([...want, ["S2|PR_HI|", 1]]), want).diffs.length, 1);
});

test("the id scan orders by the table's bigint id, not the text output column (found on a local PG: '10' < '9')", () => {
  for (const s of Object.keys(M.SOURCES)) {
    const q = M.read_after(s);
    assert.match(q, /ORDER BY src\.id LIMIT \$2/);
    assert.match(q, /WHERE src\.id > \$1/);
    assert.doesNotMatch(q, /ORDER BY id\b/);
  }
});

// Codex MRI round 3 P2-3: an all-skip first batch (event 12 = a value record) inserts nothing and claims nothing
test("apply_source: rows that are all skipped move the watermark with facts_total 0", async () => {
  const rows = [rm({ id: "1", event: "12", descr: "LHe1" })];
  const t = {
    async any(sql, p) { if (/^insert into/i.test(sql)) throw new Error("nothing to insert"); return rows.filter((r) => Number(r.id) > p[0]).slice(0, p[1]); },
    async oneOrNone() { return null; }, async none() {}, async tx(mode, fn) { return (typeof mode === "function" ? mode : fn)(t); },
  };
  const jobs = [];
  const L = { rr_tx: {}, read_job: async () => null, write_job: async (c, j) => jobs.push([j.watermark_id, j.stats.facts_total]) };
  const r = await M.apply_source(t, L, "rmmu_magnet", { run_id: "r", batch: 2 });
  assert.deepStrictEqual([r.watermark, r.skips.value_record, r.inserted, r.facts_total], [1, 1, 0, 0]);
  assert.deepStrictEqual(jobs, [[1, 0], [1, 0]]);
});

// Codex MRI round 4 P2-5: a replay that inserted and committed, then a failed forward read. The replay transaction
// records facts_total with its rows, so the retry (which finds the fact present and inserts none) keeps the count.
test("apply_source: a replay's inserts are counted in its own transaction (window and full), the retry keeps them", async () => {
  for (const mode of ["window", "full"]) {
    const committed = { facts: new Set(), job: { watermark_id: "2", last_run_status: "ok", last_run_started_at: "2026-12-28T00:00:00Z",
      last_run_stats: { full_replay_at: mode === "full" ? "2026-11-01T00:00:00.000Z" : "2026-12-28T00:00:00.000Z", facts_total: 0 } } };
    let fail_forward = true;
    const mk_t = (stage) => ({
      async any(sql, p) {
        if (/^insert into "insight"/i.test(sql)) {
          const hashes = [...sql.matchAll(/'\\x([0-9a-f]{64})'/g)].map((m) => m[1]);
          assert.ok(hashes.length > 0, "the fake reads the event hashes");
          return hashes.map((h) => { const fresh = !committed.facts.has(h) && !stage.facts.has(h); stage.facts.add(h); return { inserted: fresh, system_id: "S1", d: "2026-02-02" }; });
        }
        if (/capture_datetime >= \$1/.test(sql) || /src.id > \$1 AND src.id <= \$2/.test(sql)) return p[0] === 0 || typeof p[0] === "string" ? [rm({ id: "1" })] : [];
        if (fail_forward) throw new Error("forward read failed");
        return [];
      },
      async oneOrNone() { return null; },
      async none() {},
    });
    const conn = { async tx(m, fn) { const stage = { facts: new Set(), job: null }; const t = mk_t(stage); t.stage = stage; const r = await (typeof m === "function" ? m : fn)(t);
      for (const h of stage.facts) committed.facts.add(h); if (stage.job) committed.job = stage.job; return r; } };
    const L = { rr_tx: {}, read_job: async () => JSON.parse(JSON.stringify(committed.job)),
      write_job: async (t, j) => { t.stage.job = { watermark_id: String(j.watermark_id), last_run_status: j.status, last_run_started_at: j.started_at, last_run_stats: JSON.parse(JSON.stringify(j.stats)) }; } };
    const started_at = new Date("2026-12-28T06:00:00Z");
    await assert.rejects(M.apply_source(conn, L, "rmmu_magnet", { run_id: "r1", started_at }), /forward read failed/);
    assert.strictEqual(committed.job.last_run_stats.facts_total, 1, `${mode}: the replay's insert is counted`);
    assert.strictEqual(committed.job.last_run_started_at, "2026-12-28T00:00:00Z", `${mode}: the replay window's base is kept`);
    assert.strictEqual(committed.job.last_run_stats.full_replay_at, mode === "full" ? "2026-11-01T00:00:00.000Z" : "2026-12-28T00:00:00.000Z", `${mode}: full_replay_at waits for the end`);
    fail_forward = false;
    const r = await M.apply_source(conn, L, "rmmu_magnet", { run_id: "r2", started_at });
    assert.deepStrictEqual([r.inserted, committed.job.last_run_stats.facts_total], [0, 1], `${mode}: the retry inserts none and keeps the count`);
    if (mode === "full") assert.strictEqual(committed.job.last_run_stats.full_replay_at, started_at.toISOString());
  }
});
