#!/bin/bash
# Lines of a Philips MRI monitor file after the cached line (PLAN-PHILIPS-MRI-INSIGHTS.md §7; Codex MRI-1-2 P2.10,
# MRI round 3 P2.5).
#   $1  the anchor: the device timestamp matched out of the cached line (EX: 2023-01-03<TAB>15:44:51)
#   $2  the file path
#   $3  optional: the cached line itself (NULs and a trailing CR removed)
# NUL bytes the device writes are removed BEFORE comparing, and a trailing CR is ignored, so a cleaned cached line
# still matches its line. The start is the LAST line equal to $3; only when no line equals it (a value cached by an
# older version, with a CR or other bytes the new reader drops), the LAST line containing the anchor as literal text.
# Matching the whole line keeps a reading appended later with the SAME timestamp but another value: a timestamp-only
# match started after that later reading and lost the one before it.
# Exit 0: the start was found; stdout = the lines after it (empty: nothing new).
# Exit 3: neither is in the file (rotated, replaced, or scrolled out of a rolling window); stdout empty.
# Any other status: the file could not be read.
set -ue

[ -r "$2" ] || exit 2 # unreadable or missing: never mistaken for a missing anchor

# The values go through the environment, not awk -v (which turns a backslash sequence in them into another byte).
tr -d '\000' < "$2" | PMR_ANCHOR="$1" PMR_FULL="${3-}" awk '
  BEGIN { a = ENVIRON["PMR_ANCHOR"]; full = ENVIRON["PMR_FULL"] }
  { line[NR] = $0; n = $0; sub(/\r$/, "", n) }
  full != "" && n == full { last_full = NR }
  index($0, a) { last = NR }
  END {
    start = last_full ? last_full : last
    if (!start) exit 3
    for (i = start + 1; i <= NR; i++) print line[i]
  }'
