"use strict";
// Philips MRI monitor reads by byte position (PLAN-PHILIPS-MRI-INSIGHTS.md §9.10–§9.14; Codex MRI rounds 4–8). The
// read runs in this process: nothing from the cache reaches a command line. Next to the cached line, the cache keeps a
// mark (redis/philips_monitoring.js: <SME>.<file>.pos = {pos, start, h, p}): the cached line occupies bytes
// [start, pos) of the file, its newline last; h = line_hash of the line; p = prefix_hash of bytes [0, pos).
//   complete lines only  A read stops at the last newline: bytes after it are a line still being written (the device
//                        ends every line with LF; a collector check found 1485 of 1486 monitor files ending in LF and
//                        one in NULs). It is read once its newline is there (round 5 P2-1).
//   mark   bytes [start, pos) are the cached line, a line of their own, AND bytes [0, pos) are the very bytes the mark
//          was written after (round 8 P2-2: the prefix hash). Read from pos. The only boundary trusted: a file that was
//          truncated, replaced, rewritten or regrown cannot satisfy an old mark, whatever happened to the cache since,
//          unless its first pos bytes are those same bytes (then the readings in them are the ones already stored).
//   moved  the mark does not hold, but its tail does (2026-12-31, prod: every night the device rewrites each monitor
//          file without its oldest day, so the bytes before the mark change daily). The tail is the last 16 complete
//          lines up to pos (at most 64 KiB, unless the last line alone is longer), stored as w = its hash and wn = its
//          length. If those exact bytes, ending in the cached line and starting a line, are in the file, the read
//          starts after their first copy: only bytes that were already read can match, so nothing unread is skipped.
//   lost   a mark that is stored but does not hold (and no tail found), or cannot be used: the whole file
//          (duplicates, never a skip).
//   since  no mark at all (the old reader's cache, once, at cutover): from the first complete line whose device DATE is
//          on or after the cached line's date, to the end (round 8 P2-1: the whole cached day; the number after a
//          day-first date is a value in some files, not an hour). A line whose date is unknown (a date-shaped token
//          that is not a calendar date, or two different dates: round 9) starts the read too. A cached line whose
//          date is unknown, or that has none: the whole file.
//   whole  nothing cached.
const fsp = require("node:fs").promises;
const crypto = require("node:crypto");

const NL = 0x0a;
const MAX_LINE = 16 * 1024 * 1024; // a mark spanning more than this is not a monitor line
const CHUNK = 1024 * 1024; // prefix hashing reads this much at a time
const TAIL_LINES = 16; // the tail: the last 16 complete lines up to the mark ...
const TAIL_MAX = 64 * 1024; // ... at most this many bytes, unless the last line alone is longer

// The device time get_redis_line matches out of a cached line (the anchor; also the test for a line to cache). The
// day-first form takes a month of any case (round 8 P2-1: "Dec" and "DEC" both parse) or a number (round 9: a file
// of numeric months had no line to cache, so its readings were read again on every run).
const ANCHOR = /\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}|\d+-(?:[A-Za-z]+|\d{1,2})-\d{4}\s+(-)?\d+|\d{4}-\d{2}-\d{2}\s+\d{2}:\d+/;

const strip_nul = (s) => (typeof s === "string" ? s.replace(/\u0000/g, "") : s);
const norm = (s) => strip_nul(String(s)).trim();
const line_hash = (line) => crypto.createHash("sha1").update(norm(line)).digest("hex").slice(0, 16);
const prefix_digest = (hash) => hash.digest("hex").slice(0, 32);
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

// A line's device date: { k: [Y, M, D] }, { unknown: true }, or null (no date-shaped token). The two shapes the
// monitor parsers accept: 2026-12-09, and 10-Dec-2026 (the month an English name or abbreviation of any case, or a
// number). Every date-shaped token in the line is read, overlapping ones included (round 9 P2-2, round 10: the parser
// takes one of them, not always the first ISO one); any that is not a calendar date (round 9 P2-1: month 13, 32 December, "JanX"), or two that differ,
// make the line's date unknown: the boundary cannot be established, so the read is conservative.
// Zero-width, so a candidate is tried at EVERY offset: overlapping dates ("01-01-2026-12-10": 1 January 2026 and
// 10 December 2026) are both read (round 10 P2-2: a consuming match skipped the second, which the parser may use).
const DATE_TOKEN = /(?=(\d{4})-(\d{2})-(\d{2})|(\d{2})-(\w+)-(\d{4}))/g;
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const MONTH_NAMES = ["JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"];
function month_of(tok) {
  if (/^\d{1,2}$/.test(tok)) return Number(tok);
  const u = tok.toUpperCase();
  const i = MONTHS.indexOf(u);
  return i >= 0 ? i + 1 : MONTH_NAMES.indexOf(u) + 1; // 0: not a month
}
function calendar(y, m, d) {
  if (!(m >= 1 && m <= 12 && d >= 1)) return null;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return d <= last ? [y, m, d] : null;
}
function date_key(text) {
  const s = strip_nul(String(text));
  let found = null;
  for (const m of s.matchAll(DATE_TOKEN)) {
    const k = m[1] !== undefined ? calendar(Number(m[1]), Number(m[2]), Number(m[3])) : calendar(Number(m[6]), month_of(m[5]), Number(m[4]));
    if (!k) return { unknown: true };
    if (found && (found[0] !== k[0] || found[1] !== k[1] || found[2] !== k[2])) return { unknown: true };
    found = k;
  }
  return found ? { k: found } : null;
}
// a is on or after b
function not_before(a, b) {
  for (let i = 0; i < 3; i++) if (a.k[i] !== b.k[i]) return a.k[i] > b.k[i];
  return true;
}
// The start of the first complete line dated on or after `since` (or with an unreadable date); none: the end of the
// complete lines
function from_date(buf, since) {
  let end = 0;
  for (const l of lines_forward(buf)) {
    const k = date_key(buf.subarray(l.a, l.b).toString());
    if (k && (k.unknown || not_before(k, since))) return l.a;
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

// sha1 of bytes [0, end) of the file, read in chunks: the hash object (to continue past end), or null when the file
// is shorter
async function hash_prefix(fh, end) {
  const hash = crypto.createHash("sha1");
  for (let at = 0; at < end; at += CHUNK) {
    const part = await read_range(fh, at, Math.min(end, at + CHUNK));
    if (part.length !== Math.min(end, at + CHUNK) - at) return null;
    hash.update(part);
  }
  return hash;
}
const prefix_hash = (buf) => prefix_digest(crypto.createHash("sha1").update(buf));

// The tail ending at pos: { w, wn } for bytes [pos - wn, pos), which start a line; null if bytes are missing.
// bytes(x, y) returns those bytes of the file as this read saw them.
async function tail_of(bytes, start, pos) {
  const from = Math.max(0, pos - TAIL_MAX);
  if (start < from) {
    const b = await bytes(start, pos);
    return b.length === pos - start ? { w: prefix_hash(b), wn: pos - start } : null;
  }
  const b = await bytes(from, pos);
  if (b.length !== pos - from) return null;
  let ws = start - from;
  for (let n = 1; n < TAIL_LINES && ws > 0; n++) {
    const nl = ws >= 2 ? b.lastIndexOf(NL, ws - 2) : -1; // the newline before the previous line
    if (nl >= 0) ws = nl + 1;
    else if (from === 0) ws = 0; // the first line of the file
    else break; // the previous line begins before the 64 KiB: not included
  }
  return { w: prefix_hash(b.subarray(ws)), wn: b.length - ws };
}

// -> the end of the first copy of the tail in buf: wn bytes that start a line, end with the cached line and its
// newline, and hash to w; or -1
function find_tail(buf, line, w, wn) {
  const want = norm(line);
  for (const l of lines_forward(buf)) {
    const ws = l.end - wn;
    if (ws < 0 || (ws > 0 && buf[ws - 1] !== NL)) continue;
    if (norm(buf.subarray(l.a, l.b).toString()) !== want) continue;
    if (prefix_hash(buf.subarray(ws, l.end)) === w) return l.end;
  }
  return -1;
}
const valid_tail = (m) => !!m && typeof m.w === "string" && /^[0-9a-f]{32}$/.test(m.w) && Number.isSafeInteger(m.wn) && m.wn > 0;

// -> the prefix hash object at pos when the mark holds: bytes [start, pos) are the cached line, newline last, at the
// start of a line, and bytes [0, pos) hash to the mark's p; else null
async function mark_holds(fh, size, mark, line) {
  const { pos, start, p } = mark || {};
  if (!Number.isSafeInteger(pos) || !Number.isSafeInteger(start) || start < 0 || pos <= start || pos > size || pos - start > MAX_LINE) return null;
  if (typeof p !== "string" || p === "") return null;
  const from = start > 0 ? start - 1 : 0;
  const buf = await read_range(fh, from, pos);
  if (buf.length !== pos - from || buf[buf.length - 1] !== NL) return null;
  if (start > 0 && buf[0] !== NL) return null; // the line must begin at start
  if (norm(buf.subarray(start - from, buf.length - 1).toString()) !== norm(line)) return null;
  const hash = await hash_prefix(fh, pos);
  return hash && prefix_digest(hash.copy()) === p ? hash : null;
}

// cached: null or { line: null } (read the whole file), or { line, mark, mark_state }: mark_state "valid" (mark:
// { pos, start, p }), "none" (no mark stored: the old reader's cache) or "bad" (a mark is stored but unusable).
// -> { mode: "whole" | "mark" | "moved" | "lost" | "since", mark_failed, text, line, pos, start, prefix, tail }
//    text: the unread complete lines (NULs removed); line / start / pos: the line to cache after they are stored and
//    its bytes, prefix: the prefix hash of bytes [0, pos), tail: { w, wn } (all null: no line with a device time in
//    the read). cached.mark may carry { w, wn } (the tail of the read that wrote it).
async function read_monitor(file_path, cached) {
  const fh = await fsp.open(file_path, "r");
  try {
    const { size } = await fh.stat();
    const has = cached && typeof cached.line === "string" && cached.line !== "";
    const state = has ? (cached.mark_state || (cached.mark ? "valid" : "none")) : null;
    let mode = "whole";
    let begin = 0;
    let mark_failed = false;
    let held = null; // the prefix hash at the mark, when it holds
    let buf = null;
    if (state === "valid" && (held = await mark_holds(fh, size, cached.mark, cached.line))) {
      mode = "mark";
      begin = cached.mark.pos;
    } else if (state === "valid" || state === "bad") {
      mode = "lost";
      mark_failed = true;
      if (state === "valid" && valid_tail(cached.mark)) {
        buf = await read_range(fh, 0, size);
        const q = find_tail(buf, cached.line, cached.mark.w, cached.mark.wn);
        if (q >= 0) {
          mode = "moved";
          mark_failed = false;
          begin = q;
        }
      }
    } else if (state === "none") {
      const since = date_key(cached.line);
      if (since === null || since.unknown) mode = "lost";
      else {
        buf = await read_range(fh, 0, size);
        mode = "since";
        begin = from_date(buf, since);
      }
    }
    if (!buf && mode !== "mark") buf = await read_range(fh, 0, size);
    const rest = buf ? buf.subarray(begin) : await read_range(fh, begin, size);
    const region = rest.subarray(0, rest.lastIndexOf(NL) + 1); // complete lines only
    const last = last_anchor(region);
    let prefix = null;
    let tail = null;
    if (last) {
      prefix = held ? prefix_digest(held.update(region.subarray(0, last.end))) : prefix_hash(buf.subarray(0, begin + last.end));
      // the tail from the bytes this read saw (before begin, on a marked read: the bytes the prefix hash just proved)
      const bytes = async (x, y) =>
        buf ? buf.subarray(x, y) : x >= begin ? rest.subarray(x - begin, y - begin) : Buffer.concat([await read_range(fh, x, begin), rest.subarray(0, y - begin)]);
      tail = await tail_of(bytes, begin + last.a, begin + last.end);
    }
    return {
      mode,
      mark_failed,
      text: strip_nul(region.toString()),
      line: last ? last.line : null,
      start: last ? begin + last.a : null,
      pos: last ? begin + last.end : null,
      prefix,
      tail,
    };
  } finally {
    await fh.close();
  }
}

module.exports = { read_monitor, line_hash, prefix_hash, tail_of, find_tail, valid_tail, TAIL_LINES, TAIL_MAX, norm, strip_nul, ANCHOR, last_anchor, date_key, from_date, MAX_LINE };
