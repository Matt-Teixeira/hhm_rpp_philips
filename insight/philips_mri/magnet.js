"use strict";
// Philips MRI magnet extract (PLAN-PHILIPS-MRI-INSIGHTS.md §9.3; codes plan Q22, Q23; migration 013
// insight.philips_mri_magnet_facts). Both sources store a record once per file that holds it (plan §7.2), so a fact
// is one DISTINCT content: event_hash = sha256 of the content fields MRI-1b proved lossless.
//   rmmu_magnet  mag.philips_mri_rmmu_magnet -> pmr.magnet_event, dim = the event name from a fixed code map (01-11);
//                12 / 13 / 14 (LHe1 / LHe2 / BH_PWR) are a value record Magnet Health owns (Q1, Q22): skipped.
//                Content: system, year..hs, event, data, descr.
//   stt_magnet   log.stt_magnet -> pmr.magnet_selftest, dim = header_2 if in stt_keys.js else 'other', value 1 = Error,
//                0 = Passed (Q23). Content: every field but message (a truncated copy folds into its full one, §7.2).
// Reads (per source, job_state row SOURCES[s].job): rows with id above the watermark, in id order, plus a replay of
// the rows captured since one day before the last successful run (Codex MRI-1/2 P2-8: a row committed below the
// watermark after a later id is still read). INSERT ... ON CONFLICT DO NOTHING, so a replay adds only new content.
// No text is stored: hospital, serial and message columns are never selected; dims come from fixed lists.
const crypto = require("crypto");
const { pgp } = require("../db");
const { RULE_VERSION } = require("./rules");
const STT_KEYS = require("./stt_keys");
const { record_pending } = require("./pending");

const RMMU_EVENTS = Object.freeze({ "01": "RT_ON", "02": "RT_OFF", "03": "HM_ON", "04": "HM_OFF", "05": "FLD_ON", "06": "FLD_OFF",
  "07": "PR_LO", "08": "PR_HI", "09": "HB_ON", "10": "HB_OFF", "11": "ERDU" });
const VALUE_EVENTS = Object.freeze(new Set(["12", "13", "14"]));
const STT_RESULT = Object.freeze({ Error: 1, Passed: 0 });
const BATCH = 50000;

const G = (col) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const SOURCES = Object.freeze({
  rmmu_magnet: {
    job: "philips_mri_rmmu_magnet", table: "mag.philips_mri_rmmu_magnet", metric: "pmr.magnet_event",
    cols: "system_id, year, mo, dy, hr, mn, ss, hs, event, data, descr",
  },
  stt_magnet: {
    job: "philips_mri_stt_magnet", table: "log.stt_magnet", metric: "pmr.magnet_selftest",
    cols: "system_id, host_date::text AS host_date, host_time::text AS host_time, header_1, header_2, category, status_value::text AS status_value, test_result_2, test_result",
  },
});
const new_skips = () => ({ value_record: 0, event_unknown: 0, event_mismatch: 0, bad_time: 0, no_time: 0, result_other: 0 });

const sha = (fields) => crypto.createHash("sha256").update(JSON.stringify(fields)).digest();
const pad = (n, w = 2) => String(n).padStart(w, "0");
const int = (v) => (v === null || v === undefined || v === "" || !/^-?\d+$/.test(String(v)) ? null : Number(v));
// numeric as text, so that 12.50 and 12.5 are one value (as SQL numeric equality)
const num_text = (v) => (v === null || v === undefined ? null : /\./.test(String(v)) ? String(v).replace(/0+$/, "").replace(/\.$/, "") : String(v));

// RMMU device time 'YYYY-MM-DDTHH:MI:SS.hh0000' (hs = hundredths), or null when a part is out of range
function rmmu_time(r) {
  const [y, mo, d, h, mi, s, hs] = [r.year, r.mo, r.dy, r.hr, r.mn, r.ss, r.hs].map(int);
  if ([y, mo, d, h, mi, s, hs].some((x) => x === null)) return null;
  if (y < 1990 || y > 2100 || mo < 1 || mo > 12 || d < 1 || h > 23 || h < 0 || mi > 59 || mi < 0 || s > 59 || s < 0 || hs < 0 || hs > 99) return null;
  if (d > new Date(Date.UTC(y, mo, 0)).getUTCDate()) return null;
  return `${y}-${pad(mo)}-${pad(d)}T${pad(h)}:${pad(mi)}:${pad(s)}.${pad(hs)}0000`;
}

// one source row -> { fact } or { skip }
function rmmu_fact(r) {
  const ev = String(r.event == null ? "" : r.event).trim();
  if (VALUE_EVENTS.has(ev)) return { skip: "value_record" };
  const dim = RMMU_EVENTS[ev];
  if (!dim) return { skip: "event_unknown" };
  if (String(r.descr == null ? "" : r.descr).trim() !== dim) return { skip: "event_mismatch" };
  const t = rmmu_time(r);
  if (!t) return { skip: "bad_time" };
  const hash = sha([r.system_id, ...[r.year, r.mo, r.dy, r.hr, r.mn, r.ss, r.hs].map(int), r.event, r.data, r.descr]);
  return { fact: { system_id: r.system_id, source: "rmmu_magnet", event_hash: hash, host_local: t, metric_key: "pmr.magnet_event", dim, value_num: null } };
}

function stt_fact(r) {
  const res = String(r.test_result == null ? "" : r.test_result).trim();
  if (!Object.prototype.hasOwnProperty.call(STT_RESULT, res)) return { skip: "result_other" };
  if (!r.host_date || !r.host_time) return { skip: "no_time" };
  const hash = sha([r.system_id, r.host_date, r.host_time, r.header_1, r.header_2, r.category, num_text(r.status_value), r.test_result_2, r.test_result]);
  const dim = STT_KEYS.has(r.header_2) ? r.header_2 : "other";
  return { fact: { system_id: r.system_id, source: "stt_magnet", event_hash: hash, host_local: `${r.host_date}T${r.host_time}`, metric_key: "pmr.magnet_selftest", dim, value_num: STT_RESULT[res] } };
}

const FACT_OF = { rmmu_magnet: rmmu_fact, stt_magnet: stt_fact };

// rows -> { facts: Map hex -> fact (the lowest source id kept), skips }. Pure.
function build(source, rows, into = { facts: new Map(), skips: new_skips() }) {
  const f = FACT_OF[source];
  for (const r of rows) {
    const x = f(r);
    if (x.skip) { into.skips[x.skip]++; continue; }
    const k = x.fact.event_hash.toString("hex");
    const id = Number(r.id);
    const have = into.facts.get(k);
    if (!have || id < have.first_source_id) into.facts.set(k, { ...x.fact, rule_version: RULE_VERSION, first_source_id: id, first_capture_datetime: r.g });
  }
  return into;
}

// ---------------------------------------------------------------- database side
// ORDER BY the table's bigint id (src.id): a bare `id` would name the text output column and sort "10" before "9".
const read_after = (s) => `SELECT src.id::text AS id, ${G("capture_datetime")} AS g, ${SOURCES[s].cols} FROM ${SOURCES[s].table} src
  WHERE src.id > $1 ORDER BY src.id LIMIT $2`;
const read_replay = (s) => `SELECT id::text AS id, ${G("capture_datetime")} AS g, ${SOURCES[s].cols} FROM ${SOURCES[s].table}
  WHERE capture_datetime >= $1::timestamptz AND id <= $2`;

const FACT_CS = new pgp.helpers.ColumnSet([
  "system_id", "source", "event_hash", { name: "host_local", cast: "timestamp" }, "metric_key", "dim", "value_num", "rule_version",
  "first_source_id", { name: "first_capture_datetime", cast: "timestamptz" },
], { table: new pgp.helpers.TableName({ table: "philips_mri_magnet_facts", schema: "insight" }) });

// Inserts new content only; the device days of the inserted facts go to derive's pending (§10.2), same transaction.
async function put_facts(t, facts) {
  let inserted = 0;
  const days = new Map();
  for (let i = 0; i < facts.length; i += 5000) {
    const r = await t.any(`${pgp.helpers.insert(facts.slice(i, i + 5000), FACT_CS)} ON CONFLICT (system_id, source, event_hash) DO NOTHING
                           RETURNING system_id, to_char(host_local, 'YYYY-MM-DD') AS d`);
    inserted += r.length;
    for (const x of r) { if (!days.has(x.system_id)) days.set(x.system_id, new Set()); days.get(x.system_id).add(x.d); }
  }
  for (const s of [...days.keys()].sort()) await record_pending(t, s, [...days.get(s)].sort());
  return inserted;
}

// The replay start: one day before the last successful run (null: first run, nothing to replay).
const replay_since = (job) => (job && job.last_run_status === "ok" && job.last_run_started_at
  ? new Date(new Date(job.last_run_started_at).getTime() - 864e5).toISOString() : null);

// Apply one source. conn: the locked writer task; L: load.js (read_job / write_job). One transaction per batch,
// with its watermark. -> stats
async function apply_source(conn, L, source, { run_id, started_at = new Date(), batch = BATCH, log = () => {} }) {
  const S = SOURCES[source];
  const job = await L.read_job(conn, S.job);
  let W = job ? Number(job.watermark_id) : 0;
  const stats = { source, watermark_before: W, read: 0, facts: 0, inserted: 0, replayed: 0, skips: new_skips() };
  const since = replay_since(job);
  if (since) {
    await conn.tx(L.rr_tx, async (t) => {
      const rows = await t.any(read_replay(source), [since, W]);
      const b = build(source, rows);
      stats.replayed = rows.length;
      stats.inserted += await put_facts(t, [...b.facts.values()]);
    });
  }
  for (;;) {
    let n = 0;
    await conn.tx(L.rr_tx, async (t) => {
      const rows = await t.any(read_after(source), [W, batch]);
      n = rows.length;
      if (!n) return;
      const b = build(source, rows);
      for (const [k, v] of Object.entries(b.skips)) stats.skips[k] += v;
      const facts = [...b.facts.values()];
      stats.read += n; stats.facts += facts.length;
      stats.inserted += await put_facts(t, facts);
      W = Number(rows[rows.length - 1].id);
      await L.write_job(t, { job: S.job, watermark_id: W, run_id, started_at, status: "ok", stats });
    });
    log(`  ${source}: ${stats.read} rows read, ${stats.inserted} new facts, watermark ${W}`);
    if (n < batch) break;
  }
  await conn.tx((t) => L.write_job(t, { job: S.job, watermark_id: W, run_id, started_at, status: "ok", stats }));
  return { ...stats, watermark: W };
}

// READ-ONLY: every row of a source, in id batches, into memory. -> { facts: Map, skips, read }
async function dry_source(c, source, { batch = BATCH } = {}) {
  const acc = { facts: new Map(), skips: new_skips() };
  let W = 0, read = 0;
  for (;;) {
    const rows = await c.any(read_after(source), [W, batch]);
    if (!rows.length) break;
    build(source, rows, acc);
    read += rows.length;
    W = Number(rows[rows.length - 1].id);
    if (rows.length < batch) break;
  }
  return { ...acc, read };
}

// -> Map 'system|dim|value' -> distinct facts
function cells_of(facts) {
  const m = new Map();
  for (const f of facts) { const k = `${f.system_id}|${f.dim}|${f.value_num === null ? "" : f.value_num}`; m.set(k, (m.get(k) || 0) + 1); }
  return m;
}

module.exports = {
  RMMU_EVENTS, VALUE_EVENTS, STT_RESULT, SOURCES, BATCH, new_skips, rmmu_time, rmmu_fact, stt_fact, build, num_text,
  read_after, read_replay, put_facts, replay_since, apply_source, dry_source, cells_of, FACT_CS,
};
