// Redis cache for the Philips MRI monitor and RMMU parsers.
// Run-log events (Codex MRI round 3 P1.1): a note never carries a cached value (the monitor line is device output),
// only the key's parts and the value's length; an error goes through util/safe_error (no message, no command
// arguments). The client is opened and closed in one scope: a failed quit is ignored, never a second throw.
const initRedis = require(".");
const { commandOptions } = require("redis");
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

// The monitor position mark (Codex MRI round 4 P2.7): <SME>.<file>.pos = {"pos", "start", "h", "p"} (p: the hash of
// the file's bytes before pos, round 8 P2-2). The line itself stays
// in <SME>.<file>, the key the old hhm_rpp reader shares (a rollback keeps working; the mark it does not write then no
// longer matches the line, and the next read replays the file once: monitor_read.js "lost").
const MARK = (sme, file) => `${sme}.${file}.pos`;

function parse_mark(raw) {
  if (Buffer.isBuffer(raw)) raw = raw.toString();
  if (typeof raw !== "string") return null;
  try {
    const m = JSON.parse(raw);
    if (!(m && typeof m === "object" && Number.isSafeInteger(m.pos) && Number.isSafeInteger(m.start) && typeof m.h === "string" && typeof m.p === "string")) return null;
    // the tail { w, wn } is optional (marks written before 2026-12-31 have none): kept only when well formed
    return has_tail(m) ? { pos: m.pos, start: m.start, h: m.h, p: m.p, w: m.w, wn: m.wn } : { pos: m.pos, start: m.start, h: m.h, p: m.p };
  } catch (_) {
    return null;
  }
}

// -> the cached line (null: none); with_mark: { line, mark, has_mark, expect }, both keys read by ONE MGET (Codex MRI
// round 6 P2-3: two GETs could straddle a writer), as raw bytes (round 8 P3-1: a value that is not UTF-8 would not
// survive decoding and re-encoding, and the conditional write could never match it). line: the decoded line; mark: the
// parsed mark or null; has_mark: a mark value is stored (parsed or not); expect: the raw pair as Buffers (null: absent),
// for the conditional write. undefined: Redis failed. A key of another type reads as absent through MGET; the
// script's GET then fails, so nothing is written over it.
async function getRedisLine(sme, file, run_log, with_mark = false) {
  const note = { sme, file };
  let redisClient = null;
  try {
    redisClient = await initRedis();
    let line, raw_line = null, raw_mark = null;
    if (with_mark) {
      [raw_line, raw_mark] = await redisClient.mGet(commandOptions({ returnBuffers: true }), [`${sme}.${file}`, MARK(sme, file)]);
      raw_line = raw_line ?? null;
      raw_mark = raw_mark ?? null;
      line = raw_line === null ? null : raw_line.toString();
    } else line = (await redisClient.get(`${sme}.${file}`)) ?? null;
    if (line === null) {
      note.message = "No line data in Redis";
      await addLogEvent(W, run_log, "getRedisLine", det, note, null);
    }
    if (!with_mark) return line;
    return { line, mark: parse_mark(raw_mark), has_mark: raw_mark !== null, expect: { line: raw_line, mark: raw_mark } };
  } catch (error) {
    await addLogEvent(E, run_log, "getRedisLine", cat, note, safe_error(error, "getRedisLine"));
  } finally {
    await close(redisClient);
  }
}

// The checkpoint (Codex MRI round 6 P2-3, P2-5; round 7 P3-1): the line and its mark are written by ONE MSET, and only
// when both keys still hold what this capture read. Each expected value is encoded with its presence ("0": absent,
// "1" + value: present), so an absent key and an empty one differ. One script runs atomically, and MSET is one command:
// there is no state with the new line and the old mark, and a capture that was overtaken writes nothing.
const CAS = `local function enc(v) if v then return '1' .. v end return '0' end
if enc(redis.call('GET', KEYS[1])) ~= ARGV[1] or enc(redis.call('GET', KEYS[2])) ~= ARGV[2] then return 0 end
redis.call('MSET', KEYS[1], ARGV[3], KEYS[2], ARGV[4])
return 1`;
// "0" absent; "1" + the value's bytes (a Buffer stays bytes)
const enc = (v) => (v === null || v === undefined ? "0" : Buffer.isBuffer(v) ? Buffer.concat([Buffer.from("1"), v]) : "1" + String(v));

// -> "ok" (written), "changed" (the keys no longer hold `expect`: nothing written, logged W) or "failed" (logged E)
async function cas_monitor_line(sme, file, expect, line, mark, run_log) {
  const note = { sme, file, line_length: typeof line === "string" ? line.length : null };
  // round 10 P3-1: every field is read once, into a private copy, and the arguments are built from that copy before
  // the first await (a caller's object, or a getter, changing later cannot reach the script)
  const snap = mark ? { pos: mark.pos, start: mark.start, h: mark.h, p: mark.p, w: mark.w, wn: mark.wn } : null;
  if (typeof line !== "string" || line === "" || !complete_mark(snap) || !expect) return "failed";
  const args = [enc(expect.line), enc(expect.mark), line, mark_value(snap)]; // enc copies a Buffer's bytes
  let redisClient = null;
  try {
    redisClient = await initRedis();
    const r = await redisClient.eval(CAS, { keys: [`${sme}.${file}`, MARK(sme, file)], arguments: args });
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

// a mark parse_mark reads back as written (round 9 P3-1: a mark without p was written, then read as bad)
// (a tail, when given, must be well formed and cover at least the cached line)
const has_tail = (m) => typeof m.w === "string" && /^[0-9a-f]{32}$/.test(m.w) && Number.isSafeInteger(m.wn) && m.wn > 0 && m.wn <= m.pos;
const complete_mark = (m) => !!m && Number.isSafeInteger(m.pos) && Number.isSafeInteger(m.start) && m.start >= 0 && m.pos > m.start &&
  typeof m.h === "string" && m.h !== "" && typeof m.p === "string" && m.p !== "" &&
  ((m.w === undefined && m.wn === undefined) || (has_tail(m) && m.wn >= m.pos - m.start));
const mark_value = (mark) =>
  JSON.stringify(mark.w === undefined ? { pos: mark.pos, start: mark.start, h: mark.h, p: mark.p } : { pos: mark.pos, start: mark.start, h: mark.h, p: mark.p, w: mark.w, wn: mark.wn });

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
  enc,
  mark_value,
  update_redis_last_file,
  get_last_cached_file,
};
