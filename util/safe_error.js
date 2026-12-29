// Run-log errors for the device-log parsers (PLAN-PHILIPS-MRI-INSIGHTS.md §7; Codex MRI-1-2 P1.2).
// The logger stores err.stack, and a database error's MESSAGE can quote a row value (invalid input syntax for
// type …: "<value>"; value too long; a stackless object can carry the whole query). So a parser never forwards the
// error itself: safe_error() keeps the error class, a validated code (SQLSTATE or a Node errno code), the
// operation name and stack frames. No message text, no detail, no query.
// Frames (Codex MRI round 2 P1.4, round 3 P1.2): nothing is read from the supplied error's stack. Its message is
// part of err.stack, so a message with "\n    at <anything>:1:2" in it is indistinguishable from a frame, whatever
// the frame filter. The frames are generated here instead, from the call site (the catch that calls safe_error),
// by the runtime: their text is file paths of code that is running, never data. Each is kept as
// `    at <file>:<line>:<col>` (no function name), for files under this repository and node: internals.
const path = require("node:path");

const SQLSTATE = /^[0-9A-Z]{5}$/;
const NODE_CODE = /^E[A-Z]+$/;
const ROOT = path.resolve(__dirname, "..") + path.sep;
const FRAME = /^ {4}at (?:.*\()?((?:\/|node:)[^():\s]+):(\d{1,7}):(\d{1,7})\)?$/;
const SELF = __filename;

// -> the call-site frames (the caller of safe_error first)
function call_site() {
  const holder = {};
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 12;
  Error.captureStackTrace(holder, safe_error); // omits safe_error and everything above it
  Error.stackTraceLimit = limit;
  const out = [];
  for (const line of String(holder.stack || "").split("\n")) {
    const m = FRAME.exec(line);
    if (!m || m[1] === SELF) continue;
    if (m[1].startsWith("node:") || m[1].startsWith(ROOT)) out.push(`    at ${m[1]}:${m[2]}:${m[3]}`);
  }
  return out;
}

function safe_error(error, op) {
  const e = error && typeof error === "object" ? error : {};
  const name = typeof e.name === "string" && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : "Error";
  const code = typeof e.code === "string" && (SQLSTATE.test(e.code) || NODE_CODE.test(e.code)) ? e.code : null;
  const where = typeof op === "string" && /^[\w .:-]{1,60}$/.test(op) ? op : "unknown";
  const head = `${name}${code ? ` ${code}` : ""} in ${where}`;
  const out = new Error(head); // String(out) and out.message: the head line only
  out.code = code;
  out.op = where;
  out.stack = [head, ...call_site()].join("\n");
  return out;
}

module.exports = safe_error;
