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

// The monitor position mark (Codex MRI round 4 P2.7): <SME>.<file>.pos = {"pos", "start", "h"}. The line itself stays
// in <SME>.<file>, the key the old hhm_rpp reader shares (a rollback keeps working; the mark it does not write then no
// longer matches the line, and the next read replays the file once: monitor_read.js "lost").
const MARK = (sme, file) => `${sme}.${file}.pos`;

function parse_mark(raw) {
  if (typeof raw !== "string") return null;
  try {
    const m = JSON.parse(raw);
    return m && typeof m === "object" && Number.isSafeInteger(m.pos) && Number.isSafeInteger(m.start) && typeof m.h === "string"
      ? { pos: m.pos, start: m.start, h: m.h } : null;
  } catch (_) {
    return null;
  }
}

// -> the cached line (null: none); with_mark: { line, mark, has_mark, expect }, both keys read by ONE MGET (Codex MRI
// round 6 P2-3: two GETs could straddle a writer). mark: the parsed mark or null; has_mark: a mark value is stored
// (parsed or not); expect: the raw pair, for the conditional write. undefined: Redis failed.
async function getRedisLine(sme, file, run_log, with_mark = false) {
  const note = { sme, file };
  let redisClient = null;
  try {
    redisClient = await initRedis();
    let line, raw_mark = null;
    if (with_mark) [line, raw_mark] = await redisClient.mGet([`${sme}.${file}`, MARK(sme, file)]);
    else line = await redisClient.get(`${sme}.${file}`);
    line = line === undefined ? null : line;
    raw_mark = raw_mark === undefined ? null : raw_mark;
    if (line === null) {
      note.message = "No line data in Redis";
      await addLogEvent(W, run_log, "getRedisLine", det, note, null);
    }
    if (!with_mark) return line;
    return { line, mark: parse_mark(raw_mark), has_mark: raw_mark !== null, expect: { line: line ?? "", mark: raw_mark ?? "" } };
  } catch (error) {
    await addLogEvent(E, run_log, "getRedisLine", cat, note, safe_error(error, "getRedisLine"));
  } finally {
    await close(redisClient);
  }
}

// The checkpoint (Codex MRI round 6 P2-3, P2-5): the line and its mark are written by ONE MSET, and only when both keys
// still hold what this capture read (expect; a missing key reads as ""). One script runs atomically, and MSET is one
// command: there is no state with the new line and the old mark (a MULTI could apply its first SET and fail its
// second), and a capture that was overtaken (a late idle writer, a rollback to the old reader) writes nothing.
const CAS = `local l = redis.call('GET', KEYS[1])
local m = redis.call('GET', KEYS[2])
if (l or '') ~= ARGV[1] or (m or '') ~= ARGV[2] then return 0 end
redis.call('MSET', KEYS[1], ARGV[3], KEYS[2], ARGV[4])
return 1`;

// -> "ok" (written), "changed" (the keys no longer hold `expect`: nothing written, logged W) or "failed" (logged E)
async function cas_monitor_line(sme, file, expect, line, mark, run_log) {
  const note = { sme, file, line_length: typeof line === "string" ? line.length : null };
  if (typeof line !== "string" || line === "" || !mark || !expect) return "failed";
  let redisClient = null;
  try {
    redisClient = await initRedis();
    const r = await redisClient.eval(CAS, {
      keys: [`${sme}.${file}`, MARK(sme, file)],
      arguments: [String(expect.line ?? ""), String(expect.mark ?? ""), line, JSON.stringify({ pos: mark.pos, start: mark.start, h: mark.h })],
    });
    if (Number(r) === 1) return "ok";
    note.message = "The cache changed since it was read: not written (the next capture reads from what is there)";
    await addLogEvent(W, run_log, "cas_monitor_line", det, note, null);
    return "changed";
  } catch (error) {
    await addLogEvent(E, run_log, "cas_monitor_line", cat, note, safe_error(error, "cas_monitor_line"));
    return "failed";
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
  cas_monitor_line,
  parse_mark,
  MARK,
  CAS,
  update_redis_last_file,
  get_last_cached_file,
};
