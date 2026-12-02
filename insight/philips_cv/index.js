"use strict";
// The Philips CV insight stage (PLAN-PHILIPS-CV-INSIGHTS.md §10), called from the root index.js after the
// PHILIPS_CV system loop, before the run log is written:
//
//   await run_philips_cv_insight(run_log, addLogEvent)
//
// - Off unless INSIGHT_PHILIPS_CV_ENABLED=true (exactly; Q48), and always off under DRY_RUN: the stage's own
//   pool (insight/db.js) sets its own `options`, which override the read-only PGOPTIONS util/dry_run.js
//   installs (§10.1). Off, it returns at once: it loads no module (not even the wrapper), opens no
//   connection and logs nothing, so the PHILIPS_CV run is exactly what it was before.
// - On: the vendored shared wrapper (../stage_wrapper.js, byte-identical to hhm_rpp_ge's: never rejects, its
//   own insight_writer pool, bounded times, a 5-minute deadline, the insight_philips_cv lock, preflight WARN
//   and skip) runs ./stage.js: reconcile (when due) -> extract (one batch) -> derive. Each step's counts and
//   ms go to run_log.

const FUNC = "run_philips_cv_insight";
const APP_NAME = "insight_philips_cv_stage";
const LABEL = "Philips CV insight";

// The switch first: util/dry_run is only loaded when the switch is on (it is already loaded by index.js).
const enabled = () => process.env.INSIGHT_PHILIPS_CV_ENABLED === "true";
const dry_run = () => require("../../util/dry_run").isDryRun();

// deps (tests only): { connect, stage, deadline_ms, wrapper }
async function run_philips_cv_insight(run_log, addLogEvent, deps = {}) {
  if (!enabled()) return { skipped: "disabled" };
  let log = addLogEvent; // until ./safe_error has loaded (its own require can't fail in a deployed checkout)
  try {
    if (dry_run()) return { skipped: "dry_run" };
    // every event through the mask: connection errors carry the DB host / IP in their message (Codex CV-5 P2-1)
    log = require("./safe_error").safe_logger(addLogEvent);
    const { run_insight_stage } = deps.wrapper || require("../stage_wrapper");
    return await run_insight_stage({ func: FUNC, app_name: APP_NAME, label: LABEL, load_stage: () => require("./stage") },
      run_log, log, deps);
  } catch (e) {
    // only a failed require gets here (the wrapper never rejects)
    try {
      await log("ERROR", run_log, FUNC, "CATCH", { step: "stage" }, e);
    } catch (_) {
      // logging must never fail the PHILIPS_CV run
    }
    return { error: e.message };
  }
}

module.exports = { run_philips_cv_insight, enabled, FUNC, APP_NAME, LABEL };
