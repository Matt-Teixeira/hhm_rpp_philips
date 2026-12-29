"use strict";
// Philips MRI monitor reads by byte position (PLAN-PHILIPS-MRI-INSIGHTS.md §9.10–§9.12; Codex MRI rounds 4–6). The
// read runs in this process: nothing from the cache reaches a command line. Next to the cached line, the cache keeps a
// mark (redis/philips_monitoring.js: <SME>.<file>.pos = {pos, start, h}): the cached line occupies bytes [start, pos)
// of the file, its newline last, and h = line_hash of the line. {pos: 0, start: 0} is the RESET mark: read from the
// start of the file (written when a failed mark meets a file with nothing to read: round 6 P2-2).
//   complete lines only  A read stops at the last newline: bytes after it are a line still being written (the device
//                        ends every line with LF; a collector check found 1485 of 1486 monitor files ending in LF and
//                        one in NULs). It is read once its newline is there (round 5 P2-1).
//   mark    bytes [start, pos) are the cached line and a line of their own: read from pos.
//   lost    a mark that is present but fails (the file was replaced, truncated or rewritten, or the mark belongs to
//           another line): the whole file. Text cannot prove which copy of a line was stored (round 6 P2-2), so a
//           failed mark costs a replay (duplicates), never a skip. Also: nothing found for an unmarked cache.
//   line    no mark at all (a value the old reader cached, before its first mark): after the FIRST complete line equal
//           to the cached line (a repeat can only cause a re-read; round 6 P2-4: the last line holding the time could
//           be a later reading).
//   anchor  no mark and no equal line: the last complete line holding the cached time, the old reader's boundary.
//   whole   nothing cached.
// line and anchor return the boundary line as `verified` ({start, pos, line}); the caller stores it with its mark,
// even when nothing follows, so the time is used at most until one checkpoint is written.
// Lines are compared through one normalisation (norm: NULs removed, outer whitespace trimmed).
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

// The last complete line holding the anchor as text: { a, b, end }, or null
function from_anchor(buf, anchor) {
  if (typeof anchor !== "string" || anchor === "") return null;
  for (const l of lines_backward(buf)) if (strip_nul(buf.subarray(l.a, l.b).toString()).includes(anchor)) return l;
  return null;
}

// The FIRST complete line equal to the cached line: { a, b, end }, or null
function from_line(buf, line) {
  const want = norm(line);
  if (want === "") return null;
  for (const l of lines_forward(buf)) if (norm(buf.subarray(l.a, l.b).toString()) === want) return l;
  return null;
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

// cached: null or { line: null } (read the whole file), or { anchor, line, mark, mark_state }: mark_state "valid"
// (mark: { pos, start }), "none" (no mark stored: the old reader's cache) or "bad" (a mark is stored but unusable).
// -> { mode: "whole" | "mark" | "lost" | "line" | "anchor", mark_failed, text, line, pos, start, verified }
//    text: the unread complete lines (NULs removed); line / start / pos: the line to cache after they are stored and
//    its bytes (null: no line with a device time in the read); verified: { start, pos, line } of the boundary an
//    unmarked cache was resolved to, to store with its mark.
async function read_monitor(file_path, cached) {
  const fh = await fsp.open(file_path, "r");
  try {
    const { size } = await fh.stat();
    const has = cached && typeof cached.line === "string" && cached.line !== "";
    const state = has ? (cached.mark_state || (cached.mark ? "valid" : "none")) : null;
    let mode = "whole";
    let begin = 0;
    let mark_failed = false;
    let verified = null;
    let buf = null;
    if (state === "valid" && (await mark_holds(fh, size, cached.mark, cached.line))) {
      mode = "mark";
      begin = cached.mark.pos;
    } else if (state === "valid" || state === "bad") {
      mode = "lost";
      mark_failed = true;
    } else if (state === "none") {
      buf = await read_range(fh, 0, size);
      const e = from_line(buf, cached.line);
      if (e !== null) {
        mode = "line";
        begin = e.end;
        verified = { start: e.a, pos: e.end, line: text_of(buf.subarray(e.a, e.b)) };
      } else {
        const f = from_anchor(buf, cached.anchor);
        mode = f === null ? "lost" : "anchor";
        begin = f === null ? 0 : f.end;
        if (f) verified = { start: f.a, pos: f.end, line: text_of(buf.subarray(f.a, f.b)) };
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
      verified,
    };
  } finally {
    await fh.close();
  }
}

module.exports = { read_monitor, line_hash, norm, strip_nul, ANCHOR, last_anchor, from_anchor, from_line, MAX_LINE };
