("use strict");
const db = require("../../utils/db/pg-pool");
const { DateTime } = require("luxon");
const [addLogEvent] = require("../../utils/logger/log");
const safe_error = require("../../util/safe_error");
const {
  type: { I, W, E },
  tag: { cal, cat, det },
} = require("../../utils/logger/enums");

// -> the capture time, or null when the insert failed. The error is logged through safe_error only (Codex MRI round 5
// P1-1): pg-promise attaches the formatted query, which holds the monitor readings, to a database error.
async function insertJsonB(job_id, run_log, values_array) {
  const sme = values_array[0];
  let note = {
    job_id,
    sme,
  };

  try {
    await addLogEvent(I, run_log, "insertJsonB", cal, note, null);

    // capture_datetime
    const date = DateTime.local().toISO();
    values_array.unshift(date);
    const queryString =
      "INSERT INTO mag.philips_mri_json(capture_time, system_id, monitoring_data) VALUES($1, $2, $3)";

    await db.none(queryString, values_array);

    return date;
  } catch (error) {
    await addLogEvent(E, run_log, "insertJsonB", cat, note, safe_error(error, "insertJsonB"));
    return null;
  }
}

module.exports = insertJsonB;
