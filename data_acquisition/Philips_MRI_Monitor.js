const {
  getRedisLine,
  cas_monitor_line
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

  // -> the anchor (the device time in the cached line; null: nothing cached, or no time in it); undefined: the cache
  // could not be read (skip the file, the pointer stays).
  // with_line: { anchor, line, mark, mark_state, expect } (undefined on failure). line: the cached line without NULs or
  // a trailing CR (null: nothing cached, read the whole file). mark_state (Codex MRI round 6 P2-2, P2-3): "valid" (mark
  // { pos, start } written with this line; {0, 0} is the reset mark), "none" (no mark stored: the old reader's cache)
  // or "bad" (a mark is stored but unparseable, or written with another line: the next read replays the file).
  // expect: the raw pair as read, for the conditional checkpoint.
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
    const last_line = cached.line === null ? null : strip_nul(cached.line);

    // The cached line is a device line: notes carry whether it exists, never its text (Codex MRI round 2 P1.4).
    note.has_line = !!last_line;
    note.has_mark = !!cached.has_mark;
    await addLogEvent(
      I,
      this.run_log,
      "PHILIPS_MRI_MONITORING: get_redis_line",
      det,
      note,
      null
    );

    const expect = cached.expect || { line: cached.line ?? "", mark: "" };
    if (last_line === null || last_line === "") return with_line ? { anchor: null, line: null, mark: null, mark_state: null, expect } : null;

    const matched_last_line = last_line.match(ANCHOR);
    const line = last_line.replace(/\r$/, "");
    const m = cached.mark;
    const valid = m && Number.isSafeInteger(m.pos) && Number.isSafeInteger(m.start) && m.start >= 0 &&
      (m.pos > m.start || (m.pos === 0 && m.start === 0)) && m.h === line_hash(line);
    const mark_state = valid ? "valid" : cached.has_mark ? "bad" : "none";

    if (!matched_last_line && mark_state !== "valid") {
      let note = {
        job_id: this.job_id,
        sme: this.sme,
        file: file.file_name,
        message: "No device time in the cached line and no usable position; reading the whole file",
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
      if (!with_line) return null;
    }

    if (!with_line) return matched_last_line[0];
    return { anchor: matched_last_line ? matched_last_line[0] : null, line, mark: valid ? { pos: m.pos, start: m.start } : null, mark_state, expect };
  }

  // The checkpoint after the rows of a read are stored: the line, with its bytes (start / pos) as its mark, written
  // only if the cache still holds `expect` (get_redis_line). -> "ok" | "changed" | "failed" (redis/philips_monitoring.js)
  async update_redis_monitor_line(file_name, line, pos, start, expect) {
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
      if (!(Number.isSafeInteger(pos) && Number.isSafeInteger(start) && pos > start && start >= 0)) return "failed";
      return await cas_monitor_line(this.sme, file_name, expect, line, { pos, start, h: line_hash(line) }, this.run_log);
    } catch (error) {
      await addLogEvent(
        E,
        this.run_log,
        "PHILIPS_MRI_MONITORING: update_redis_monitor_line",
        cat,
        note,
        safe_error(error, "update_redis_monitor_line")
      );
      return "failed";
    }
  }

  // cached: get_redis_line(file, true) (line null: the whole file). -> the read ({ text, line, start, pos }) of the
  // complete lines after the cached one; null: there are none; undefined: the file could not be read (the caller keeps
  // the pointer). Nothing from the cached line reaches a command, a note or an error (Codex MRI round 4 P1.1).
  // file_name: the cache key's file part, for the idle checkpoint (round 6 P2-2 to P2-4)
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

      // A stored position that does not hold the cached line: the file was rotated, replaced, truncated or rewritten,
      // or the position belongs to another line (a rollback to the old reader writes the line only). The file is read
      // whole (Codex MRI round 6 P2-2: text cannot prove which copy of a line was stored).
      if (read.mark_failed) {
        await addLogEvent(
          W,
          this.run_log,
          "PHILIPS_MRI_MONITORING: get_monitor_delta",
          det,
          { job_id: this.job_id, sme: this.sme, file: complete_file_path, mode: read.mode,
            message: "Cached position does not hold the cached line (replaced, truncated or rewritten): reading the whole file" },
          null
        );
      } else if (read.mode === "lost") {
        // An unmarked cache whose line and time are not in the file (Codex MRI-1-2 P2.10): rotated, replaced or
        // scrolled out. Every line in it is unread, so it is read whole (as for a new system).
        await addLogEvent(
          W,
          this.run_log,
          "PHILIPS_MRI_MONITORING: get_monitor_delta",
          det,
          { job_id: this.job_id, sme: this.sme, file: complete_file_path,
            message: "Cached line not found in the file (rotated, replaced or scrolled out): reading the whole file" },
          null
        );
      }

      // null: no complete line to read. The boundary this read resolved is still stored, conditionally (Codex MRI
      // round 6 P2-2, P2-3, P2-4): an unmarked cache gets its boundary line and mark, so the time is not used again;
      // a failed mark gets the reset mark (read from the start), so it cannot become usable again after a truncation.
      if (read.text.trim() === "") {
        if (file_name && cached && cached.expect) {
          let cp = null;
          if (read.verified) cp = { line: read.verified.line, start: read.verified.start, pos: read.verified.pos };
          else if (read.mark_failed && cached.line) cp = { line: cached.line, start: 0, pos: 0 };
          if (cp) {
            const line = strip_nul(cp.line);
            const r = await cas_monitor_line(this.sme, file_name, cached.expect, line,
              { pos: cp.pos, start: cp.start, h: line_hash(line) }, this.run_log);
            if (r !== "ok") {
              await addLogEvent(W, this.run_log, "PHILIPS_MRI_MONITORING: get_monitor_delta", det,
                { job_id: this.job_id, sme: this.sme, file: complete_file_path, result: r,
                  message: "Idle checkpoint not written: the next read resolves the cache again" }, null);
            }
          }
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
