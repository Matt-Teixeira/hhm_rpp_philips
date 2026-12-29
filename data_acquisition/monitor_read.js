"use strict";
// Philips MRI monitor reads by byte position (PLAN-PHILIPS-MRI-INSIGHTS.md §7; Codex MRI round 4 P1.1, P2.7; round 5
// P2-1, P2-2, P2-4). The read runs in this process: nothing from the cache reaches a command line. Next to the
// cached line, the cache keeps a mark (redis/philips_monitoring.js: <SME>.<file>.pos = {pos, start, h}): the cached
// line occupies bytes [start, pos) of the file, its newline last, and h = line_hash of the line.
//   complete lines only  A read stops at the last newline: bytes after it are a line still being written (the device
//                        ends every line with LF; a collector check found 1485 of 1486 monitor files ending in LF and
//                        one in NULs). It is read once its newline is there, so a CRLF that arrives in two writes, or
//                        a value whose digits arrive in two writes, is read once, whole (round 5 P2-1).
//   mark    bytes [start, pos) are the cached line and a line of their own: read from pos.
//   line    a mark that fails (the file was replaced, truncated or rewritten): the cached line's own text, never its
//           time (round 5 P2-4: the time matched a different reading and skipped it). The FIRST complete line equal
//           to it: a repeat later in the file can only cause a re-read, never a skip. None: the whole file.
//   anchor  no mark (a value the old reader cached): the last complete line holding the cached time, the old
//           reader's boundary. When that line IS the cached line, the read also returns it as `verified`, and the
//           caller stores its mark even if nothing follows (round 5 P2-2: an idle file used to stay unmarked and
//           every later read fell back to the time). Neither: the whole file (lost).
// Lines are compared through one normalisation (norm: NULs removed, outer whitespace trimmed; round 5 P2-4: each
// side used to strip one CR, so a line ending in two CRs never matched its own hash).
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

// The last complete line holding the anchor as text: { a, end, same } (same: it is the cached line), or null
function from_anchor(buf, anchor, line) {
  if (typeof anchor !== "string" || anchor === "") return null;
  for (const l of lines_backward(buf)) {
    const text = strip_nul(buf.subarray(l.a, l.b).toString());
    if (text.includes(anchor)) return { a: l.a, end: l.end, same: norm(text) === norm(line) };
  }
  return null;
}

// Just after the FIRST complete line equal to the cached line, or null
function from_line(buf, line) {
  const want = norm(line);
  if (want === "") return null;
  for (const l of lines_forward(buf)) if (norm(buf.subarray(l.a, l.b).toString()) === want) return l.end;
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

// -> true when bytes [start, pos) of the file are the cached line, newline last, at the start of a line
async function mark_holds(fh, size, mark, line) {
  const { pos, start } = mark || {};
  if (!Number.isSafeInteger(pos) || !Number.isSafeInteger(start) || start < 0 || pos <= start || pos > size || pos - start > MAX_LINE) return false;
  const from = start > 0 ? start - 1 : 0;
  const buf = await read_range(fh, from, pos);
  if (buf.length !== pos - from || buf[buf.length - 1] !== NL) return false;
  if (start > 0 && buf[0] !== NL) return false; // the line must begin at start
  return norm(buf.subarray(start - from, buf.length - 1).toString()) === norm(line);
}

// cached: null (read the whole file) or { anchor, line, mark } (mark: { pos, start } or null).
// -> { mode: "whole" | "mark" | "line" | "anchor" | "lost", mark_failed, text, line, pos, start, verified }
//    text: the unread complete lines (NULs removed); line / start / pos: the line to cache after they are stored and
//    its bytes (null: no line with a device time in the read); verified: { start, pos } of the cached line itself,
//    found by the anchor (an unmarked cache), for its mark.
async function read_monitor(file_path, cached) {
  const fh = await fsp.open(file_path, "r");
  try {
    const { size } = await fh.stat();
    let mode = "whole";
    let begin = 0;
    let mark_failed = false;
    let verified = null;
    let buf = null;
    if (cached && cached.mark && (await mark_holds(fh, size, cached.mark, cached.line))) {
      mode = "mark";
      begin = cached.mark.pos;
    } else if (cached) {
      buf = await read_range(fh, 0, size);
      if (cached.mark) {
        mark_failed = true;
        const e = from_line(buf, cached.line);
        mode = e === null ? "lost" : "line";
        begin = e === null ? 0 : e;
      } else {
        const f = from_anchor(buf, cached.anchor, cached.line);
        mode = f === null ? "lost" : "anchor";
        begin = f === null ? 0 : f.end;
        if (f && f.same) verified = { start: f.a, pos: f.end };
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
