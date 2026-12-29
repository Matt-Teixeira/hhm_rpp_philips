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
// watermark after a later id is still read). The replay window bounds a commit delay by capture time, which the
// source does not guarantee: a row can become visible late with an older capture_datetime (Codex MRI round 2 P2-2).
// So once every FULL_REPLAY_MS the replay is COMPLETE: every row up to the watermark, in id batches (the sources are
// small: thousands of RMMU rows, a few hundred thousand STT rows). stats.full_replay_at records the last one.
// Writes: INSERT ... ON CONFLICT: new content is inserted (its device day goes to derive's pending); a known content
// seen under a LOWER source id moves first_source_id and first_capture_datetime together to that row (the contract
// is the lowest id, as a full build gives) and queues no rebuild (provenance only, no daily value changes).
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
const FULL_REPLAY_MS = 24 * 3600e3;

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
// the complete replay: rows in (after, upto], in id order
const read_range = (s) => `SELECT src.id::text AS id, ${G("capture_datetime")} AS g, ${SOURCES[s].cols} FROM ${SOURCES[s].table} src
  WHERE src.id > $1 AND src.id <= $2 ORDER BY src.id LIMIT $3`;

const FACT_CS = new pgp.helpers.ColumnSet([
  "system_id", "source", "event_hash", { name: "host_local", cast: "timestamp" }, "metric_key", "dim", "value_num", "rule_version",
  "first_source_id", { name: "first_capture_datetime", cast: "timestamptz" },
], { table: new pgp.helpers.TableName({ table: "philips_mri_magnet_facts", schema: "insight" }) });

// New content is inserted and its device days go to derive's pending (§10.2), same transaction. Known content with a
// lower source id updates the two provenance columns only (xmax <> 0 on the returned row: an update, no pending).
// -> { inserted, provenance }
const PUT_SUFFIX = `ON CONFLICT (system_id, source, event_hash) DO UPDATE
    SET first_source_id = EXCLUDED.first_source_id, first_capture_datetime = EXCLUDED.first_capture_datetime
    WHERE EXCLUDED.first_source_id < insight.philips_mri_magnet_facts.first_source_id
  RETURNING (xmax = 0) AS inserted, system_id, to_char(host_local, 'YYYY-MM-DD') AS d`;
async function put_facts(t, facts) {
  let inserted = 0, provenance = 0;
  const days = new Map();
  for (let i = 0; i < facts.length; i += 5000) {
    const r = await t.any(`${pgp.helpers.insert(facts.slice(i, i + 5000), FACT_CS)} ${PUT_SUFFIX}`);
    for (const x of r) {
      if (!x.inserted) { provenance++; continue; }
      inserted++;
      if (!days.has(x.system_id)) days.set(x.system_id, new Set());
      days.get(x.system_id).add(x.d);
    }
  }
  for (const s of [...days.keys()].sort()) await record_pending(t, s, [...days.get(s)].sort());
  return { inserted, provenance };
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
  const prev_full = (job && job.last_run_stats && job.last_run_stats.full_replay_at) || null;
  // facts this source has inserted over all runs (load.js stale_checkpoints, Codex MRI round 3 P2-3): a run whose
  // rows were all skipped inserts none and claims none
  const prev_total = Number((job && job.last_run_stats && job.last_run_stats.facts_total) || 0);
  const stats = { source, watermark_before: W, read: 0, facts: 0, inserted: 0, provenance: 0, replayed: 0, replay: "none", full_replay_at: prev_full,
    facts_total: prev_total, skips: new_skips() };
  const put = async (t, facts) => { const r = await put_facts(t, facts); stats.inserted += r.inserted; stats.provenance += r.provenance; stats.facts_total = prev_total + stats.inserted; };
  const full_due = W > 0 && (!prev_full || started_at.getTime() - Date.parse(prev_full) >= FULL_REPLAY_MS);
  const since = replay_since(job);
  // A replay transaction records its count with the rows (Codex MRI round 4 P2-5): a replay that inserted facts and
  // committed, then a failed forward read, used to leave facts_total without them (the retry finds them present and
  // inserts none), so an emptied table of the same generation was not caught. The row keeps everything else of the
  // last completed run: its watermark, start time and status (the next replay window), and full_replay_at, which moves
  // only once the whole replay is done.
  const replay_mark = (t) => L.write_job(t, { job: S.job, watermark_id: W, run_id, started_at: job.last_run_started_at, status: job.last_run_status,
    stats: { ...stats, full_replay_at: prev_full } });
  if (full_due) {
    // every row up to the watermark, in id batches (P2-2)
    stats.replay = "full";
    for (let after = 0; ;) {
      let n = 0;
      await conn.tx(L.rr_tx, async (t) => {
        const rows = await t.any(read_range(source), [after, W, batch]);
        n = rows.length;
        if (!n) return;
        stats.replayed += n;
        await put(t, [...build(source, rows).facts.values()]);
        await replay_mark(t);
        after = Number(rows[n - 1].id);
      });
      if (n < batch) break;
    }
    stats.full_replay_at = started_at.toISOString();
  } else if (since && W > 0) {
    stats.replay = "window";
    await conn.tx(L.rr_tx, async (t) => {
      const rows = await t.any(read_replay(source), [since, W]);
      stats.replayed = rows.length;
      await put(t, [...build(source, rows).facts.values()]);
      await replay_mark(t);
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
      await put(t, facts);
      W = Number(rows[rows.length - 1].id);
      await L.write_job(t, { job: S.job, watermark_id: W, run_id, started_at, status: "ok", stats });
    });
    log(`  ${source}: ${stats.read} rows read, ${stats.inserted} new facts, watermark ${W}`);
    if (n < batch) break;
  }
  // a first run read every row from id 0: that is a complete read
  if (stats.watermark_before === 0) stats.full_replay_at = started_at.toISOString();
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

// -> Map cell_key(system, device day, dim, value) -> distinct facts (tuple keys: Codex MRI round 4 P2-2) (the day: Codex MRI round 2 P3-1, a fact moved to another
// day used to compare equal)
function cells_of(facts) {
  const m = new Map();
  for (const f of facts) {
    const k = require("./vocab").cell_key(f.system_id, String(f.host_local).slice(0, 10), f.dim, f.value_num === null ? "" : f.value_num);
    m.set(k, (m.get(k) || 0) + 1);
  }
  return m;
}

module.exports = {
  RMMU_EVENTS, VALUE_EVENTS, STT_RESULT, SOURCES, BATCH, FULL_REPLAY_MS, new_skips, rmmu_time, rmmu_fact, stt_fact, build, num_text,
  read_after, read_replay, read_range, put_facts, replay_since, apply_source, dry_source, cells_of, FACT_CS,
};
