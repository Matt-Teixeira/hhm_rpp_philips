// RMMU short files -> mag.philips_mri_rmmu_short: the shared per-file loop in rmmu_files.js
// (PLAN-PHILIPS-MRI-INSIGHTS.md §7).
const { run_rmmu } = require("./rmmu_files");

async function phil_mri_rmmu_short(System) {
  return run_rmmu(System, "short");
}

module.exports = phil_mri_rmmu_short;
