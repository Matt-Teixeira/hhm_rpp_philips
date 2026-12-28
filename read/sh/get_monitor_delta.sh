#!/bin/bash
# Lines of a Philips MRI monitor file after the cached anchor (PLAN-PHILIPS-MRI-INSIGHTS.md §7; Codex MRI-1-2 P2.10).
#   $1  the anchor: the device timestamp matched out of the last cached line (EX: 2023-01-03<TAB>15:44:51)
#   $2  the file path
# NUL bytes the device writes are removed BEFORE comparing, so a cleaned cached anchor still matches its line.
# The anchor is matched as literal text (not a regex), at its LAST occurrence: a timestamp that also appears earlier
# in the file no longer repeats the lines between.
# Exit 0: the anchor was found; stdout = the lines after it (empty: nothing new).
# Exit 3: the anchor is not in the file (rotated, replaced, or scrolled out of a rolling window); stdout empty.
# Any other status: the file could not be read.
set -ue

[ -r "$2" ] || exit 2 # unreadable or missing: never mistaken for a missing anchor

tr -d '\000' < "$2" | awk -v a="$1" '
  { line[NR] = $0 }
  index($0, a) { last = NR }
  END {
    if (!last) exit 3
    for (i = last + 1; i <= NR; i++) print line[i]
  }'
