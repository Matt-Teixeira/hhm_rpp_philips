const { philips_re } = require("../../../parse/parsers");
const insertJsonB = require("../../../processing/phil_mri_monitor_data/bulk_jsonb_insert");
const { does_file_exist, getLastModifiedTime } = require("../../../util");
const { push_file_dt_queue } = require("../../../redis/redisHelpers");
const safe_error = require("../../../util/safe_error");
const [addLogEvent] = require("../../../utils/logger/log");
const {
  type: { I, W, E },
  tag: { cal, cat, det }
} = require("../../../utils/logger/enums");

async function phil_mri_monitor(System, directory) {
  try {
    const jsonData = {};
    let redis_cache = [];

    // Loop through monitoring files in monitoring directory
    for await (const file of directory) {
      const complete_file_path = `${System.sysConfigData
        .debian_server_path}/monitoring/${file.file_name}`;
      let note = {
        job_id: System.job_id,
        sme: System.sme,
        file: file
      };

      // Check file existance
      const file_present = await does_file_exist(complete_file_path);
      // If not found - log and skip this file's iteration
      if (!file_present) {
        let note = {
          job_id: System.job_id,
          sme: System.sme,
          file: file,
          message: "File not found."
        };
        await addLogEvent(
          I,
          System.run_log,
          "phil_mri_monitor",
          det,
          note,
          null
        );
        continue;
      }

      

      const last_mod = (await getLastModifiedTime(
        complete_file_path
      )).toISOString();

      const file_metadata = {
        system_id: System.sme,
        file_name: file.file_name,
        last_mod,
        source: "hhm"
      };

      await push_file_dt_queue(System.run_log, file_metadata);

      await addLogEvent(I, System.run_log, "phil_mri_monitor", det, note, null);
      //if (file.file_name === "monitor_System_TempTechRoom.dat") {
      // Remove .dat from file. EX: "monitor_magnet_quench.dat"
      const fileName = file.file_name.split(".")[0];

      const cached = await System.get_redis_line(file, true);

      // The cache could not be read: skip the file (reading it whole would store every line again).
      if (cached === undefined) {
        note.message = "Cache could not be read; the file is skipped";
        await addLogEvent(W, System.run_log, "phil_mri_monitor", det, note, null);
        continue;
      }

      // { text, line, start, pos, expect } (data_acquisition/monitor_read.js): the complete lines after the cached one
      // (cached.line null: the whole file, a new system). null: none, the cache stays as it is (Codex MRI round 2 P2.5).
      const read = await System.get_monitor_delta(complete_file_path, cached, file.file_name);
      if (read === null || read === false) continue; // false: a failed mark could not be reset (logged)

      // The file could not be read: the pointer stays, the next capture retries.
      if (read === undefined) {
        note.message = "File could not be read; the pointer stays";
        await addLogEvent(W, System.run_log, "phil_mri_monitor", det, note, null);
        continue;
      }

      const file_data = read.text;

      const rows = [];
      for (const match of file_data.matchAll(philips_re.mri.monitor[file.parsers[0]])) {
        if (!match.groups.host_time) match.groups.host_time = "00:00:01";
        rows.push({ ...match.groups });
      }

      // No row parsed (Codex MRI round 6 P2-1: an empty array reached the aggregator, which failed on its first element
      // and blocked every file's checkpoint): the file is left out of the insert and the cache, and read again next time.
      if (rows.length === 0) {
        note.re = `${philips_re.mri.monitor[file.parsers[0]]}`;
        note.message = "NO MATCH FOUND";
        await addLogEvent(W, System.run_log, "phil_mri_monitor", det, note, null);
        continue;
      }

      jsonData[fileName] = rows;
      // The line to cache once the rows are stored: the last one of THIS read (P2.5), not the file's tail later, with
      // its bytes as the mark (Codex MRI round 4 P2.7) and the cache pair it must replace (round 6 P2-3; the reset pair
      // after a failed mark, round 7 P2-1).
      if (read.line !== null) redis_cache.push({ file_name: file.file_name, line: read.line, pos: read.pos, start: read.start, expect: read.expect });
    }

    // Skip db insert step if no new data was pushed into jsonData{}
    if (Object.keys(jsonData).length === 0) {
      let note = {
        job_id: System.job_id,
        sme: System.sme,
        message: "No new monitoring data found."
      };
      await addLogEvent(W, System.run_log, "phil_mri_monitor", det, note, null);
      return [null, null, null];
    }

    const date = await insertJsonB(System.job_id, System.run_log, [
      System.sme,
      jsonData
    ]);

    // The insert failed (logged, sanitised, by the helper): no aggregation, and the cache stays where it is, so the
    // next capture reads the same lines (Codex MRI round 5 P1-1)
    if (!date) return [null, null, null];

    // send data to be aggregated
    return [jsonData, date, redis_cache];
  } catch (error) {
    let note = {
      job_id: System.job_id,
      sme: System.sme
    };
    // safe_error only (Codex MRI round 4 P1.1): an error here can carry device text
    await addLogEvent(E, System.run_log, "phil_mri_monitor", cat, note, safe_error(error, "phil_mri_monitor"));
  }
}

module.exports = phil_mri_monitor;

/* FILES
monitor_cryocompressor_cerr -
monitor_cryocompressor_palm -
monitor_cryocompressor_talm -
monitor_cryocompressor_time_status -
monitor_magnet_helium_level_value -
monitor_magnet_lt_boiloff -
monitor_magnet_pressure_dps -
monitor_magnet_quench -
monitor_System_HumTechRoom
monitor_System_TempTechRoom
monitor_magnet_pressure_avg
*/
