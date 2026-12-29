const philMonitorTableUpdate = require("./index");
const safe_error = require("../../../util/safe_error");
const [addLogEvent] = require("../../../utils/logger/log");
const {
  type: { I, W, E },
  tag: { cal, cat, det },
} = require("../../../utils/logger/enums");

async function updatePhilMriTable(
  job_id,
  sme,
  file_config,
  data,
  date,
  run_log,
  time_zone_id
) {
  let note = {
    job_id,
    sme,
    file: file_config.file_name,
  };
  try {
    await addLogEvent(I, run_log, "updatePhilMriTable", cal, note, null);

    const col_name = file_config.column_name;

    let successful_agg = await philMonitorTableUpdate(
      job_id,
      sme,
      col_name,
      file_config,
      data,
      date,
      run_log,
      time_zone_id
    );

    return successful_agg;
  } catch (error) {
    await addLogEvent(E, run_log, "updatePhilMriTable", cat, note, safe_error(error, "updatePhilMriTable"));
    return false;
  }
}

module.exports = updatePhilMriTable;
