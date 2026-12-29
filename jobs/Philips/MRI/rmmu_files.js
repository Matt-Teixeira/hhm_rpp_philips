// The RMMU short / long / magnet parsers share this loop (PLAN-PHILIPS-MRI-INSIGHTS.md §7; Codex MRI-1-2 P1.1,
// P2.12, P3.2). rmmu_history.js is separate and unchanged (not in v1).
//
// Files are taken in name order after the cached name, at most MAX_FILES_PER_CAPTURE a capture. Each file ends in
// one of three ways:
//   stored      its dated records are inserted, then the cache moves to it;
//   rejected    CONFIRMED BAD INPUT only: an empty file, a file with no record match, or one whose every record has
//               no device time. A W note { file, reason, lines, matched, undated } is the durable reject record (in
//               util.app_run_logs); the cache moves past it. Replay: set the Redis key <system>.last_rmmu_<kind>_file
//               back to the name before it, and the next capture reads it again (the extract dedupes content);
//   stopped     ANY operational failure (read, date helper, mapping, SQL build, insert, cache write): E note, the
//               loop stops, the cache stays on the last stored file, and the next capture retries the file.
//   waiting     a file not yet settled: changed in the last SETTLE_MS, or changed while it was read. The loop stops
//               there (later names wait too) and the next capture takes it (Codex MRI round 2 P1.2: a file still
//               being written, even at zero bytes, used to be stored in part or rejected as empty, and passed).
// Before any file: the system's time zone must be one Luxon knows. An unknown zone made every valid record undated,
// so each file was rejected as bad input and passed (P1.2); now the capture reads nothing and logs an E note.
// A file without a header is stored with NULL header fields (the columns are nullable): its records are not lost.
// Records without a device time inside an otherwise good file are dropped and counted (one W note per file).
// Notes are fresh objects (the logger keeps references until it serialises) and carry counts and device times only:
// no header values (site name, serials), no raw lines; errors through util/safe_error.js.
const pgp = require("pg-promise")();
const db = require("../../../utils/db/pg-pool");
const fsp = require("node:fs").promises;
const { philips_re } = require("../../../parse/parsers");
const mapDataToSchema = require("../../../persist/map-data-to-schema");
const schemas = require("../../../persist/pg-schemas");
const generateDateTime = require("../../../processing/date_processing/generateDateTimes");
const execLastMod = require("../../../read/exec-file_last_mod");
const { pg_column_sets: pg_cs } = require("../../../utils/db/sql/pg-helpers_hhm");
const { dt_now } = require("../../../util/dates");
const safe_error = require("../../../util/safe_error");

const { IANAZone } = require("luxon");

const MAX_FILES_PER_CAPTURE = 50;
const SETTLE_MS = 10 * 60 * 1000; // a file is read once it has not changed for this long
const LAST_MOD_PATH = "./read/sh/get_dir_last_mod.sh";
const HEADER_KEYS = ["system_reference_number", "hospital_name", "serial_number_magnet", "serial_number_meu"];
const TIME_KEYS = ["lineno", "year", "mo", "dy", "hr", "mn", "ss", "hs"];

const KINDS = {
  short: { fn: "phil_mri_rmmu_short", dir: "rmmu_short", cache: "last_rmmu_short_file", schema: () => schemas.phil_mri_rmmu_short_schema, cs: () => pg_cs.mag.philips.rmmu_short },
  long: { fn: "phil_mri_rmmu_long", dir: "rmmu_long", cache: "last_rmmu_long_file", schema: () => schemas.phil_mri_rmmu_long_schema, cs: () => pg_cs.mag.philips.rmmu_long },
  magnet: { fn: "phil_mri_rmmu_magnet", dir: "rmmu_magnet", cache: "last_rmmu_magnet_file", schema: () => schemas.philips_mri_rmmu_magnet_schema, cs: () => pg_cs.mag.philips.rmmu_magnet },
};

// A record named by its line number and device time only (digits, from the record regex).
const time_ref = (r) => r && Object.fromEntries(TIME_KEYS.map((k) => [k, /^\d{1,6}$/.test(String(r[k])) ? r[k] : null]));

// files: the folder listing; cached: the last stored name (null: none yet). -> { files, anchor_missing }
function files_after(files, cached) {
  const sorted = [...files].sort();
  if (cached == null) return { files: sorted, anchor_missing: false };
  const i = sorted.indexOf(cached);
  if (i >= 0) return { files: sorted.slice(i + 1), anchor_missing: false };
  // The cached file is gone: names sort chronologically, so take only the later ones (not the whole folder again).
  return { files: sorted.filter((f) => f > cached), anchor_missing: true };
}

// text -> { lines, records: [groups], header: groups | null }. Pure; never throws on content.
function parse_file(text, parsers) {
  const re = philips_re.mri[parsers[0]];
  const records = [...text.matchAll(re)].map((m) => m.groups);
  const meta = text.match(philips_re.mri[parsers[1]]);
  return { lines: text.split("\n").filter((l) => l.trim() !== "").length, records, header: meta ? meta.groups : null };
}

async function run_rmmu(System, kind) {
  const K = KINDS[kind];
  const capture_datetime = dt_now();
  const parsers = System.file_config.parsers;
  const base = () => ({ job_id: System.job_id, sme: System.sme });
  // an E event always carries an error: the logger reads err.stack (Codex MRI round 3 P3.1: a null one threw there,
  // and the zone's own event was lost). A fixed, sanitised one when the event has no error of its own.
  const log = (type, tag, note, err = null) =>
    System.addLogEvent(type, System.run_log, K.fn, tag, note, err || (type === System.E ? safe_error(null, `${K.fn} ${note.check || "check"}`) : null));

  try {
    await log(System.I, System.cal, { ...base(), dir: K.dir });
    await System.get_directory_files();

    if (!System.files_in_dir || System.files_in_dir.length === 0) {
      const last_mod = await execLastMod(LAST_MOD_PATH, [System.sysConfigData.debian_server_path, K.dir]);
      await log(System.I, System.cal, { ...base(), path: System.directory_path, last_mod, message: "No new files detected" });
      return;
    }

    // the zone generateDateTime uses (it defaults a missing one to America/New_York)
    const zone = System.sysConfigData.time_zone_id || "America/New_York";
    if (!IANAZone.isValidZone(zone)) {
      await log(System.E, System.cat, { ...base(), check: "zone", message: "The system's time zone is not a valid IANA zone; nothing read this capture" });
      return;
    }

    await System.get_last_file_parsed(K.cache);
    if (System.last_file_parsed === undefined) {
      // the Redis read failed (logged by the helper): reading from the start would replay every file
      await log(System.E, System.cat, { ...base(), check: "cache_read", message: "Cached file name could not be read; nothing read this capture" });
      return;
    }
    const sel = files_after(System.files_in_dir, System.last_file_parsed);
    if (sel.anchor_missing) await log(System.W, System.det, { ...base(), message: "cached file not found; reading only later names", later_files: sel.files.length });
    const todo = sel.files.slice(0, MAX_FILES_PER_CAPTURE);
    if (sel.files.length > todo.length) await log(System.I, System.det, { ...base(), message: "File limit per capture reached; the rest waits", files_this_capture: todo.length, files_waiting: sel.files.length - todo.length });

    const done = { stored: 0, rejected: 0, empty: 0, rows: 0, waiting: 0 };
    for (const file of todo) {
      let step = "stat";
      try {
        const file_path = `${System.directory_path}/${file}`;
        const before = await fsp.stat(file_path);
        if (Date.now() - before.mtimeMs < SETTLE_MS) {
          await log(System.I, System.det, { ...base(), file, message: "File changed recently; it and later files wait for the next capture" });
          done.waiting = todo.length - done.stored - done.rejected;
          break;
        }
        step = "read";
        const buf = await fsp.readFile(file_path);
        const after = await fsp.stat(file_path);
        // the same file, unchanged, from the first stat to the end of the read (Codex MRI round 3 P2.4: the final size
        // was compared with the bytes read only, so a file replaced by an empty one with the same mtime passed)
        if (before.size !== buf.length || after.size !== buf.length || after.mtimeMs !== before.mtimeMs ||
            after.ino !== before.ino || after.dev !== before.dev) {
          await log(System.I, System.det, { ...base(), file, message: "File changed while read; it and later files wait for the next capture" });
          done.waiting = todo.length - done.stored - done.rejected;
          break;
        }
        const text = buf.toString();
        step = "parse";
        const p = parse_file(text, parsers);
        const reject = async (reason, extra = {}) => {
          await log(System.W, System.det, { ...base(), file, message: "File rejected (bad input); passed", reason, lines: p.lines, matched: p.records.length, undated: 0, ...extra });
          step = "cache";
          if (!(await System.cache_last_file_name(file, K.cache))) throw Object.assign(new Error("cache write failed"), { code: "ECACHE" });
          done.rejected++;
        };
        // settled and empty: rejected like any other bad input (a W note, counted)
        if (p.lines === 0) { await reject("empty"); done.empty++; continue; }
        if (p.records.length === 0) { await reject("no_records"); continue; }

        step = "date";
        const rows = [];
        let undated = 0;
        for (const g of p.records) {
          const date = `${g.year}-${g.mo}-${g.dy}`;
          const time = `${g.hr}:${g.mn}:${g.ss}.${g.hs}`;
          const dt = await generateDateTime(System.job_id, System.sme, System.file_config.pg_tables[0], date, time, System.sysConfigData.time_zone_id);
          if (dt === null) { undated++; continue; }
          const row = { ...g, system_id: System.sme, host_datetime: dt, capture_datetime };
          for (const k of HEADER_KEYS) row[k] = p.header ? p.header[k] : null;
          rows.push(row);
        }
        if (rows.length === 0) { await reject("all_undated", { undated }); continue; }

        step = "map";
        const mapped = mapDataToSchema(rows, K.schema());
        step = "build";
        const query = pgp.helpers.insert(mapped, K.cs());
        step = "insert";
        await db.any(query);

        if (undated) await log(System.W, System.det, { ...base(), file, message: "Records without a device time dropped", undated, stored: mapped.length });
        await log(System.I, System.det, {
          ...base(), file, message: "Successful Insert", number_of_rows: mapped.length, lines: p.lines, matched: p.records.length,
          undated, header: !!p.header, first_row: time_ref(mapped[0]), last_row: time_ref(mapped[mapped.length - 1]),
        });
        step = "cache";
        if (!(await System.cache_last_file_name(file, K.cache))) throw Object.assign(new Error("cache write failed"), { code: "ECACHE" });
        done.stored++; done.rows += mapped.length;
      } catch (error) {
        // operational: stop; the cache stays on the last stored file and the next capture retries this one
        await log(System.E, System.cat, { ...base(), file, step, message: "File not stored; the next capture retries it" }, safe_error(error, `${K.fn} ${step}`));
        break;
      }
    }
    await log(System.I, System.det, { ...base(), message: "Capture done", files: todo.length, ...done });
  } catch (error) {
    await log(System.E, System.cat, { ...base(), message: "RMMU capture failed" }, safe_error(error, K.fn));
  }
}

module.exports = { run_rmmu, files_after, parse_file, time_ref, KINDS, MAX_FILES_PER_CAPTURE, SETTLE_MS };
