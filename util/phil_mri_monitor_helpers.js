// Philips MRI monitor aggregates (the legacy display tables). Codex MRI round 6 P2-6: an error is logged through
// safe_error only (a pg error carries the formatted query, with the device values) and thrown on, sanitised, so the
// aggregation fails and neither the cache nor the JSON row's state moves; notes carry no values.
const db = require("../utils/db/pg-pool");
const safe_error = require("./safe_error");

// An UPDATE must change a row (Codex MRI round 7 P2-3: db.none accepted zero rows, and the checkpoint moved with the
// aggregate never written). A dry run reports command DRY_RUN (util/dry_run.js) and is taken as done.
async function update_one(sql, values) {
  const r = await db.result(sql, values);
  if (!r || (r.command !== "DRY_RUN" && !(r.rowCount > 0))) throw new Error("no row updated");
  return r;
}
const [addLogEvent] = require("../utils/logger/log");
const {
  type: { I, W, E },
  tag: { cal, cat, det },
} = require("../utils/logger/enums");

async function getSystemDbData(job_id, run_log, sme) {
  let note = {
    job_id,
    sme,
  };
  try {
    await addLogEvent(I, run_log, "getSystemDbData", cal, note, null);
    const queryStr =
      "SELECT system_id, host_datetime FROM mag.philips_mri_monitoring_data_agg WHERE system_id = $1 ORDER BY host_datetime DESC LIMIT 1";

    return await db.any(queryStr, [sme]);
  } catch (error) {
    const safe = safe_error(error, "getSystemDbData");
    await addLogEvent(E, run_log, "getSystemDbData", cat, note, safe);
    throw safe;
  }
}

async function getExistingDates(run_log, sme) {
  try {
    const queryStr =
      "SELECT date FROM mag.philips_mri_monitoring_data_agg WHERE system_id = $1";
    const v = [sme];
    const systemDates = await db.any(queryStr, v);

    const systemDatesToArray = [];
    for await (const date of systemDates) {
      systemDatesToArray.push(date.date);
    }
    return systemDatesToArray;
  } catch (error) {
    const safe = safe_error(error, "getExistingDates");
    await addLogEvent(E, run_log, "getExistingDates", cat, { sme }, safe);
    throw safe;
  }
}

async function updateTable(run_log, col_name, arr) {
  try {
    if (arr[0] === -Infinity) return;
    const queryStr = `UPDATE mag.philips_mri_monitoring_data SET ${col_name} = $1 WHERE system_id = $2 AND date = $3`;
    await update_one(queryStr, arr);
  } catch (error) {
    const safe = safe_error(error, "updateTable");
    await addLogEvent(E, run_log, "updateTable", cat, { col_name }, safe);
    throw safe;
  }
}

async function updateTable_agg(run_log, col_name, arr) {
  try {
    if (arr[0] === -Infinity) return;
    const queryStr = `UPDATE mag.philips_mri_monitoring_data_agg SET ${col_name} = $1 WHERE system_id = $2 AND date = $3`;
    await update_one(queryStr, arr);
  } catch (error) {
    const safe = safe_error(error, "updateTable");
    await addLogEvent(E, run_log, "updateTable", cat, { col_name }, safe);
    throw safe;
  }
}

async function insertData_agg(run_log, col_name, arr) {
  try {
    if (arr[3] === -Infinity) return;
    const queryStr = `INSERT INTO mag.philips_mri_monitoring_data_agg(system_id, capture_datetime, host_datetime, date, ${col_name}) VALUES($1, $2, $3, $4, $5)`;
    await db.none(queryStr, arr);
  } catch (error) {
    let note = { col_name };
    const safe = safe_error(error, "insertData");
    await addLogEvent(E, run_log, "insertData", cat, note, safe);
    throw safe;
  }
}

async function insertData(run_log, col_name, arr) {
  try {
    if (arr[3] === -Infinity) return;
    const queryStr = `INSERT INTO mag.philips_mri_monitoring_data(system_id, host_datetime, date, ${col_name}) VALUES($1, $2, $3, $4)`;
    await db.none(queryStr, arr);
  } catch (error) {
    let note = { col_name };
    const safe = safe_error(error, "insertData");
    await addLogEvent(E, run_log, "insertData", cat, note, safe);
    throw safe;
  }
}

async function update_jsonb_state(run_log, sme, values) {
  let note = {
    sme,
    values,
  };
  try {
    await addLogEvent(I, run_log, "update_jsonb_state", det, note, null);
    // this system's capture only (round 7 P2-3: by time alone it could mark another system's capture processed)
    const queryStr = `UPDATE mag.philips_mri_json SET process_success = true WHERE capture_time = $1 AND system_id = $2`;
    await update_one(queryStr, [values[0], sme]);
  } catch (error) {
    const safe = safe_error(error, "update_jsonb_state");
    await addLogEvent(E, run_log, "update_jsonb_state", cat, note, safe);
    throw safe;
  }
}

async function get_captured_datetime_entry(run_log, sme, values) {
  let note = {
    sme,
    values,
  };
  try {
    await addLogEvent(
      I,
      run_log,
      "get_captured_datetime_entry",
      cat,
      note,
      null
    );
    // this system's row for the capture (round 7 P2-3: another system's row at the same instant chose the UPDATE)
    const queryStr = `SELECT * FROM mag.philips_mri_monitoring_data_agg WHERE capture_datetime = $1 AND system_id = $2`;
    const entry = await db.any(queryStr, [values[0], sme]);
    return entry;
  } catch (error) {
    const safe = safe_error(error, "get_captured_datetime_entry");
    await addLogEvent(E, run_log, "get_captured_datetime_entry", cat, note, safe);
    throw safe;
  }
}

async function insert_into_secondary_table(run_log, sme, col_name, values) {
  let note = {
    sme,
    col_name,
  };
  try {
    await addLogEvent(
      I,
      run_log,
      "insert_into_secondary_table",
      det,
      note,
      null
    );
    const queryStr = `INSERT INTO mag.philips_mri_monitoring_data_agg(system_id, capture_datetime, host_datetime, date, ${col_name}) VALUES($1, $2, $3, $4, $5)`;
    await db.none(queryStr, values);
    return;
  } catch (error) {
    const safe = safe_error(error, "insert_into_secondary_table");
    await addLogEvent(E, run_log, "insert_into_secondary_table", cat, note, safe);
    throw safe;
  }
}

async function update_secondary_table(run_log, sme, col_name, values) {
  let note = {
    sme,
    col_name,
  };
  try {
    await addLogEvent(I, run_log, "update_secondary_table", det, note, null);
    const queryStr = `UPDATE mag.philips_mri_monitoring_data_agg SET ${col_name} = $1 WHERE system_id = $2 AND capture_datetime = $3`;
    await update_one(queryStr, values);
    return;
  } catch (error) {
    const safe = safe_error(error, "update_secondary_table");
    await addLogEvent(E, run_log, "update_secondary_table", cat, note, safe);
    throw safe;
  }
}

module.exports = {
  getSystemDbData,
  getExistingDates,
  updateTable,
  insertData,
  update_jsonb_state,
  get_captured_datetime_entry,
  insert_into_secondary_table,
  update_secondary_table,
  updateTable_agg,
  insertData_agg
};
