// Run-log errors for the device-log parsers (PLAN-PHILIPS-MRI-INSIGHTS.md §7; Codex MRI-1-2 P1.2).
// The logger stores err.stack, and a database error's MESSAGE can quote a row value (invalid input syntax for
// type …: "<value>"; value too long; a stackless object can carry the whole query). So a parser never forwards the
// error itself: safe_error() keeps the error class, a validated code (SQLSTATE or a Node errno code), the
// operation name and the stack frames (file:line). No message text, no detail, no query.
const SQLSTATE = /^[0-9A-Z]{5}$/;
const NODE_CODE = /^E[A-Z]+$/;

function safe_error(error, op) {
  const e = error && typeof error === "object" ? error : {};
  const name = typeof e.name === "string" && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : "Error";
  const code = typeof e.code === "string" && (SQLSTATE.test(e.code) || NODE_CODE.test(e.code)) ? e.code : null;
  const where = typeof op === "string" && /^[\w .:-]{1,60}$/.test(op) ? op : "unknown";
  const frames = typeof e.stack === "string" ? e.stack.split("\n").filter((l) => /^ {4}at /.test(l)) : [];
  const head = `${name}${code ? ` ${code}` : ""} in ${where}`;
  const out = new Error(head); // String(out) and out.message: the head line only
  out.code = code;
  out.op = where;
  out.stack = [head, ...frames].join("\n");
  return out;
}

module.exports = safe_error;
