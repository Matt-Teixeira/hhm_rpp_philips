"use strict";
// Derive's pending work (PLAN-PHILIPS-MRI-INSIGHTS.md §10.2; as Philips CV pending.js), kept in
// insight.job_state row 'philips_mri_derive':
//
//   last_run_stats.pending          { system: ["YYYY-MM-DD", ...] | "full" }
//     Written in the SAME transaction as the rows it covers: by the logcurrent extract, every device day of a
//     group's facts and tallies (and of the tallies a re-read replaced); by the magnet extract, every device day of
//     an inserted magnet fact. Cleared per system by derive, in that system's transaction.
//   last_run_stats.families_pending true
//     Set by derive in each system's transaction; cleared by a successful families rebuild.
//
// Every writer runs under the extract's advisory lock (load.js with_lock), so the read-merge-write never
// races; FOR UPDATE is a second guard.
const DERIVE_JOB = "philips_mri_derive";
const PENDING_FULL_DAYS = 31; // more pending days than this: the system is rebuilt in full (same result)
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

// pending + one system's days -> new pending (input not modified). Anything malformed becomes "full".
function merge_pending(pending, system_id, days) {
  const out = {};
  for (const [s, v] of Object.entries(pending || {})) out[s] = Array.isArray(v) ? [...v] : "full";
  if (!days.length || out[system_id] === "full") return out;
  if (!days.every((d) => DAY_RE.test(d))) { out[system_id] = "full"; return out; }
  const all = new Set([...(out[system_id] || []), ...days]);
  out[system_id] = all.size > PENDING_FULL_DAYS ? "full" : [...all].sort();
  return out;
}

// pending -> [{ system_id, scope: "full" | [days] }], systems sorted; malformed -> "full".
function scope_from_pending(pending) {
  return Object.keys(pending || {}).sort().map((s) => {
    const v = pending[s];
    return { system_id: s, scope: Array.isArray(v) && v.length && v.every((d) => DAY_RE.test(d)) ? [...v].sort() : "full" };
  });
}

async function read_pending(t, { lock = false } = {}) {
  const r = await t.oneOrNone(`SELECT last_run_stats -> 'pending' AS p FROM insight.job_state WHERE job_name = $1${lock ? " FOR UPDATE" : ""}`, [DERIVE_JOB]);
  return (r && r.p) || {};
}

async function record_pending(t, system_id, days) {
  if (!days.length) return null;
  const merged = merge_pending(await read_pending(t, { lock: true }), system_id, days);
  await t.none(
    `INSERT INTO insight.job_state (job_name, watermark_id, last_run_stats, updated_at)
     VALUES ($1, 0, jsonb_build_object('pending', $2::jsonb), now())
     ON CONFLICT (job_name) DO UPDATE SET
       last_run_stats = jsonb_set(coalesce(job_state.last_run_stats, '{}'::jsonb), '{pending}', $2::jsonb), updated_at = now()`,
    [DERIVE_JOB, JSON.stringify(merged)]);
  return merged;
}

module.exports = { merge_pending, scope_from_pending, read_pending, record_pending, DERIVE_JOB, PENDING_FULL_DAYS, DAY_RE };
