"use strict";
// CV-2a: the one template mask for Philips CV (log.philips_cv_eventlog description / message).
// Read-only evidence; becomes part of insight/philips_cv/rules.js once the mapping is agreed.
//
// light(): what the inventory SQL also does (sql/10_inventory.sql), so SQL output and raw text agree:
//   tabs / CR / LF -> one space, trim spaces, 0x<hex>, every digit run -> '#',
//   ExaminationID / SeriesInstanceUID values -> <id> (they sit in the 510020540 / 510610018 descriptions).
// sensitive(): IPs, host names, AE titles, user names, serials, host IDs, e-mail, key fingerprints,
//   object hashes, preset names, long ID-like tokens, DICOM person names -> <ip> <host> <user> <serial> ...
// mask() = cut(sensitive(light(raw)), 120). sensitive() is idempotent, so mask(sqlLight) = mask(raw).
// PHI rule (plan §3 Q6): no template may keep an exam / patient / series ID, a name, an IP, a host or a serial.

const ID_KEYS = "ExaminationID|PatientID|StudyID|AccessionNumber|StudyInstanceUID|SeriesInstanceUID|SOPInstanceUID";

function light(s) {
  return String(s == null ? "" : s)
    .replace(/[\t\r\n]+/g, " ")
    .replace(/^ +| +$/g, "")
    .replace(/\b0x[0-9A-Fa-f]+/g, "0x<hex>")
    .replace(/[0-9]+/g, "#")
    .replace(/\b(ExaminationID|SeriesInstanceUID) = \S+/g, "$1 = <id>");
}

const SENSITIVE = [
  // IDs typed or generated per exam / patient / series
  [new RegExp(`\\b(${ID_KEYS})(\\s*[=:]\\s*)(?!<id>)[^\\s,;]+`, "g"), "$1$2<id>"],
  // DICOM person names (FAMILY^GIVEN) and e-mail
  [/[^\s,;:()[\]{}"']*\^[^\s,;:()[\]{}"']*/g, "<name>"],
  [/[\w.#+-]+@[\w#-]+(\.[\w#-]+)+/g, "<email>"],
  // network: dotted quads (versions too: safe side), MACs
  [/(?<![#.\w])#(\.#){3}(?![.#\w])/g, "<ip>"],
  [/\b[0-9A-Fa-f#]{1,2}([:-][0-9A-Fa-f#]{1,2}){5}\b/g, "<mac>"],
  // host names / AE titles / DICOM nodes
  [/\b(Dicom Node) (?!<host>)\S+/gi, "$1 <host>"],
  [/\b(Node name is|AE Title|IP HostName|Host ?Name|Computer ?Name|Workstation Name|Calling AE|Called AE)([\s:]*)(?!<host>)[^\s,:][^\s,]*/gi, "$1$2<host>"],
  [/\bHost ?ID(\s*[:=]\s*)(?!<host>)\S+/gi, "HostID$1<host>"],
  [/(^|\s)(?!<)[A-Za-z0-9#_.-]+\\[A-Za-z0-9#_.$-]+(?= executed )/g, "$1<user>"],
  [/\bPHILIPS-[A-Z0-9#]+/g, "<host>"],
  [/\\\\(?!<host>)[^\\\s.][^\\\s]*\\/g, "\\\\<host>\\"],
  // user names: Windows accounts and sshd
  [/\bUser: (?!<user>)[^,)]+/g, "User: <user>"],
  [/\b(for invalid user|invalid user|Invalid user|from user|for) (?!<user>)(?!invalid\b)\S+(?= (from |<ip>))/g, "$1 <user>", /^sshd\b/],
  [/\b((?:SHA|MD)#?):(?!<key>)\S+/g, "$1:<key>"],
  // serial numbers
  [/\b(S\/N|SN|Serial|[A-Za-z]*SerialNumber)(\s*[:=]\s*)(?!<serial>)(\{[^}]*\}|[^,\s\[]+)/g, "$1$2<serial>"],
  // user-named presets / rooms (FlexVision) and object hashes
  [/\b(name|room|location)=(?!<text>)[^,=]*?(?=,| in [A-Za-z]+$| [a-z]+=|$)/g, "$1=<text>"],
  [/@(?!<)[0-9a-f#]{3,}(?![\w#])/g, "@<obj>"],
  // patient-mix resolution lines: keep the head only
  [/^(ResolvePatientMix ?:).*$/, "$1 <text>"],
  // long ID-like tokens (base64 / hashes): mixed case, a digit, 20+ characters
  // (random-looking only: starts lower-case or with / + =, or has / + = inside, or a lower-case letter right after a digit;
  //  CamelCase identifiers such as BLObjectShutter#Close stay readable)
  [/(?<![\w/+=#<])(?=[A-Za-z0-9+/=#]{20,}(?![\w/+=#]))(?=[A-Za-z0-9+/=#]*[a-z])(?=[A-Za-z0-9+/=#]*[A-Z])(?=[A-Za-z0-9+/=#]*#)(?=[a-z/+=]|[A-Za-z0-9#]*[/+=]|[A-Za-z0-9+/=]*#[a-z])[A-Za-z0-9+/=#]{20,}/g, "<id>"],
];

function sensitive(t) {
  let s = t;
  for (const [re, to, only] of SENSITIVE) if (!only || only.test(s)) s = s.replace(re, to);
  return s;
}

const MAX = 120;
const mask = (s) => sensitive(light(s)).slice(0, MAX);

// Residual check (what must never remain in a stored template).
const RESIDUAL = [
  ["ip", /\d+\.\d+\.\d+\.\d+|(?<![#.\w])#(\.#){3}(?![.#\w])/],
  ["id_value", new RegExp(`\\b(${ID_KEYS})\\s*[=:]\\s*(?!<id>)[^\\s,;]`)],
  ["serial_value", /\b(S\/N|SN|Serial|[A-Za-z]*SerialNumber)\s*[:=]\s*(?!<serial>)[^,\s\[]/],
  ["host_value", /\b(Dicom Node (?!<host>)\S|(Node name is|AE Title|HostName)[\s:]*(?!<host>)[^\s:,<])/i],
  ["user_value", /\bUser: (?!<)[^,)]|^sshd\b.*\b(for|Invalid user|from user) (?!<user>|invalid\b)\S+ (from |<ip>)/],
  ["set_value", /\bSet(Patient|Operator|Physician|Accession|Gender|Examination|Study)\w*\b.*Execute\(\)\s*[^\s\[]/],
  ["caret", /\^/],
  ["email", /[\w.#+-]+@[\w#-]+\.[A-Za-z]{2,}/],
  ["long_token", /(?<![\w/+=#<])(?=[A-Za-z0-9+/=#]*[a-z])(?=[A-Za-z0-9+/=#]*[A-Z])(?=[A-Za-z0-9+/=#]*#)(?=[a-z/+=]|[A-Za-z0-9#]*[/+=]|[A-Za-z0-9+/=]*#[a-z])[A-Za-z0-9+/=#]{20,}(?![\w/+=#])/],
  ["digit", /[0-9]/],
];
const residual = (t) => RESIDUAL.filter(([, re]) => re.test(t)).map(([k]) => k);

module.exports = { light, sensitive, mask, residual, MAX };
