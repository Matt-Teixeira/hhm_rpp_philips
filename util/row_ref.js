// Run logs (util.app_run_logs.verbose_log) never carry device-log text: Philips MRI messages and CV memos can hold
// patient data (PLAN-PHILIPS-MRI-INSIGHTS.md §7). A note names a row by the given fields only (time, type, ids).
const row_ref = (r, keys) => r && Object.fromEntries(keys.map((k) => [k, r[k]]));

module.exports = row_ref;
