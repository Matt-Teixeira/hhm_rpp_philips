// Run-log errors for the device-log parsers (PLAN-PHILIPS-MRI-INSIGHTS.md §7; Codex MRI-1-2 P1.2).
// The logger stores err.stack, and a database error's MESSAGE can quote a row value (invalid input syntax for
// type …: "<value>"; value too long; a stackless object can carry the whole query). So a parser never forwards the
// error itself: safe_error() keeps the error class, a validated code (SQLSTATE or a Node errno code), the
// operation name and the stack frames. No message text, no detail, no query.
// Frames (Codex MRI round 2 P1.4): a message with a newline and "    at …" in it looks like a frame inside
// err.stack. So a frame is kept only as `    at <file>:<line>:<col>`, with no function name, and only when <file>
// is a file that exists under this repository, or a node: internal module. Anything else is dropped. Text injected
// into a message can then only produce the path of a file that is already in the repository.
const fs = require("node:fs");
const path = require("node:path");

const SQLSTATE = /^[0-9A-Z]{5}$/;
const NODE_CODE = /^E[A-Z]+$/;
const ROOT = path.resolve(__dirname, "..") + path.sep;
const FRAME = /^ {4}at (?:.*\()?((?:\/|node:)[^():\s]+):(\d{1,7}):(\d{1,7})\)?$/;
const NODE_MODULE = /^node:[a-z_]+(\/[a-z_]+)*$/;
const known = new Map(); // file -> exists under ROOT (errors are rare; the answer is cached)

function frame(line) {
  const m = FRAME.exec(line);
  if (!m) return null;
  const file = m[1];
  let ok;
  if (file.startsWith("node:")) ok = NODE_MODULE.test(file);
  else {
    if (!known.has(file)) {
      const abs = path.resolve(file);
      known.set(file, abs === file && abs.startsWith(ROOT) && fs.existsSync(abs) && fs.statSync(abs).isFile());
    }
    ok = known.get(file);
  }
  return ok ? `    at ${file}:${m[2]}:${m[3]}` : null;
}

function safe_error(error, op) {
  const e = error && typeof error === "object" ? error : {};
  const name = typeof e.name === "string" && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : "Error";
  const code = typeof e.code === "string" && (SQLSTATE.test(e.code) || NODE_CODE.test(e.code)) ? e.code : null;
  const where = typeof op === "string" && /^[\w .:-]{1,60}$/.test(op) ? op : "unknown";
  const frames = typeof e.stack === "string" ? e.stack.split("\n").map(frame).filter(Boolean) : [];
  const head = `${name}${code ? ` ${code}` : ""} in ${where}`;
  const out = new Error(head); // String(out) and out.message: the head line only
  out.code = code;
  out.op = where;
  out.stack = [head, ...frames].join("\n");
  return out;
}

module.exports = safe_error;
