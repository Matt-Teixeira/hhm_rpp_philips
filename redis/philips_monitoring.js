// Redis cache for the Philips MRI monitor and RMMU parsers.
// Run-log events (Codex MRI round 3 P1.1): a note never carries a cached value (the monitor line is device output),
// only the key's parts and the value's length; an error goes through util/safe_error (no message, no command
// arguments). The client is opened and closed in one scope: a failed quit is ignored, never a second throw.
const initRedis = require(".");
const [addLogEvent] = require("../utils/logger/log");
const safe_error = require("../util/safe_error");
const {
  type: { W, E },
  tag: { det, cat },
} = require("../utils/logger/enums");

async function close(client) {
  if (!client) return;
  try { await client.quit(); } catch (_) { /* already closed or never connected */ }
}

// The monitor position mark (Codex MRI round 4 P2.7): <SME>.<file>.pos = {"pos": n, "h": hash of the line}. The line
// itself stays in <SME>.<file>, the key the old hhm_rpp reader shares (a rollback keeps working; the mark it does
// not write is then refused, its hash no longer matching the line).
const MARK = (sme, file) => `${sme}.${file}.pos`;

function parse_mark(raw) {
  if (typeof raw !== "string") return null;
  try {
    const m = JSON.parse(raw);
    return m && typeof m === "object" && Number.isSafeInteger(m.pos) && typeof m.h === "string" ? { pos: m.pos, h: m.h } : null;
  } catch (_) {
    return null;
  }
}

// -> the cached line (null: none); with_mark: { line, mark } (mark: { pos, h } or null). undefined: Redis failed.
async function getRedisLine(sme, file, run_log, with_mark = false) {
  const note = { sme, file };
  let redisClient = null;
  try {
    redisClient = await initRedis();
    const line = await redisClient.get(`${sme}.${file}`);
    if (line === null) {
      note.message = "No line data in Redis";
      await addLogEvent(W, run_log, "getRedisLine", det, note, null);
    }
    if (!with_mark) return line;
    const mark = line === null ? null : parse_mark(await redisClient.get(MARK(sme, file)));
    return { line, mark };
  } catch (error) {
    await addLogEvent(E, run_log, "getRedisLine", cat, note, safe_error(error, "getRedisLine"));
  } finally {
    await close(redisClient);
  }
}

// -> true when the line was written. The old mark is deleted first and the new one ({ pos, h }) written after the
// line, so a mark never outlives its line: a failed mark write leaves none, and the next read matches the cached
// time instead (logged, still true). A failed delete writes nothing (false), as any failed cache write.
async function updateRedisLine(sme, file, first_line, run_log, mark = null) {
  if (!first_line) return false;
  const note = { sme, file, line_length: String(first_line).length };
  let redisClient = null;
  try {
    redisClient = await initRedis();
    await redisClient.del(MARK(sme, file));
    await redisClient.set(`${sme}.${file}`, first_line);
  } catch (error) {
    await addLogEvent(E, run_log, "updateRedisLine", cat, note, safe_error(error, "updateRedisLine"));
    await close(redisClient);
    return false;
  }
  try {
    if (mark) await redisClient.set(MARK(sme, file), JSON.stringify({ pos: mark.pos, h: mark.h }));
    return true;
  } catch (error) {
    await addLogEvent(E, run_log, "updateRedisLine", cat, { ...note, step: "mark" }, safe_error(error, "updateRedisLine mark"));
    return true;
  } finally {
    await close(redisClient);
  }
}

// The RMMU file name is the cached VALUE: notes carry the key's parts only (Codex MRI round 4 P3.1).
async function update_redis_last_file(sme, file, rmmu_file_type, run_log) {
  const note = { sme, rmmu_file_type };
  let redisClient = null;
  try {
    redisClient = await initRedis();
    await redisClient.set(`${sme}.${rmmu_file_type}`, file);
    return true;
  } catch (error) {
    await addLogEvent(E, run_log, "update_redis_last_file", cat, note, safe_error(error, "update_redis_last_file"));
    return false; // the RMMU loop stops on a failed cache write (PLAN-PHILIPS-MRI-INSIGHTS.md §7)
  } finally {
    await close(redisClient);
  }
}

async function get_last_cached_file(sme, rmmu_file_type, run_log) {
  const note = { sme, rmmu_file_type };
  let redisClient = null;
  try {
    redisClient = await initRedis();
    return await redisClient.get(`${sme}.${rmmu_file_type}`);
  } catch (error) {
    await addLogEvent(E, run_log, "get_last_cached_file", cat, note, safe_error(error, "get_last_cached_file"));
  } finally {
    await close(redisClient);
  }
}

module.exports = {
  getRedisLine,
  updateRedisLine,
  update_redis_last_file,
  get_last_cached_file,
};
