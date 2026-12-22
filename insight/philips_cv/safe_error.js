"use strict";
// Safe error text for everything CV-5 writes (PLAN-PHILIPS-CV-INSIGHTS.md §10.7; Codex CV-5 P2-1): run_log
// events (util.app_run_logs), job_state stats.error, the rehearsal record and CLI failures.
//
// The Philips logger stores err.stack (message + frames). Connection errors put the target in the MESSAGE
// (`getaddrinfo ENOTFOUND <host>`, `connect ECONNREFUSED <ip>:<port>`, a certificate altname mismatch), so the
// message is masked here: the configured hosts, IPv4 / IPv6 addresses (with any port), the name after a DNS
// error code, and certificate host / altname lists. A PG error's detail / where / query / hint are never
// copied. No dependency: loaded by index.js before the wrapper.

const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g;
const IPV6 = /\[?\b(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}\b\]?(?::\d+)?/gi;
const DNS = /\b(ENOTFOUND|EAI_AGAIN|EAI_FAIL|ENODATA|ESERVFAIL)\s+\S+/g;
const ALTNAMES = /(Host: )[^\s.]+(?:\.[^\s.]+)*\.?|(altnames: ).*$/gm;
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function mask(text) {
  let s = String(text == null ? "" : text);
  // docker paradigm keys (PGHOST family, REDIS_HOST) and the pre-docker names, so an old .env is masked too
  for (const k of ["PGHOST", "PG_HOST", "REDIS_HOST", "REDIS_IP"]) {
    const v = process.env[k];
    if (v && v.length >= 3) s = s.replace(new RegExp(escape(v), "g"), "<host>");
  }
  return s.replace(DNS, "$1 <host>").replace(ALTNAMES, (m, h, a) => `${h || a}<host>`).replace(IPV4, "<ip>").replace(IPV6, (m) => (/::|[a-f]/i.test(m) ? "<ip>" : m)); // an IPv6 has "::" or a hex letter; a clock time has neither
}

// -> the masked message (for stats.error, records, CLI output)
const safe_message = (e) => mask(e && e.message !== undefined ? e.message : e);

// -> a new Error with only the masked message, the error code and the stack frames (file:line, no values)
function safe_error(e) {
  const out = new Error(safe_message(e));
  const frames = e && typeof e.stack === "string" ? e.stack.split("\n").filter((l) => /^\s+at /.test(l)) : [];
  if (e && typeof e.code === "string" && /^[A-Z0-9_]{1,16}$/.test(e.code)) out.code = e.code;
  out.stack = [`Error${out.code ? ` [${out.code}]` : ""}: ${out.message}`, ...frames.map(mask)].join("\n");
  return out;
}

// addLogEvent -> the same signature, with err and string note values masked (the vendored wrapper puts
// preflight messages in note.skipped / note.reason).
function safe_logger(addLogEvent) {
  return (type, run_log, func, tag, note, err) => {
    const n = note && typeof note === "object"
      ? Object.fromEntries(Object.entries(note).map(([k, v]) => [k, typeof v === "string" ? mask(v) : v]))
      : note;
    return addLogEvent(type, run_log, func, tag, n, err ? safe_error(err) : err);
  };
}

module.exports = { mask, safe_message, safe_error, safe_logger };
