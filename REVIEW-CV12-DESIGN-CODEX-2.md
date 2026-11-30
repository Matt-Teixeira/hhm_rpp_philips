# Philips CV-1 / CV-2 design review — round 2

Reviewed only the revised parts in `REVIEW-CV12-DESIGN-HANDOFF-2.md`, against
`PLAN-PHILIPS-CV-INSIGHTS.md` §8 at **965d2ec**, its diff from e021b72, the round-1
review and §8.9 answers. Evidence included `out/60`, `out/61`, `out/64`, and the
relevant parser, classifier, backfill-lock and GE runner/verifier sources.

**Result: four P2 findings; no P1 or P3 findings. All four require a design
change before the build.** Resolved round-1 findings are not repeated below.

No database, Redis or device connection; no `.env`, evidence `src/`, or
`out/db_*.json` reads. Only this review file was written; no commit. Checks used
synthetic inputs in memory. The counting examples evaluate the proposed rules,
not an extract implementation. Symbols below denote synthetic event identities,
not source identifiers. Their production frequency is unknown; no additional
production number is needed to establish these failures, and no SQL was run.

## P1

None.

## P2

### P2-1 — The new typed-output digest splits a partially parsed report from its corrected copy

**Plan:** §8.4 “Event identity” (Q32), §8.5 “Old and new parser”, §8.9 Q32.
**Disposition: must change the design before the build.**

Removing `subsystem_number` and `thread_name` answers that round-1 failure.
However, the newly added digest introduces another mismatch on the same known
I2 path: the old parser can lose part of the memo itself, after successfully
reading some typed fields.

Consider one 10000015 report whose unit field and first counter precede a
non-UTF-8 byte, with the remaining counters after it. The old UTF-8 path truncates
the memo at that byte; the corrected Latin-1 path retains the remaining fields.
The unchanged classifier consequently emits one fact from the old copy and 19
from the corrected copy. Their shared first counter has exactly the same unit,
dimension and value. All fields in the revised base tuple agree, but the
**typed-output digests differ**, so that shared fact has two event hashes.
Processing both exports stores **20 counter facts for one 19-counter report**.
The new `dim` key cannot prevent a conflict between different hashes.

I reproduced those results using the repo's regex and `decode.js`, and
`cv2a/mapping.js`, with a synthetic record: equal revised base tuple, one versus
19 outputs, one identical output re-emitted under a different digest. No memo
value or serial was printed.

Specify how partial old typed reports are reconciled with fuller copies, or how
they are withheld and accounted for. The complete typed-output digest cannot
simultaneously identify the report across this parser correction and distinguish
real counter updates. The compatibility-fixture gate is useful, but the current
identity contract cannot pass this fixture without a policy change. Add this
partial-memo case in both export orders; assert 19 facts, not merely idempotence
of a second run. This concerns the new digest, not the removed suffix fields.

### P2-2 — One changed whole second makes a real copy add all its unchanged events

**Plan:** §8.4 “Stretches, views and counting” (Q33), §8.5 accuracy and copy
tests, §8.9 P2-3 answer. **Disposition: must change the design before the build.**

Take two overlapping device windows stored in one capture group. Both run from
second 5 down to second 1, so second 3 is whole in both. The first window contains
X at second 3. The second copies that window but also contains a delayed row Y
with that device timestamp. X is the same real event in both windows; Y is an
additional event. Their whole-second multisets are `{X}` and `{X,Y}`.

The revised rule sees a difference and declares the entire second stretch
**not a copy**, adding its rows. X then counts **twice instead of once**; Y
counts once. The error affects unchanged copied rows throughout that stretch,
not just the newly added row. A copied window with a delayed/rewritten record
is not equivalent to a second period of real operation after a clock change.

This is a remaining part of round-1 P2-3: replacing a time threshold with this
all-or-nothing content test still does not distinguish those cases. It also
exceeds the newly documented limit of *identical* repeated clock content: these
multisets differ. The diagnostic for disagreeing whole views may count the case,
but §8.4 still stores the overcount and labels whole-second counts exact. A
pre-apply measurement cannot decide what to do when this first occurs later.

Define the treatment of partially matching snapshots and persist/report their
uncertainty where the source cannot establish which interpretation is true.
Do not infer that all shared identities are new occurrences merely because one
other identity differs. Add the copied-window-plus-delayed-row case alongside
the genuine clock-step case.

Also account for correction: after this group has inserted occurrence 2 for X,
a later clean export with one X cannot remove it under the across-group `max`
and `DO NOTHING` rules. Daily re-reading does not repair an earlier false
non-copy decision. Either the counting decisions must be proven permanent or
the design must support revising them and updating affected facts. §8.9's
sub-multiset wording and §8.4's equality wording need one authoritative rule;
an incoming superset fails either one-sided copy test in this example.

### P2-3 — The no-shared-whole fallback loses a real repeat while reporting its second as exact

**Plan:** §8.2 `philips_cv_export_spans`, §8.4 stretches/views and Q32 accuracy,
§8.5 counterexample and accuracy tests. **Disposition: must change the design
before the build.**

The following is one group's row order; the two X rows represent two real
same-content events. Other symbols are distinct events.

| Row order | Device second | Event |
|---|---:|---|
| 1 | 4 | A |
| 2 | 2 | X |
| 3 | 1 | B |
| 4 | 2 | X |
| 5 | 0 | C |

The rise from 1 to 2 splits the group into spans `[1,4]` and `[0,2]`.
They have **no second whole in both**. The explicit fallback therefore keeps
them as separate views and takes `max`: X counts **once instead of twice**.

Second 2 lies strictly inside `[1,4]`. Consequently the proposed span-based
accuracy calculation does **not** flag it as edge-only, even though its second
real occurrence is at the other stretch's edge. There are also no disagreeing
whole views at that second: there is only one whole view. The count is wrong
with neither of the stated accuracy diagnostics identifying that second.

This is not the accepted A+B / B+C edge-only lower bound, nor a copy inferred
from equal shared whole seconds: no such comparison was possible. The revised
edge-only rule has not answered the round-1 counting problem for out-of-order
rows that split a wall-clock second across stretches. Being interior to one
monotone stretch does not prove that stretch holds every event at that second.

Choose an explicit policy for views with insufficient common evidence and
make the accuracy state include this ambiguity, even when another span contains
the second strictly inside its endpoints. Add this five-row input to acceptance:
either retain its two genuine occurrences or identify the count as ambiguous
under the agreed policy. The current design promises one exact occurrence.

### P2-4 — Across-group max still discards real clock repeats that the new copy test could distinguish

**Plan:** §8.4 “within a group … Across groups”, Q32 accuracy, §8.5 clock-step
tests, §8.9 Q32–Q33. **Disposition: must change the design before the build.**

Suppose a clock correction revisits a wall-clock second. An export from the
first visit contains `{X,Y}` at that second; an export from the second visit
contains `{X,Z}`. Each export has earlier and later seconds, so both hold this
second whole. The two X events are real separate occurrences with the same
revised identity. The differing Y/Z content supplies precisely the distinction
that the new within-group rule uses to add non-copy stretches.

If those views share a capture group, their differing whole-second content
causes X to count twice. If they arrive in **different capture groups**, §8.4
unconditionally takes the maximum per identity: `max(1,1) = 1`. **One of the
two real X events is lost.** Counting therefore changes with how the exports
are packaged into captures, despite identical event evidence. Both views are
whole, so the edge-only count is zero.

This raises round-1 P2-3 again only for the part the revision does not answer:
Q33 distinguishes non-copies inside a group but leaves unconditional deduplication
between groups. The documented limit for identical repeated clock content does
not cover `{X,Y}` versus `{X,Z}`. Measuring whole-view disagreement identifies
a symptom, but does not make the stored count exact or define a per-day
uncertainty state for it.

Define how views in different groups are related before reducing their counts.
If that relationship cannot be established, extend the accepted accuracy
contract and persisted ambiguity indicators to these whole views. Test the same
clock-step example both within one capture and across two captures, in both
arrival orders. A generic “occurrences across exports” test with ordinary
copies does not exercise this failure.

## P3

None.
