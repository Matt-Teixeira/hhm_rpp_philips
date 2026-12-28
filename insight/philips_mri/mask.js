"use strict";
// Philips MRI: the one template mask (PLAN-PHILIPS-MRI-INSIGHTS-CODES.md §0 "Masking", Q21). Everything from
// `function light` down is ~/philips_mri_evidence/mri2a/mask.js VERBATIM (test: rules.test.js "mask = mri2a/mask.js").
// The runtime applies mask() IN MEMORY only, to classify a line (rules.js); the masked text is never stored,
// logged or printed (Q21). guard() / words() / residual() are for tooling.
//
// light(): tabs / CR / LF -> one space, collapse spaces, trim; GUIDs -> <guid>; 0x<hex>; every digit run -> '#'.
// sensitive(): a PHI keyword cuts the rest of the message; quoted strings, IPs, MACs, e-mail, URLs, UNC paths, FQDNs,
//   user paths, keyed hosts / users / serials, DICOM ^ names, UIDs, hex ids, long tokens, honorific + name.
// mask() = cut(sensitive(light(raw)), 120).

function light(s) {
  return String(s == null ? "" : s)
    .replace(/[\t\r\n]+/g, " ")
    .replace(/ {2,}/g, " ")
    .replace(/^ +| +$/g, "")
    .replace(/\{?[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\}?/g, "<guid>")
    .replace(/\b0x[0-9A-Fa-f]+/g, "<hex>")
    .replace(/[0-9]+/g, "#");
}

// Patient-data cut: from the first match to the end of the message becomes "<keyword> <text>".
//  (a) a PHI word not preceded by a letter (so AccessPatientInfo stays readable), any case;
//  (b) any word starting with "patient" (PatientName, PatientID, patients);
//  (c) a CamelCase / snake_case key part: ...Name, ...Birth..., ...Accession..., ...Physician..., ...MRN.
const PHI_WORDS = [
  "pat_?id", "pat_?name", "patname", "patid", "name", "names", "birth", "birthdate", "dob", "accession",
  "accessionnumber", "mrn", "physician", "referring", "performing", "operator", "requesting", "worklist",
  "mpps", "sex", "gender", "address", "phone", "institution", "hospital", "comments?", "remarks?", "issuer",
  "admission", "visit", "requested", "studydescription", "seriesdescription", "description", "examname",
  "first ?name", "last ?name", "family ?name", "given ?name", "surname",
];
const PHI_CUTS = [
  new RegExp(`(?<![A-Za-z<])(${PHI_WORDS.join("|")})(?![A-Za-z>])`, "i"),
  /(?<![A-Za-z<])(patient\w*)/i,
  /(?<=[a-z_])(Name|Birth\w*|Accession\w*|Physician\w*|MRN|Surname)(?![a-z>])/,
];
function phiFirst(s) {
  let best = null;
  for (const re of PHI_CUTS) { const m = re.exec(s); if (m && (best === null || m.index < best.index)) best = m; }
  return best;
}
function phiCut(s) {
  const best = phiFirst(s);
  if (!best) return s;
  return s.slice(0, best.index) + best[1] + " <text>";
}

// Run before the PHI cut: values that look like words to it (hospital.org, user names in paths).
const NETWORK = [
  [/[\w.#+-]+@[\w#-]+(\.[\w#-]+)+/g, "<email>"],
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s,;)]+/gi, "<url>"],
  [/\\\\(?!<host>)[^\\\s]+/g, "\\\\<host>"],
  [/\b(Users|Documents and Settings|home)([\\/])(?!<user>)[^\\/\s]+/gi, "$1$2<user>"],
  [/(?<![\\\w:.<])[A-Za-z][A-Za-z0-9#_-]*\\(?!<)[A-Za-z][A-Za-z0-9#._$-]*(?=[\s,;)]|$)/g, "<user>"],
  // dotted quads (versions too: safe side), MACs, IPv6
  [/(?<![#.\w])#(\.#){3}(?![.#\w])/g, "<ip>"],
  [/(?<![\w:#])[0-9A-Fa-f#]{1,2}([:-][0-9A-Fa-f#]{1,2}){5}(?![\w:#])/g, "<mac>"],
  [/(?<![\w:#])(?=[0-9A-Fa-f#:]*[a-fA-F#])[0-9A-Fa-f#]{1,4}(:[0-9A-Fa-f#]{0,4}){3,7}(?![\w:#])/g, "<ip>"],
  // DICOM UIDs (digits already '#'): #.#.#.#.# (5+ parts)
  [/(?<![\w.])#(\.#){4,}(?![\w])/g, "<uid>"],
  // FQDNs ending in a TLD-like word, lower or upper case (a Capitalised last part is a .NET namespace: System.Net)
  [/(?<![\w<.])[A-Za-z][\w#-]*(\.[A-Za-z#][\w#-]*)*\.(com|org|net|edu|gov|local|lan|corp|intra|internal|COM|ORG|NET|EDU|GOV|LOCAL|LAN|CORP)\b/g, "<host>"],
];

// keyed values. A value after ':' or '=' is always masked; after a space only when it looks like a name
// (has a '#' digit mark, or is upper case, 3+ characters).
const looksLikeName = (v) => /#/.test(v) || /^[A-Z][A-Z0-9#_.-]{2,}$/.test(v);
const keyed = (re, ph) => [re, (m, k, sep, v) => (/[:=]/.test(sep) || looksLikeName(v) ? `${k}${sep}${ph}` : m)];
const VAL = "(\\{[^}<]*\\}|[^\\s,;:)\\]=<]+)(?=[\\s,;:)\\]]|$)";

const SENSITIVE = [
  // quoted values: examcard / protocol / file names a site types
  [/"[^"]*"/g, "<q>"],
  [/'[^']*'/g, "<q>"],
  [/“[^”]*”|«[^»]*»/g, "<q>"],
  [/["“”«»]/g, ""], // an unpaired quote left by the PHI cut or the 200-character SQL cut
  // keyed hosts / users / serials / AE titles
  keyed(new RegExp(`\\b(calling ?ae|called ?ae|remote ?ae|ae ?title|aet|ae|host ?name|host|computer ?name|computer|machine|node|server|client|station ?name|workstation|peer|dns|domain)(\\s*[:=]\\s*|\\s+)${VAL}`, "gi"), "<host>"),
  keyed(new RegExp(`\\b(user ?name|user|login|logon|account|owner)(\\s*[:=]\\s*|\\s+)${VAL}`, "gi"), "<user>"),
  [new RegExp(`\\b(S\\/N|SN|serial(?: ?(?:no|number|nr))?|[A-Za-z]*SerialNumber|sys(?:tem)? ?id|equipment ?id)(\\s*[:=#]\\s*|\\s+)${VAL}`, "gi"),
    (m, k, sep, v) => (/[:=#]/.test(sep) || /[#A-Z]/.test(v) ? `${k}${sep}<serial>` : m)],
  // DICOM person names (FAMILY^GIVEN), honorific + name
  [/[^\s,;:()[\]{}"'<>]*\^[^\s,;:()[\]{}"'<>]*/g, "<name>"],
  [/\b(Dr|Mr|Mrs|Ms|Miss|Prof)\.?\s+(?!<)[A-Za-z][\w'-]*(\s+[A-Z][\w'-]*)?/g, "$1 <name>"],
  // hex ids left after the digit mask (thread ids, handles, hashes): a token of '#' and hex letters with both
  [/(?<![\w<#>])(?=[A-Fa-f#]*#)(?=[A-Fa-f#]*[A-Fa-f])[A-Fa-f#]{2,}(?![\w#<])/g, "<hex>"],
  // long ID-like tokens (base64 / hashes): 16+ characters, a digit mark, upper and lower case, no '_' (product
  // identifiers such as MPADEFSN_validate_init or MPUGEO_val# stay readable)
  [/(?<![\w/+=#<-])(?=[A-Za-z0-9+/=#]{16,}(?![\w/+=#-]))(?=[A-Za-z0-9+/=#]*#)(?=[A-Za-z0-9+/=#]*[a-z])(?=[A-Za-z0-9+/=#]*[A-Z])[A-Za-z0-9+/=#]{16,}/g, "<id>"],
];

function sensitive(t) {
  let s = t;
  for (const [re, to] of NETWORK) s = s.replace(re, to);
  s = phiCut(s);
  for (const [re, to] of SENSITIVE) s = s.replace(re, to);
  return s.replace(/ {2,}/g, " ").replace(/^ +| +$/g, "");
}

const MAX = 120;
const mask = (s) => sensitive(light(s)).slice(0, MAX).replace(/<[a-z]*$/, "").replace(/ +$/, "");

// Names of processes / groups (subsystem, group_1): light mask and network values only, no PHI cut (process names
// such as philips.pmsmr.patientadministra are product wording); the cross-site guard runs on them as on templates.
const maskName = (s) => { let t = light(s); for (const [re, to] of NETWORK) t = t.replace(re, to); return t.slice(0, 40); };

// Cross-site word guard. words(t) = the letter-bearing tokens a guard decides on (placeholders excluded).
const WORD_RE = /(?<![<\w#])(?!<)[A-Za-z#_][A-Za-z0-9#_.-]*[A-Za-z0-9_#]|(?<![<\w#])[A-Za-z](?![\w#])/g;
const words = (t) => (t.match(WORD_RE) || []).filter((w) => /[A-Za-z]{2,}/.test(w));
// keep(word) -> boolean; returns the template with every other word replaced by <w>
const guard = (t, keep) => t.replace(WORD_RE, (w) => (!/[A-Za-z]{2,}/.test(w) || keep(w) ? w : "<w>"));

// Residual check (what must never remain in a stored template).
const RESIDUAL = [
  ["digit", /[0-9]/],
  ["ip", /(?<![#.\w])#(\.#){3}(?![.#\w])/],
  ["uid", /(?<![\w.])#(\.#){4,}/],
  ["caret_name", /\^/],
  ["email", /@[\w#-]+\.[A-Za-z]{2,}/],
  ["quote", /["“«]|'[^']*'/],
  ["unc", /\\\\(?!<host>)[^\s\\]/],
  // a patient word followed by anything but <text> (a bare keyword at the 120-character cut is fine)
  ["phi_keyword_tail", { test: (t) => { const m = phiFirst(t); return !!m && !["", "<text>"].includes(t.slice(m.index + m[1].length).trim()); } }],
  ["fqdn", /\b[A-Za-z][\w#-]*\.(com|org|net|edu|local|lan|corp|COM|ORG|NET|EDU|LOCAL|LAN|CORP)\b/],
  ["keyed_host", /\b(host ?name|computer ?name|ae ?title|aet)\s*[:=]\s*(?!<)\S/i],
  ["keyed_serial", /\b(S\/N|serial ?(no|number)?|SerialNumber)\s*[:=]\s*(?!<)[^\s,]*[#A-Z]/i],
];
const residual = (t) => RESIDUAL.filter(([, re]) => re.test(t)).map(([k]) => k);

module.exports = { light, sensitive, mask, residual, words, guard, MAX, phiCut, maskName };
