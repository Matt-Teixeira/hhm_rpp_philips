const System = require("./System");
const fs = require("node:fs");
const readline = require("readline");
const {
  getRedisFileSize,
  getCurrentFileSize,
  setRedisFileSize,
} = require("../redis/redisHelpers");
const execLastMod = require("../read/exec-file_last_mod");
const execFileLineRange = require("../read/exec-line_range");
const util = require("node:util");
const exec = util.promisify(require("node:child_process").exec);

class PHILIPS_MRI_LOGCURRENT extends System {
  constructor(sysConfigData, file_config, job_id, run_log, file_prop_name) {
    super(sysConfigData, file_config, job_id, run_log);
    this.file_config_prop_name = file_prop_name;
    this.complete_file_path = `${sysConfigData.debian_server_path}/${file_config.file_name}`;
  }

  updateSizePath = "./read/sh/readFileSize.sh";
  fileSizePath = "./read/sh/readFileSize.sh";
  tailPath = "./read/sh/tail.sh";
  lastModPath = "./read/sh/get_file_last_mod.sh";
  line_range_path = "./read/sh/get_line_range.sh";

  prev_file_size;
  current_file_size;
  delta;
  file_data_type;
  file_data;
  // The byte offset after the last complete line read this capture (Codex MRI-1-2 P3.1). updateRedisFileSize()
  // stores it, not a fresh stat: bytes appended while the capture runs, and a line still being written, are read
  // next time instead of being acknowledged unread.
  read_upto = null;

  async getRedisFileSize() {
    let note = {
      job_id: this.job_id,
      sme: this.sme,
      file: this.file_config,
    };
    try {
      this.prev_file_size = await getRedisFileSize(
        this.sme,
        this.file_config.file_name,
        this.run_log
      );

      note.prev_file_size = this.prev_file_size;
      await this.addLogEvent(
        this.I,
        this.run_log,
        "PHILIPS_MRI_LOGCURRENT: getRedisFileSize",
        this.det,
        note,
        null
      );
    } catch (error) {
      console.log(error);
      await this.addLogEvent(
        this.E,
        this.run_log,
        "PHILIPS_MRI_LOGCURRENT: getRedisFileSize",
        this.cat,
        note,
        error
      );
    }
  }

  async getCurrentFileSize() {
    let note = {
      job_id: this.job_id,
      sme: this.sme,
      file: this.file_config,
    };

    try {
      this.current_file_size = await getCurrentFileSize(
        this.sme,
        this.fileSizePath,
        this.sysConfigData.debian_server_path,
        this.file_config.file_name,
        this.run_log
      );
      note.current_file_size = this.current_file_size;

      await this.addLogEvent(
        this.I,
        this.run_log,
        "PHILIPS_MRI_LOGCURRENT: getCurrentFileSize",
        this.det,
        note,
        null
      );
    } catch (error) {
      console.log(error);
      await this.addLogEvent(
        this.E,
        this.run_log,
        "PHILIPS_MRI_LOGCURRENT: getCurrentFileSize",
        this.cat,
        note,
        error
      );
    }
    let isFile = this.checkFileExists();
    if (!isFile) return null;
    this.getFileSizeDelta();
  }

  checkFileExists() {
    let note = {
      job_id: this.job_id,
      sme: this.sme,
      file: this.file_config.file_name,
    };
    try {
      if (!this.current_file_size) {
        note.message = "no such file or directory";
        this.addLogEvent(
          this.W,
          this.run_log,
          "PHILIPS_MRI_LOGCURRENT: checkFileExists",
          this.cat,
          note,
          null
        );
        return false;
      }
      return true;
    } catch (error) {
      console.log(error);
      this.addLogEvent(
        this.E,
        this.run_log,
        "PHILIPS_MRI_LOGCURRENT: checkFileExists",
        this.cat,
        note,
        error
      );
    }
  }

  getFileSizeDelta() {
    let note = {
      job_id: this.job_id,
      sme: this.sme,
      file: this.file_config.file_name,
    };

    this.delta = this.current_file_size - this.prev_file_size;
    note.delta = this.delta;

    this.addLogEvent(
      this.I,
      this.run_log,
      "PHILIPS_MRI_LOGCURRENT: getFileSizeDelta",
      this.det,
      note,
      null
    );
  }

  // Stores read_upto, the offset after the last complete line this capture consumed (Codex MRI-1-2 P3.1). Nothing
  // complete read (read_upto null: a delta that is all one unfinished line, a short file after a rotation, no read
  // at all) is a no-op: the cached offset stays where it was (Codex MRI round 2 P1.1). It used to fall back to a
  // fresh stat and acknowledge the unfinished record, so the next capture started inside it.
  async updateRedisFileSize() {
    let note = {
      job_id: this.job_id,
      sme: this.sme,
      file: this.file_config.file_name,
    };
    try {
      if (!Number.isFinite(this.read_upto)) {
        note.message = "No complete line read; the cached offset stays";
        await this.addLogEvent(this.I, this.run_log, "PHILIPS_MRI_LOGCURRENT: updateRedisFileSize", this.det, note, null);
        return;
      }
      // the same key and meaning as before (bytes of the file already parsed), now the exact offset read
      await setRedisFileSize(this.sme, this.file_config.file_name, this.read_upto, this.run_log);
    } catch (error) {
      console.log(error);
      this.addLogEvent(
        this.I,
        this.run_log,
        "PHILIPS_MRI_LOGCURRENT: updateRedisFileSize",
        this.cat,
        note,
        error
      );
    }
  }

  async getFileLineCount() {
    const { stdout, stderr } = await exec(
      `grep -c "" ${this.complete_file_path}`
    );

    return parseInt(stdout.trim());
  }

  async getFileData() {
    let note = {
      job_id: this.job_id,
      sme: this.sme,
      file: this.file_config.file_name,
    };
    try {
      if (
        this.prev_file_size === null ||
        this.prev_file_size === 0 ||
        this.delta < 0
      ) {
        // Reads entire file if redis reference is null or 0. Delt will be negative if new file on system.
        await this.readEntireFile(note);
      } else if (this.prev_file_size > 0) {
        // Only a grown file reads its delta. After a rotation (delta < 0) the delta read used to run too and replace
        // the whole new file with its last |delta| bytes, losing the new file's start whenever it was larger than
        // half the old one (PLAN-PHILIPS-MRI-INSIGHTS.md §7).
        await this.readFileDelta(note);
      }
    } catch (error) {
      console.log(error);
      await this.addLogEvent(
        this.E,
        this.run_log,
        "PHILIPS_MRI_LOGCURRENT: getFileData",
        this.det,
        note,
        error
      );
    }
  }

  async readEntireFile(note) {
    try {
      // CHECK: Delta will be negative number if file turned over. Log event
      if (this.delta < 0) {
        note.message = `Delta was a negative value: ${this.delta}. Reading entire file.`;
        await this.addLogEvent(
          this.I,
          this.run_log,
          "PHILIPS_MRI_LOGCURRENT: readEntireFile",
          this.det,
          note,
          null
        );
      }
      await this.readRange(0, this.current_file_size, note);
      return;
    } catch (error) {
      console.log(error);
      await this.addLogEvent(
        this.E,
        this.run_log,
        "PHILIPS_MRI_LOGCURRENT: readEntireFile",
        this.det,
        note,
        error
      );
    }
  }

  async readFileDelta(note) {
    note.delta = this.delta;
    await this.addLogEvent(
      this.I,
      this.run_log,
      "PHILIPS_MRI_LOGCURRENT: readFileDelta",
      this.det,
      note,
      null
    );

    if (this.delta === 0) {
      // Get file's last mod datetime
      const file_mod_datetime = await execLastMod(this.lastModPath, [
        this.complete_file_path,
      ]);
      note.message = `No file data to read. Delta: ${this.delta}`;
      note.last_mod = file_mod_datetime;
      await this.addLogEvent(
        this.I,
        this.run_log,
        "PHILIPS_MRI_LOGCURRENT: readFileDelta",
        this.det,
        note,
        null
      );
      this.file_data = null;
      return;
    }

    // Exactly the bytes after the last read (was `tail -c <delta>`: the LAST delta bytes at read time, so bytes
    // appended between the size check and the read were skipped).
    await this.readRange(this.prev_file_size, this.current_file_size, note);
    return;
  }

  // Streams [start, end) of the file and yields its complete lines (a full read can be 200+ MB a day: no whole-file
  // buffer). file_data is an async iterable (the jobs read it with `for await`); read_upto is set when it ends, to the
  // offset after the last line end consumed, so a line still being written is read next time. No complete line:
  // read_upto stays null and nothing is acknowledged.
  // Line ends (Codex MRI round 2 P2.4): CRLF, LF or a bare CR, each found on its own (a CR-only file used to grow in
  // memory with no line yielded). A CR that is the last byte of a chunk may be half of a CRLF: it waits for the next
  // chunk. A CR that is the last byte of the range ends its line (the record is complete); if the writer's LF follows
  // later, the next capture reads it as an empty line, which every parser skips.
  async readRange(start, end, note) {
    this.file_data = null;
    this.read_upto = null;
    if (!(end > start)) return;
    const self = this;
    this.file_data = (async function* () {
      const stream = fs.createReadStream(self.complete_file_path, { start, end: end - 1 });
      let carry = Buffer.alloc(0);
      let consumed = 0; // bytes up to and including the last line end consumed
      let total = 0;
      for await (const chunk of stream) {
        total += chunk.length;
        const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
        let from = 0;
        let lf = buf.indexOf(0x0a, from);
        let cr = buf.indexOf(0x0d, from);
        while (lf >= 0 || cr >= 0) {
          let t, len;
          if (cr < 0 || (lf >= 0 && lf < cr)) { t = lf; len = 1; }
          else if (cr + 1 < buf.length) { t = cr; len = buf[cr + 1] === 0x0a ? 2 : 1; }
          else break; // a CR as the chunk's last byte: decided with the next chunk, or at the end
          yield buf.subarray(from, t).toString();
          consumed += t + len - from;
          from = t + len;
          if (lf >= 0 && lf < from) lf = buf.indexOf(0x0a, from);
          if (cr >= 0 && cr < from) cr = buf.indexOf(0x0d, from);
        }
        carry = Buffer.from(buf.subarray(from));
      }
      if (carry.length && carry[carry.length - 1] === 0x0d) { // the range ends on a bare CR: that line is complete
        yield carry.subarray(0, carry.length - 1).toString();
        consumed += carry.length;
      }
      if (consumed > 0) self.read_upto = start + consumed;
      else {
        await self.addLogEvent(self.I, self.run_log, "PHILIPS_MRI_LOGCURRENT: readRange", self.det,
          { job_id: self.job_id, sme: self.sme, file: self.file_config.file_name, bytes: total, message: "No complete line yet" }, null);
      }
    })();
  }
}

module.exports = PHILIPS_MRI_LOGCURRENT;

/* 
async readEntireFile(note) {
    const file_line_count = await this.getFileLineCount();
    try {
      // CHECK: Delta will be negative number if file turned over. Log event
      if (this.delta < 0) {
        note.message = `Delta was a negative value: ${this.delta}. Reading entire file.`;
        await this.addLogEvent(
          this.I,
          this.run_log,
          "PHILIPS_MRI_LOGCURRENT: readEntireFile",
          this.det,
          note,
          null
        );
      }
      this.file_data = readline.createInterface({
        input: fs.createReadStream(this.complete_file_path),
        crlfDelay: Infinity,
      });

      return;
    } catch (error) {
      console.log(error);
      await this.addLogEvent(
        this.E,
        this.run_log,
        "PHILIPS_MRI_LOGCURRENT: readEntireFile",
        this.det,
        note,
        error
      );
    }
  }
*/
