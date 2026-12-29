const {
  getRedisLine,
  updateRedisLine,
  set_monitor_mark
} = require("../redis/philips_monitoring");
const { read_monitor, line_hash, strip_nul, ANCHOR } = require("./monitor_read");
const execLastMod = require("../read/exec-file_last_mod");
const safe_error = require("../util/safe_error");
const [addLogEvent] = require("../utils/logger/log");
const {
  type: { I, W, E },
  tag: { cal, det, cat, seq, qaf }
} = require("../utils/logger/enums");

// Some monitor files hold runs of NUL bytes written by the device. A NUL in a run-log note breaks every
// reader of app_run_logs (jsonb refuses \u0000), so it is stripped before logging and before caching.
// The reads themselves are in ./monitor_read.js (by byte position: Codex MRI round 4 P1.1, P2.7).

// The line to cache after a read (Codex MRI round 2 P2.5): the last non-blank line OF THAT READ that carries a
// device time. null: the read has no such line (cache unchanged). read_monitor returns the same line with its
// position; this text form is kept for callers that have only the text.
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
  lastModPath = "./read/sh/get_file_last_mod.sh";

  // -> the read ({ text, line, pos }: monitor_read.js) of the whole file; undefined: it could not be read.
  // An error is logged through safe_error only (Codex MRI round 4 P1.1): no message, no path or value from it.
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
      return await read_monitor(complete_file_path, null);
    } catch (error) {
      await addLogEvent(
        E,
        this.run_log,
        "PHILIPS_MRI_MONITORING: get_all_monitor_data",
        cat,
        note,
        safe_error(error, "get_all_monitor_data")
      );
    }
  }

  // -> the anchor (the device time in the cached line), or with with_line { anchor, line, mark } (line: the cached
  // line without NULs or a trailing CR; mark: { pos } when the stored position was written with this line, else
  // null: Codex MRI round 4 P2.7); null: nothing cached (read the whole file); undefined: the cache could not be read
  // (skip the file, the pointer stays).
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

    const cached = await getRedisLine(this.sme, file.file_name, this.run_log, true);
    if (cached === undefined) return undefined;
    let last_line = strip_nul(cached.line);

    // The cached line is a device line: notes carry whether it exists, never its text (Codex MRI round 2 P1.4).
    note.has_line = !!last_line;
    note.has_mark = !!cached.mark;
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

    if (!with_line) return matched_last_line[0];
    const line = last_line.replace(/\r$/, "");
    const m = cached.mark;
    const mark = m && Number.isSafeInteger(m.pos) && Number.isSafeInteger(m.start) && m.pos > m.start && m.start >= 0 && m.h === line_hash(line)
      ? { pos: m.pos, start: m.start } : null;
    return { anchor: matched_last_line[0], line, mark };
  }

  // start / pos: the line's bytes in the file (read_monitor), stored next to it as its mark
  async update_redis_monitor_line(file_name, line, pos = null, start = null) {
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

      const mark = Number.isSafeInteger(pos) && Number.isSafeInteger(start) && pos > start && start >= 0 ? { pos, start, h: line_hash(line) } : null;
      return await updateRedisLine(this.sme, file_name, line, this.run_log, mark);
    } catch (error) {
      await addLogEvent(
        E,
        this.run_log,
        "PHILIPS_MRI_MONITORING: update_redis_monitor_line",
        cat,
        note,
        safe_error(error, "update_redis_monitor_line")
      );
      return false;
    }
  }

  // cached: get_redis_line(file, true). -> the read ({ text, line, pos }) of what follows the cached line; null:
  // nothing follows it; undefined: the file could not be read (the caller keeps the pointer). Nothing from the
  // cached line reaches a command, a note or an error (Codex MRI round 4 P1.1).
  // file_name: the cache key's file part (an unmarked cache verified by this read gets its mark: round 5 P2-2)
  async get_monitor_delta(complete_file_path, cached, file_name = null) {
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
      const read = await read_monitor(complete_file_path, cached);

      // A stored position that does not hold the cached line: the file was rotated, replaced or rewritten, or the
      // position was written with another line (a rollback to the old reader writes the line only).
      if (read.mark_failed) {
        await addLogEvent(
          W,
          this.run_log,
          "PHILIPS_MRI_MONITORING: get_monitor_delta",
          det,
          { job_id: this.job_id, sme: this.sme, file: complete_file_path, mode: read.mode,
            message: "Cached position does not hold the cached line (replaced, truncated or rewritten): reading after the first copy of that line, or the whole file" },
          null
        );
      }

      // The cached anchor is not in the file (Codex MRI-1-2 P2.10). It used to look like "no new data", and the caller
      // then moved the pointer to the file's last line: every line written since was skipped. The file was rotated,
      // replaced, or the anchor scrolled out of a rolling window: in each case every line in it is unread, so it is
      // read whole (as for a new system).
      if (read.mode === "lost") {
        await addLogEvent(
          W,
          this.run_log,
          "PHILIPS_MRI_MONITORING: get_monitor_delta",
          det,
          { job_id: this.job_id, sme: this.sme, file: complete_file_path,
            message: "Cached line not found in the file (rotated, replaced or scrolled out): reading the whole file" },
          null
        );
        return read;
      }

      // null: nothing but blank space follows the cached line. An old line-only cache the anchor found exactly gets
      // its mark now (round 5 P2-2), so the next read is by position.
      if (read.text.trim() === "") {
        if (read.verified && file_name) {
          await set_monitor_mark(this.sme, file_name, { ...read.verified, h: line_hash(cached.line) }, this.run_log);
        }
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

      note.mode = read.mode;
      await addLogEvent(I, this.run_log, "PHILIPS_MRI_MONITORING: get_monitor_delta", det, note, null);
      return read;
    } catch (error) {
      await addLogEvent(
        E,
        this.run_log,
        "PHILIPS_MRI_MONITORING: get_monitor_delta",
        cat,
        note,
        safe_error(error, "get_monitor_delta")
      );
    }
  }

  // Logcurrent.log
}

module.exports = PHILIPS_MRI_MONITORING;
module.exports.strip_nul = strip_nul;
module.exports.last_anchor_line = last_anchor_line;

// grep -P -na "2023-01-03\t15:38:35\t0\t00000\t " monitor_magnet_quench.dat | cut -d : -f 1
