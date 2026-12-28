const pgp = require("pg-promise")();
const db = require("../../../utils/db/pg-pool");
const fsp = require("node:fs").promises;
const { philips_re } = require("../../../parse/parsers");
const mapDataToSchema = require("../../../persist/map-data-to-schema");
const { phil_mri_rmmu_short_schema } = require("../../../persist/pg-schemas");
const generateDateTime = require("../../../processing/date_processing/generateDateTimes");
const execLastMod = require("../../../read/exec-file_last_mod");
const {
  pg_column_sets: pg_cs
} = require("../../../utils/db/sql/pg-helpers_hhm");

const { dt_now } = require("../../../util/dates");

async function phil_mri_rmmu_short(System) {
  const capture_datetime = dt_now();

  const parsers = System.file_config.parsers;
  const data = [];
  const lastModPath = "./read/sh/get_dir_last_mod.sh";

  let note = {
    job_id: System.job_id,
    sme: System.sme,
    file: System.file_config
  };

  try {
    await System.addLogEvent(
      System.I,
      System.run_log,
      "phil_mri_rmmu_short",
      System.cal,
      note,
      null
    );

    // ** Start Data Acquisition

    await System.get_directory_files();

    // No rmmu_short files in directory
    if (System.files_in_dir.length === 0) {
      const file_mod_datetime = await execLastMod(lastModPath, [
        System.sysConfigData.debian_server_path,
        "rmmu_short"
      ]);

      note.path = System.directory_path;
      note.last_mod = file_mod_datetime;
      note.message = "No new files detected";

      await System.addLogEvent(
        System.W,
        System.run_log,
        "phil_mri_rmmu_short",
        System.det,
        note,
        null
      );
      return;
    }

    // Get cached last file in directory from Redis
    await System.get_last_file_parsed("last_rmmu_short_file");

    // Set last file in rmmu directory
    System.update_files_to_process();

    // ** End Data Acquisition

    // Loops through each file in the dir
    for await (const file of System.files_in_dir) {
      // One file at a time (PLAN-PHILIPS-MRI-INSIGHTS.md §7): a file's records only, its bad records dropped and
      // counted, an empty file skipped, and the cache moved to THIS file once it is stored. A file that cannot be
      // parsed is logged and passed (it used to stop the job on every capture, blocking every later file); a
      // file that cannot be STORED stops the loop with the cache on the last stored file, so the next capture
      // retries it.
      data.length = 0;
      let skipped_records = 0;
      let storing = false;
      try {
        const complete_file_path = `${System.directory_path}/${file}`;
        const fileData = (await fsp.readFile(complete_file_path)).toString();

        // ** Begin Parse

        let matches = fileData.matchAll(philips_re.mri[parsers[0]]);
        if (!matches) {
          let note = {
            job_id: System.job_id,
            sme: System.sme,
            file: System.file_config,
            re: `${philips_re.mri[parsers[0]]}`,
            message: "NO MATCH FOUND"
          };

          await System.addLogEvent(
            System.W,
            System.run_log,
            "phil_mri_rmmu_short",
            System.det,
            note,
            null
          );
        }
        let metaData = fileData.match(philips_re.mri[parsers[1]]);

        // Loops through each match in 1 file in dir
        for await (const match of matches) {
          if (!match) {
            let note = {
              job_id: System.job_id,
              sme: System.sme,
              file: System.file_config,
              message: "NO MATCH FOUND"
            };

            await System.addLogEvent(
              System.W,
              System.run_log,
              "phil_mri_rmmu_short",
              System.det,
              note,
              null
            );
            continue;
          }
          match.groups.system_id = System.sme;
          match.groups.system_reference_number =
            metaData.groups.system_reference_number;
          match.groups.hospital_name = metaData.groups.hospital_name;
          match.groups.serial_number_magnet =
            metaData.groups.serial_number_magnet;
          match.groups.serial_number_meu = metaData.groups.serial_number_meu;

          const date = `${match.groups.year}-${match.groups.mo}-${match.groups.dy}`;
          const time = `${match.groups.hr}:${match.groups.mn}:${match.groups.ss}.${match.groups.hs}`;

          const dtObject = await generateDateTime(
            System.job_id,
            match.groups.system_id,
            System.file_config.pg_tables[0],
            date,
            time,
            System.sysConfigData.time_zone_id
          );

          if (dtObject === null) {
            note.file = file;
            note.date = date;
            note.time = time;
            await System.addLogEvent(
              System.W,
              System.run_log,
              "phil_mri_rmmu_short",
              System.det,
              note,
              null
            );
            skipped_records++;
            continue;
          }

          match.groups.host_datetime = dtObject;
          match.groups.capture_datetime = capture_datetime;

          data.push(match.groups);
        }

        const mappedData = mapDataToSchema(data, phil_mri_rmmu_short_schema);

        // console.log("\nmappedData - rmmu_short");
        // console.log(System.sme);
        // console.log(mappedData[mappedData.length - 1]);

        // ** End Parse

        // ** Begin Persist

        if (mappedData.length) {
          const query = pgp.helpers.insert(
            mappedData,
            pg_cs.mag.philips.rmmu_short
          );

          storing = true;
          await db.any(query);
          storing = false;
        }

        // ** End Persist

        note.file = file;
        note.number_of_rows = mappedData.length;
        note.first_row = mappedData[0];
        note.last_row = mappedData[mappedData.length - 1];
        note.skipped_records = skipped_records;
        note.message = mappedData.length ? "Successful Insert" : "No records to insert";

        await System.addLogEvent(
          System.I,
          System.run_log,
          "phil_mri_rmmu_short",
          System.det,
          note,
          null
        );

        // Cache last file parsed
        await System.cache_last_file_name(
          file,
          "last_rmmu_short_file"
        );

      } catch (error) {
        const stored_note = { job_id: System.job_id, sme: System.sme, file };
        if (storing) {
          stored_note.message = "File not stored; the next capture retries it";
          await System.addLogEvent(System.E, System.run_log, "phil_mri_rmmu_short", System.cat, stored_note, error);
          break;
        }
        stored_note.message = "File could not be parsed; passed";
        await System.addLogEvent(System.W, System.run_log, "phil_mri_rmmu_short", System.cat, stored_note, error);
        await System.cache_last_file_name(file, "last_rmmu_short_file");
      }
    }

    return;
  } catch (error) {
    console.log(error);
    await System.addLogEvent(
      System.E,
      System.run_log,
      "phil_mri_rmmu_short",
      System.cat,
      note,
      error
    );
  }
}

module.exports = phil_mri_rmmu_short;
