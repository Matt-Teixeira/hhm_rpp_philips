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

      // { text, line, pos } (data_acquisition/monitor_read.js). null cache: a new system, read the whole file.
      let read;
      if (cached === null) {
        read = await System.get_all_monitor_data(complete_file_path);
      } else {
        read = await System.get_monitor_delta(complete_file_path, cached, file.file_name);

        // null: nothing follows the cached line (a missing one reads the whole file, and a read failure is
        // undefined: Codex MRI-1-2 P2.10). The cache stays as it is (Codex MRI round 2 P2.5).
        if (read === null) continue;
      }

      // The file could not be read: the pointer stays, the next capture retries.
      if (read === undefined) {
        note.message = "File could not be read; the pointer stays";
        await addLogEvent(
          W,
          System.run_log,
          "phil_mri_monitor",
          det,
          note,
          null
        );
        continue;
      }
      const file_data = read.text;

      const matches = file_data.matchAll(
        philips_re.mri.monitor[file.parsers[0]]
      );

      if (!matches) {
        note.re = `${philips_re.mri.monitor[file.parsers[0]]}`;
        note.message = "NO MATCH FOUND";

        await addLogEvent(
          W,
          System.run_log,
          "phil_mri_monitor",
          det,
          note,
          null
        );
        continue;
      }

      jsonData[fileName] = [];
      for (let match of matches) {
        if (!match.groups.host_time) match.groups.host_time = "00:00:01";
        jsonData[fileName].push({ ...match.groups });
      }
      // The line to cache once the rows are stored: the last one of THIS read (P2.5), not the file's tail later, with
      // the byte position just after it (Codex MRI round 4 P2.7).
      if (read.line !== null) redis_cache.push({ file_name: file.file_name, line: read.line, pos: read.pos, start: read.start });
      //await System.get_last_monitor_line(complete_file_path, file.file_name);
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
