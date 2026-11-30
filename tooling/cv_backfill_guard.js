"use strict";
// Pure parts of tooling/cv_backfill.js (no DB, no Redis): the folder lists and the coverage guard.
// PLAN-PHILIPS-CV-INSIGHTS.md §7.4, §7.16.

// The share of a file's records that may already be in the DB inside its device-time window.
// Default: 10% (an export whose window is mostly loaded already is likely loaded under another
// capture time). For a folder named in an --allow-covered list (reviewed by hand: its window
// closes a real gap and the covered rows are edge overlap with its neighbours): 50%. Above that the
// folder is refused even when listed, so a whole duplicate can never get through.
const MAX_COVERED_SHARE = 0.1;
const MAX_COVERED_SHARE_ALLOWED = 0.5;

// "<SME>\t<daily folder>" per line; "#" starts a comment; blank lines ignored.
function parse_list(text) {
  return text.split("\n")
    .map((l) => l.replace(/#.*/, "").trim()).filter(Boolean)
    .map((l) => { const [sme, folder] = l.split(/\s+/); return { sme, folder }; });
}

const key = (sme, folder) => `${sme}\t${folder}`;

function allow_set(text) {
  return new Set(parse_list(text).map(({ sme, folder }) => key(sme, folder)));
}

// null = the folder may be loaded; otherwise the refusal text.
function covered_refusal(covered, records, allowed) {
  const share = allowed ? MAX_COVERED_SHARE_ALLOWED : MAX_COVERED_SHARE;
  if (covered <= share * records) return null;
  return allowed
    ? `the window is already covered by daily rows (over ${share * 100}%, even with --allow-covered)`
    : "the window is already covered by daily rows";
}

module.exports = { MAX_COVERED_SHARE, MAX_COVERED_SHARE_ALLOWED, parse_list, allow_set, key, covered_refusal };
