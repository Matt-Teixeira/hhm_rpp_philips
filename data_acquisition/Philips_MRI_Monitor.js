const fs = require("node:fs").promises;
const {
  getRedisLine,
  updateRedisLine
} = require("../redis/philips_monitoring");
const exec_monitor_delta = require("../read/exec-monitor_delta");
const execLastMod = require("../read/exec-file_last_mod");
const [addLogEvent] = require("../utils/logger/log");
const {
  type: { I, W, E },
  tag: { cal, det, cat, seq, qaf }
} = require("../utils/logger/enums");

// Some monitor files hold runs of NUL bytes written by the device. A NUL in a run-log note breaks every
// reader of app_run_logs (jsonb refuses \u0000), so it is stripped before logging and before caching.
// Parsing is unchanged: the delta is found from the datetime matched out of the cached line.
const strip_nul = (s) => (typeof s === "string" ? s.replace(/\u0000/g, "") : s);

// The device time get_redis_line matches out of a cached line (the delta's anchor).
const ANCHOR = /\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}|\d+-[A-Z]+-\d{4}\s+(-)?\d+|\d{4}-\d{2}-\d{2}\s+\d{2}:\d+/;

// The line to cache after a read (Codex MRI round 2 P2.5): the last non-blank line OF THAT READ that carries a
// device time. It used to be a separate `tail -1` after the insert, which cached a line appended in between, so the
// next delta started after it and the line was never stored. null: the read has no such line (cache unchanged).
function last_anchor_line(text) {
  if (typeof text !== "string") return null;
  const lines = strip_nul(text).split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].trim() !== "" && ANCHOR.test(lines[i])) return lines[i];
  return null;
}

class PHILIPS_MRI_MONITORING {
  constructor(job_id, sysConfigData, run_log) {
    this.job_id = job_id;
    this.run_log = run_log;
    this.sysConfigData = sysConfigData;
    this.sme = this.sysConfigData.id;
  }

  exec_tail_path = "./read/sh/tail_late_line.sh";
  exec_monitor_delta_path = "./read/sh/get_monitor_delta.sh";
  lastModPath = "./read/sh/get_file_last_mod.sh";

  async get_all_monitor_data(complete_file_path) {
    let note = {
      job_id: this.job_id,
      sme: this.sme,
      file: complete_file_path
    };
    try {
      await addLogEvent(
        I,
        this.run_log,
        "PHILIPS_MRI_MONITORING: get_all_monitor_data",
        cal,
        note,
        null
      );
      const file_data = await fs.readFile(complete_file_path);
      // NULs removed as get_monitor_delta.sh removes them, so both paths parse the same lines
      return strip_nul(file_data.toString());
    } catch (error) {
      await addLogEvent(
        E,
        this.run_log,
        "PHILIPS_MRI_MONITORING: get_all_monitor_data",
        cat,
        note,
        error
      );
    }
  }

  // -> the anchor (the device time in the cached line), or with with_line { anchor, line } (line: the cached line
  // without NULs or a trailing CR, which get_monitor_delta matches whole: Codex MRI round 3 P2.5); null: nothing
  // cached (read the whole file); undefined: the cache could not be read (skip the file, the pointer stays).
  async get_redis_line(file, with_line = false) {
    let note = {
      job_id: this.job_id,
      sme: this.sme,
      file: file.file_name
    };

    await addLogEvent(
      I,
      this.run_log,
      "PHILIPS_MRI_MONITORING: get_redis_line",
      cal,
      note,
      null
    );

    let last_line = strip_nul(
      await getRedisLine(this.sme, file.file_name, this.run_log)
    );
    if (last_line === undefined) return undefined;

    // The cached line is a device line: notes carry whether it exists, never its text (Codex MRI round 2 P1.4).
    note.has_line = !!last_line;
    await addLogEvent(
      I,
      this.run_log,
      "PHILIPS_MRI_MONITORING: get_redis_line",
      det,
      note,
      null
    );

    if (last_line === null || last_line === "") return null;

    const matched_last_line = last_line.match(ANCHOR);

    if (!matched_last_line) {
      let note = {
        job_id: this.job_id,
        sme: this.sme,
        file: file.file_name,
        message: "No device time in the cached line; reading the whole file",
        line_length: last_line.length
      };
      await addLogEvent(
        W,
        this.run_log,
        "PHILIPS_MRI_MONITORING: get_redis_line",
        det,
        note,
        null
      );
      return null;
    }

    return with_line ? { anchor: matched_last_line[0], line: last_line.replace(/\r$/, "") } : matched_last_line[0];
  }

  async update_redis_monitor_line(file_name, line) {
    line = strip_nul(line);
    let note = {
      job_id: this.job_id,
      sme: this.sme,
      file: file_name,
      line_length: typeof line === "string" ? line.length : null
    };
    try {
      await addLogEvent(
        I,
        this.run_log,
        "PHILIPS_MRI_MONITORING: update_redis_monitor_line",
        cal,
        note,
        null
      );

      await updateRedisLine(this.sme, file_name, line, this.run_log);
    } catch (error) {
      await addLogEvent(
        E,
        this.run_log,
        "PHILIPS_MRI_MONITORING: update_redis_monitor_line",
        cat,
        note,
        error
      );
    }
  }

  async get_monitor_delta(complete_file_path, last_line, full_line = null) {
    let note = {
      job_id: this.job_id,
      sme: this.sme,
      file: complete_file_path
    };

    try {
      await addLogEvent(
        I,
        this.run_log,
        "PHILIPS_MRI_MONITORING: get_monitor_delta",
        cal,
        note,
        null
      );
      // Gets delta based on last line parsed and cached in redis
      const delta = await exec_monitor_delta(
        this.job_id,
        this.exec_monitor_delta_path,
        full_line ? [last_line, complete_file_path, full_line] : [last_line, complete_file_path]
      );

      // The cached anchor is not in the file (Codex MRI-1-2 P2.10). It used to look like "no new data", and the caller
      // then moved the pointer to the file's last line: every line written since was skipped. The file was rotated,
      // replaced, or the anchor scrolled out of a rolling window: in each case every line in it is unread, so it is
      // read whole (as for a new system). A duplicate is possible only if the anchor text vanished from an
      // otherwise unchanged file; a gap is not.
      if (!delta.found) {
        await addLogEvent(
          W,
          this.run_log,
          "PHILIPS_MRI_MONITORING: get_monitor_delta",
          det,
          { job_id: this.job_id, sme: this.sme, file: complete_file_path,
            message: "Cached line not found in the file (rotated, replaced or scrolled out): reading the whole file" },
          null
        );
        return this.get_all_monitor_data(complete_file_path);
      }

      // null: the anchor was found and nothing follows it
      if (delta.data === "") {
        // Get file's last mod datetime
        const file_mod_datetime = await execLastMod(this.lastModPath, [
          complete_file_path
        ]);
        note.data = null;
        note.message = "File does not have new data";
        note.last_mod = file_mod_datetime;
        await addLogEvent(
          I,
          this.run_log,
          "PHILIPS_MRI_MONITORING: get_monitor_delta",
          det,
          note,
          null
        );

        return null;
      }

      return delta.data;
    } catch (error) {
      // the file could not be read: undefined, and the caller keeps the pointer
      console.log(error);
      await addLogEvent(
        E,
        this.run_log,
        "PHILIPS_MRI_MONITORING: get_monitor_delta",
        cat,
        note,
        error
      );
    }
  }

  // Logcurrent.log
}

module.exports = PHILIPS_MRI_MONITORING;
module.exports.strip_nul = strip_nul;
module.exports.last_anchor_line = last_anchor_line;

// grep -P -na "2023-01-03\t15:38:35\t0\t00000\t " monitor_magnet_quench.dat | cut -d : -f 1
