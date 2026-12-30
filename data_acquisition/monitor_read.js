"use strict";
// Philips MRI monitor reads by byte position (PLAN-PHILIPS-MRI-INSIGHTS.md §9.10–§9.13; Codex MRI rounds 4–7). The
// read runs in this process: nothing from the cache reaches a command line. Next to the cached line, the cache keeps a
// mark (redis/philips_monitoring.js: <SME>.<file>.pos = {pos, start, h}): the cached line occupies bytes [start, pos)
// of the file, its newline last, and h = line_hash of the line. {pos: 0, start: 0} is the RESET mark: read from the
// start of the file.
//   complete lines only  A read stops at the last newline: bytes after it are a line still being written (the device
//                        ends every line with LF; a collector check found 1485 of 1486 monitor files ending in LF and
//                        one in NULs). It is read once its newline is there (round 5 P2-1).
//   mark   bytes [start, pos) are the cached line and a line of their own: read from pos. The only boundary trusted.
//   lost   a mark that is stored but does not hold, or cannot be used: the whole file. The caller first replaces the
//          mark with the reset mark (round 7 P2-1), so a position once proven wrong is never trusted again.
//   since  no mark at all (the old reader's cache, once, at cutover): from the first complete line whose device time is
//          at or after the cached line's time, to the end (round 7 P2-2: a line or time match cannot prove which
//          readings were consumed, so every reading at the cached time is read again; duplicates, never a skip).
//          No comparable time in the cached line: the whole file.
//   whole  nothing cached.
const fsp = require("node:fs").promises;
const crypto = require("node:crypto");

const NL = 0x0a;
const MAX_LINE = 16 * 1024 * 1024; // a mark spanning more than this is not a monitor line

// The device time get_redis_line matches out of a cached line (the anchor).
const ANCHOR = /\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}|\d+-[A-Z]+-\d{4}\s+(-)?\d+|\d{4}-\d{2}-\d{2}\s+\d{2}:\d+/;

const strip_nul = (s) => (typeof s === "string" ? s.replace(/\u0000/g, "") : s);
const norm = (s) => strip_nul(String(s)).trim();
const line_hash = (line) => crypto.createHash("sha1").update(norm(line)).digest("hex").slice(0, 16);
// a line's text as cached: NULs and a trailing CR removed (the parser's view)
const text_of = (buf) => strip_nul(buf.toString()).replace(/\r$/, "");

// Complete lines of buf, last first: { a, b, end } (content a..b, b = its newline, end = b + 1)
function* lines_backward(buf) {
  let nl = buf.lastIndexOf(NL);
  while (nl >= 0) {
    const prev = nl > 0 ? buf.lastIndexOf(NL, nl - 1) : -1;
    yield { a: prev + 1, b: nl, end: nl + 1 };
    nl = prev;
  }
}
function* lines_forward(buf) {
  let a = 0;
  for (let nl = buf.indexOf(NL); nl >= 0; nl = buf.indexOf(NL, a)) {
    yield { a, b: nl, end: nl + 1 };
    a = nl + 1;
  }
}

// The last non-blank complete line with a device time: { line, a, end } (relative to buf), or null
function last_anchor(buf) {
  for (const l of lines_backward(buf)) {
    const text = text_of(buf.subarray(l.a, l.b));
    if (text.trim() !== "" && ANCHOR.test(text)) return { line: text, a: l.a, end: l.end };
  }
  return null;
}

// A line's device time as a comparable key: { kind, k: [numbers] }, or null. "iso": 2026-12-09 21:21[:00]; "dmy":
// 21-OCT-2024 13[:05[:00]] (the hour, then minutes and seconds when present).
const ISO_T = /(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d+)(?::(\d{2}))?/;
const DMY_T = /(\d{1,2})-([A-Z]{3})-(\d{4})\s+(-?\d+)(?::(\d+))?(?::(\d+))?/;
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
function time_key(text) {
  const s = strip_nul(String(text));
  let m = ISO_T.exec(s);
  if (m) return { kind: "iso", k: [m[1], m[2], m[3], m[4], m[5], m[6] || 0].map(Number) };
  m = DMY_T.exec(s);
  if (m && MONTHS.includes(m[2])) return { kind: "dmy", k: [Number(m[3]), MONTHS.indexOf(m[2]), Number(m[1]), Number(m[4]), Number(m[5] || 0), Number(m[6] || 0)] };
  return null;
}
// a is at or after b (a key of another kind counts as after: read, not skipped)
function not_before(a, b) {
  if (a.kind !== b.kind) return true;
  for (let i = 0; i < a.k.length; i++) if (a.k[i] !== b.k[i]) return a.k[i] > b.k[i];
  return true;
}
// The start of the first complete line whose time is at or after `since`; none: the end of the complete lines
function from_time(buf, since) {
  let end = 0;
  for (const l of lines_forward(buf)) {
    const k = time_key(buf.subarray(l.a, l.b).toString());
    if (k && not_before(k, since)) return l.a;
    end = l.end;
  }
  return end;
}

async function read_range(fh, start, end) {
  const len = Math.max(0, end - start);
  const buf = Buffer.alloc(len);
  let off = 0;
  while (off < len) {
    const { bytesRead } = await fh.read(buf, off, len - off, start + off);
    if (!bytesRead) break;
    off += bytesRead;
  }
  return buf.subarray(0, off);
}

// -> true when bytes [start, pos) of the file are the cached line, newline last, at the start of a line; the reset
// mark {0, 0} always holds (read from the start)
async function mark_holds(fh, size, mark, line) {
  const { pos, start } = mark || {};
  if (pos === 0 && start === 0) return true;
  if (!Number.isSafeInteger(pos) || !Number.isSafeInteger(start) || start < 0 || pos <= start || pos > size || pos - start > MAX_LINE) return false;
  const from = start > 0 ? start - 1 : 0;
  const buf = await read_range(fh, from, pos);
  if (buf.length !== pos - from || buf[buf.length - 1] !== NL) return false;
  if (start > 0 && buf[0] !== NL) return false; // the line must begin at start
  return norm(buf.subarray(start - from, buf.length - 1).toString()) === norm(line);
}

// cached: null or { line: null } (read the whole file), or { line, mark, mark_state }: mark_state "valid" (mark:
// { pos, start }), "none" (no mark stored: the old reader's cache) or "bad" (a mark is stored but unusable).
// -> { mode: "whole" | "mark" | "lost" | "since", mark_failed, text, line, pos, start }
//    text: the unread complete lines (NULs removed); line / start / pos: the line to cache after they are stored and
//    its bytes (null: no line with a device time in the read). mark_failed: the caller must retire the mark.
async function read_monitor(file_path, cached) {
  const fh = await fsp.open(file_path, "r");
  try {
    const { size } = await fh.stat();
    const has = cached && typeof cached.line === "string" && cached.line !== "";
    const state = has ? (cached.mark_state || (cached.mark ? "valid" : "none")) : null;
    let mode = "whole";
    let begin = 0;
    let mark_failed = false;
    let buf = null;
    if (state === "valid" && (await mark_holds(fh, size, cached.mark, cached.line))) {
      mode = "mark";
      begin = cached.mark.pos;
    } else if (state === "valid" || state === "bad") {
      mode = "lost";
      mark_failed = true;
    } else if (state === "none") {
      const since = time_key(cached.line);
      if (since === null) mode = "lost";
      else {
        buf = await read_range(fh, 0, size);
        mode = "since";
        begin = from_time(buf, since);
      }
    }
    const rest = buf ? buf.subarray(begin) : await read_range(fh, begin, size);
    const region = rest.subarray(0, rest.lastIndexOf(NL) + 1); // complete lines only
    const last = last_anchor(region);
    return {
      mode,
      mark_failed,
      text: strip_nul(region.toString()),
      line: last ? last.line : null,
      start: last ? begin + last.a : null,
      pos: last ? begin + last.end : null,
    };
  } finally {
    await fh.close();
  }
}

module.exports = { read_monitor, line_hash, norm, strip_nul, ANCHOR, last_anchor, time_key, from_time, MAX_LINE };
