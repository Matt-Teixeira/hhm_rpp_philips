"use strict";
// Philips MRI monitor reads by byte position (PLAN-PHILIPS-MRI-INSIGHTS.md §7; Codex MRI round 4 P1.1, P2.7).
// A read used to run read/sh/get_monitor_delta.sh with the cached line as a command argument: a failed command put
// that line (device output) into the exec error, the console and the run log. And matching the cached line's TEXT
// cannot tell its consumed occurrence from a later identical one: a repeat appended later hid the readings between.
// Now the read runs in this process, and the cache keeps, next to the line, the byte position just after it in the
// file (redis/philips_monitoring.js: <SME>.<file>.pos = {pos, h}, h = line_hash of the line it was written with).
//   mark    the bytes before pos are the cached line: read from pos. A cached line that had no newline yet and has
//           grown since is read again whole (from its start).
//   anchor  no usable mark (a value cached before this version, a mark from another line, a rotated, replaced or
//           rewritten file): the LAST line containing the cached device time, as the old reader did. The first read
//           after the upgrade keeps the old reader's boundary; every read after it uses the mark.
//   lost    neither: the whole file is unread (rotated, replaced, scrolled out), so it is read whole.
// NUL bytes the device writes are removed from the text and from compared lines; a trailing CR is ignored. The
// whole region is read from one open file, up to the size taken at the start: an append during the read is left
// for the next one, never half-read.
const fsp = require("node:fs").promises;
const crypto = require("node:crypto");

const NL = 0x0a;
const WINDOW = 64 * 1024; // bytes before a mark searched for the start of the cached line (monitor lines are short)

// The device time get_redis_line matches out of a cached line (the anchor).
const ANCHOR = /\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}|\d+-[A-Z]+-\d{4}\s+(-)?\d+|\d{4}-\d{2}-\d{2}\s+\d{2}:\d+/;

const strip_nul = (s) => (typeof s === "string" ? s.replace(/\u0000/g, "") : s);
const clean = (buf) => strip_nul(buf.toString()).replace(/\r$/, "");
const line_hash = (line) => crypto.createHash("sha1").update(String(line)).digest("hex").slice(0, 16);

// Lines of buf, last first: { a, b, end } (content a..b, end just after its newline, or buf.length)
function* lines_backward(buf) {
  let b = buf.length;
  if (b > 0 && buf[b - 1] === NL) b -= 1; // the last newline closes the last line
  let end = buf.length;
  while (b >= 0) {
    const nl = b > 0 ? buf.lastIndexOf(NL, b - 1) : -1;
    yield { a: nl + 1, b, end };
    if (nl < 0) return;
    end = nl + 1;
    b = nl;
  }
}

// The last non-blank line with a device time: { line, end } (end relative to buf), or null
function last_anchor(buf) {
  for (const l of lines_backward(buf)) {
    const text = clean(buf.subarray(l.a, l.b));
    if (text.trim() !== "" && ANCHOR.test(text)) return { line: text, end: l.end };
  }
  return null;
}

// Just after the last line containing the anchor as text, or null
function start_from_anchor(buf, anchor) {
  if (typeof anchor !== "string" || anchor === "") return null;
  for (const l of lines_backward(buf)) if (clean(buf.subarray(l.a, l.b)).includes(anchor)) return l.end;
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

// -> where the unread bytes start, or null when the position does not hold the cached line
async function start_from_mark(fh, size, pos, line) {
  if (!Number.isSafeInteger(pos) || pos <= 0 || pos > size || typeof line !== "string" || line === "") return null;
  const from = Math.max(0, pos - WINDOW);
  const win = await read_range(fh, from, Math.min(size, pos + 1));
  const at = pos - from; // index of pos in win
  const closed = win[at - 1] === NL; // the cached line ended with its newline
  const line_end = closed ? at - 1 : at;
  const nl = line_end > 0 ? win.lastIndexOf(NL, line_end - 1) : -1;
  if (nl < 0 && from > 0) return null; // longer than the window: not a cached line
  const ls = nl + 1;
  if (clean(win.subarray(ls, line_end)) !== line) return null;
  if (!closed && at < win.length && win[at] !== NL) return from + ls; // the open line grew: read it again whole
  return pos;
}

// cached: null (read the whole file) or { anchor, line, mark } (mark: { pos } or null).
// -> { mode: "whole" | "mark" | "anchor" | "lost", mark_failed, text, line, pos }
//    text: the unread part (NULs removed); line/pos: the line to cache after it is stored and the position just
//    after it (null: no line with a device time in the read).
async function read_monitor(file_path, cached) {
  const fh = await fsp.open(file_path, "r");
  try {
    const { size } = await fh.stat();
    let mode = "whole";
    let start = 0;
    let mark_failed = false;
    let buf = null;
    if (cached) {
      const s = cached.mark ? await start_from_mark(fh, size, cached.mark.pos, cached.line) : null;
      if (s !== null) {
        mode = "mark";
        start = s;
      } else {
        mark_failed = !!cached.mark;
        buf = await read_range(fh, 0, size);
        const a = start_from_anchor(buf, cached.anchor);
        mode = a === null ? "lost" : "anchor";
        start = a === null ? 0 : a;
      }
    }
    const region = buf ? buf.subarray(start) : await read_range(fh, start, size);
    const last = last_anchor(region);
    return {
      mode,
      mark_failed,
      text: strip_nul(region.toString()),
      line: last ? last.line : null,
      pos: last ? start + last.end : null,
    };
  } finally {
    await fh.close();
  }
}

module.exports = { read_monitor, line_hash, strip_nul, ANCHOR, last_anchor, start_from_anchor, WINDOW };
