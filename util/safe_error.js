// Run-log errors for the device-log parsers (PLAN-PHILIPS-MRI-INSIGHTS.md §7; Codex MRI-1-2 P1.2).
// The logger stores err.stack, and a database error's MESSAGE can quote a row value (invalid input syntax for
// type …: "<value>"; value too long; a stackless object can carry the whole query). So a parser never forwards the
// error itself: safe_error() keeps the error class, a code, the operation name and stack frames. No message text,
// no detail, no query.
// Frames (Codex MRI round 2 P1.4, round 3 P1.2): nothing is read from the supplied error's stack. Its message is
// part of err.stack, so a message with "\n    at <anything>:1:2" in it is indistinguishable from a frame, whatever
// the frame filter. The frames are generated here instead, from the call site (the catch that calls safe_error),
// by the runtime: their text is file paths of code that is running, never data. Each is kept as
// `    at <file>:<line>:<col>` (no function name), for files under this repository and node: internals.
// Header (Codex MRI round 4 P2.1, P3.2): the class and code are kept only when they are in a reviewed set (a
// shape check let any word through: name "PROBEWORD"), each property is read ONCE (a getter can answer the check
// and the copy differently), and inspection that throws (a Proxy) gives the fixed header "Error in <op>". Frame
// capture that throws gives a header-only error; Error.stackTraceLimit is restored in every case.
const path = require("node:path");
const os = require("node:os");

// Built-in classes and the classes of the clients these parsers use (pg, redis 4)
const NAMES = new Set([
  "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "EvalError", "URIError", "AggregateError",
  "AbortError", "SystemError", "DatabaseError", "ErrorReply", "ClientClosedError", "ConnectionTimeoutError",
  "SocketClosedUnexpectedlyError", "DisconnectsClientError", "ReconnectStrategyError", "WatchError",
]);
// Node system error codes (os.constants.errno) and the resolver and child-process codes a parser meets
const NODE_CODES = new Set([
  ...Object.keys(os.constants.errno || {}),
  "ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "EAI_FAIL",
  "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", "ERR_SOCKET_CLOSED", "ERR_STREAM_PREMATURE_CLOSE",
]);
// SQLSTATE: a reviewed class (two characters) and three code characters
const SQLSTATE = /^(?:0[0-9A-Z]|2[0-9A-F]|3[489BDF]|4[024]|5[3-8]|72|F0|HV|P0|XX)[0-9A-Z]{3}$/;
const OP = /^[\w .:-]{1,60}$/;
const ROOT = path.resolve(__dirname, "..") + path.sep;
const FRAME = /^ {4}at (?:.*\()?((?:\/|node:)[^():\s]+):(\d{1,7}):(\d{1,7})\)?$/;
const SELF = __filename;

// -> the call-site frames (the caller of safe_error first); [] when capture or formatting fails, or the stack hook
// cannot be set aside.
// V8 formats a captured stack lazily, on the first read of .stack, through Error.prepareStackTrace if one is set
// (Codex MRI round 5 P3-2: a throwing hook escaped the sanitizer, a custom one supplied its own text). So the hook is
// set aside, the stack is captured AND read once inside the guard with the default formatter, and everything is
// restored in finally. Round 6 P3-1: the hook's property is inspected by descriptor (no getter runs); an accessor, or
// a hook that is neither writable nor configurable, gives no frames; restoring is guarded too.
function call_site() {
  const holder = {};
  let limit, desc, swapped = false, stack = "";
  try {
    desc = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace");
    if (desc && !("value" in desc)) return []; // an accessor: reading or setting it runs code
    if (desc && desc.value !== undefined) {
      if (desc.configurable) Object.defineProperty(Error, "prepareStackTrace", { value: undefined, writable: true, configurable: true, enumerable: desc.enumerable });
      else if (desc.writable) Error.prepareStackTrace = undefined;
      else return [];
      swapped = true;
      const now = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace");
      if (!now || !("value" in now) || now.value !== undefined) return [];
    }
    limit = Object.getOwnPropertyDescriptor(Error, "stackTraceLimit");
    if (limit && !("value" in limit)) return [];
    Error.stackTraceLimit = 12;
    Error.captureStackTrace(holder, safe_error); // omits safe_error and everything above it
    const s = holder.stack; // formatted here, by the default formatter
    stack = typeof s === "string" ? s : "";
  } catch (_) {
    return [];
  } finally {
    try {
      if (limit && "value" in limit) Error.stackTraceLimit = limit.value;
    } catch (_) { /* nothing to restore into */ }
    try {
      if (swapped) {
        if (desc.configurable) Object.defineProperty(Error, "prepareStackTrace", desc);
        else Error.prepareStackTrace = desc.value;
      }
    } catch (_) { /* nothing to restore into */ }
  }
  const out = [];
  for (const line of stack.split("\n")) {
    const m = FRAME.exec(line);
    if (!m || m[1] === SELF) continue;
    if (m[1].startsWith("node:") || m[1].startsWith(ROOT)) out.push(`    at ${m[1]}:${m[2]}:${m[3]}`);
  }
  return out;
}

// -> [name, code], each read once; ["Error", null] when inspection throws
function header_parts(error) {
  try {
    if (!error || typeof error !== "object") return ["Error", null];
    const n = error.name; // read once: the check and the copy use this value
    const c = error.code;
    const name = typeof n === "string" && NAMES.has(n) ? n : "Error";
    const code = typeof c === "string" && (NODE_CODES.has(c) || SQLSTATE.test(c)) ? c : null;
    return [name, code];
  } catch (_) {
    return ["Error", null];
  }
}

function safe_error(error, op) {
  const where = typeof op === "string" && OP.test(op) ? op : "unknown";
  const [name, code] = header_parts(error);
  const head = `${name}${code ? ` ${code}` : ""} in ${where}`;
  const out = new Error(head); // String(out) and out.message: the head line only
  out.code = code;
  out.op = where;
  out.stack = [head, ...call_site()].join("\n");
  return out;
}

module.exports = safe_error;
module.exports.NAMES = NAMES;
