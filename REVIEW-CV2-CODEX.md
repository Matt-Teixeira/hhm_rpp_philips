# Philips CV-2 code review

Reviewed `DEV` at **`b840920c5823d5a73bff92f8828ad595b0a6f7c6`**
(“CV-2: Philips CV insight extract”), following `REVIEW-CV2-HANDOFF.md`.
This is one review round against §8.4–§8.11 and A1–A8. The classifier block
copied from CV-2a was not reopened.

**Result: three P2 findings; no P1 or P3. Resolve these before the CV-2 production
apply/accuracy acceptance. They do not change the closed migration-010 review.**

## P1

None.

## P2

### P2-1 — A detach between batches can delete history instead of freezing the day

**Locations:** [load.js:422](/home/matt-teixeira/hep3/hhm_rpp_philips/insight/philips_cv/load.js:422),
[load.js:282](/home/matt-teixeira/hep3/hhm_rpp_philips/insight/philips_cv/load.js:282),
[load.js:295](/home/matt-teixeira/hep3/hhm_rpp_philips/insight/philips_cv/load.js:295).
**Blocks CV-2 apply: yes — Q37's preservation guarantee.**

`run_apply()` reads attached partition bounds once, outside the batch
transactions, and reuses them for the entire run. Neither advisory lock is
shared with the inspected archive SQL
(`/home/matt-teixeira/hep3/fse_dispatch/utils/db/sql/odd-jobs/archive-partitions.sql`).
A detach can finish between batches, after the
initial bounds read but before the next transaction accesses the source parent.

Concrete sequence:

1. A previously extracted capture month M has a span covering device day D.
   Its facts include synthetic events A, X and B.
2. The extract reads bounds that include M. M is then detached before a later
   batch starts.
3. That batch processes a newer export covering D, containing C, X and E.
   Its stored spans still include the old view, but `is_attached(ranges, g)`
   uses the stale bounds and calls D live.
4. `DAY_ROWS_SQL` reads the source parent, which no longer exposes M's rows.
   The rebuild diffs against that incomplete input and deletes A and B.

Using the real `process_batch()` with the supplied synthetic source/store
helpers reproduced **A: 1 → 0, B: 1 → 0, two facts deleted, zero frozen touches**.
The day remained unfrozen. This requires no reattachment or source-row mutation.
Refreshing attachment information only at the next run cannot recover the
deleted facts from the detached source.

There is also a permanent-state gap in the same guard: `store.existing()` returns
the stored `frozen` flag, but the rebuild never consults it. In a second synthetic
sequence, extract a day, detach its old month and touch it to mark it frozen,
then reattach and touch again with a fuller view. X changed **1 → 2**, with one
day rebuilt and zero frozen touches. The real `write_day()` update even leaves
the existing `frozen=true` flag in place while changing its facts and counters.
That violates “a frozen day is never rebuilt.”

**Proposed fix:** make the freeze decision inside each batch against attachment
state protected from a concurrent detach through the source read and commit
(for example, acquire the appropriate source-parent read lock before reading
its bounds). Honor an existing `philips_cv_days.frozen` flag before rebuilding,
regardless of current attachment state. Keep the existing touch accounting.
Add both sequences to the batch tests; the recorded rehearsal detaches before
starting the next run and therefore does not exercise the stale-bounds case.

### P2-2 — Mixed whole/edge views can persist a summed count labelled `split` / lower bound

**Locations:** [count.js:52](/home/matt-teixeira/hep3/hhm_rpp_philips/insight/philips_cv/count.js:52),
[count.js:61](/home/matt-teixeira/hep3/hhm_rpp_philips/insight/philips_cv/count.js:61),
[verify.js:164](/home/matt-teixeira/hep3/hhm_rpp_philips/insight/philips_cv/verify.js:164).
**Blocks CV-2 apply: yes — the persisted accuracy contract.**

At one second, supply three views from distinct groups:

| View | Content |
|---|---|
| whole | `{X,Y}` |
| whole | `{X,Z}` |
| edge | `{X,W}` |

Each symbol is an ordinary synthetic event identity, with multiplicity one.
The edge contains W, which no whole view contains, so the implementation
correctly gives `split` precedence over `added`. However, it still unconditionally
sums the two maximal whole contents: the reproduced result is
**`split`, X=2, Y=1, Z=1, W=1**. Q36's agreed “edge-only or split ⇒ the max,
as a lower bound” gives X=1.

The distinction matters under the already documented rewritten-copy limit:
Y may have been rewritten to Z in a copied snapshot, with X representing just
one real event. The stored X=2 can then overcount while its status says lower
bound. The extra edge view must not hide the possible-overcount condition.

This is the specific mixed case where §8.4's unconditional sum formula and
Q36's split-max/lower-bound statement cannot both describe the build. It is
not a request to revisit the agreed nested-view or memo-report policies.

**Proposed fix:** make this mixed case authoritative once, using the agreed
max behavior when `split` takes precedence, and add an explicit mixed-view
fixture, including repackaging. If the unconditional sum is retained instead,
the status must preserve its possible-overcount meaning; it cannot be reported
as a lower bound. Update the independent SQL accordingly. Its `sm`/`c2` CTEs
also sum maximal whole contents before `st` independently labels the second
`split`, so SQL = JS currently cannot detect this contract failure.

### P2-3 — Dry-run accuracy counts intermediate rebuilds rather than final seconds

**Locations:** [load.js:307](/home/matt-teixeira/hep3/hhm_rpp_philips/insight/philips_cv/load.js:307),
[cli.js:81](/home/matt-teixeira/hep3/hhm_rpp_philips/insight/philips_cv/cli.js:81).
**Blocks the CV-2 accuracy acceptance: yes — the reported percentage is wrong.**

`process_batch()` adds each rebuilt day's status counts to `stats.seconds`.
The memory store correctly replaces that day's result, but the CLI calculates
`accuracy.seconds` and `not_exact_share` from the accumulated rebuild totals,
not from the final `day_rows` used by the SQL comparison.

Concrete same-day input, in two successive capture groups:

- G1 contains X at second 3, plus 50,000 LOD rows. Those rows are skipped by
  counting but make G1 exceed the batch target, forcing a separate batch.
- G2 contains A at second 5, X at second 3, and B at second 1.

The first rebuild has one edge second. The final result has **one exact second
and two edge seconds**, hence **66.67% not exact**. Calling the real `run_dry()`
against an in-memory source with those 50,004 rows produced two batches and
reported **one exact plus three edge seconds: 75% not exact**. Final fact count
was correctly three. Reversing the corresponding two rebuilds also changed the
accumulated totals despite identical final day results.

The independent status comparison does not catch this: it uses final
`day_rows`, which are correct, so the CLI can print PASS alongside the incorrect
accuracy percentage. `worst_day` also uses final day results, making the two
accuracy summaries inconsistent.

**Proposed fix:** aggregate accuracy seconds from the final per-system-day
results after all dry-run batches. Keep cumulative rebuild counts only as work
statistics. Test that changing batch boundaries or processing order leaves
accuracy totals equal to the sum of final day rows.

## P3

None.

## Remaining checks and validation

- **51/51 existing unit tests passed, none skipped**, including the available
  full CV-2a comparison, report grouping, dimensions, labels and vendored DB
  checksum. To obey the no-`.env` rule, the suites were loaded from stdin with
  dotenv configuration replaced by a no-op, environment-file reads refused,
  and socket connections blocked. No CLI module was executed.
- The additional synthetic probes exercised real counting, batch and dry-run
  functions in memory. They establish the failures above, not their production
  frequency. SQL behavior cited in P2-2 was traced from its CTEs; no SQL was run.
- `verify.js` recomputes identities, stretches, reports and classification in
  SQL, and the generated lists come from the reviewed codes document rather
  than the JS registry. Both generated artifacts exactly match an in-memory
  regeneration from that document. It can detect implementation differences,
  but P2-2 demonstrates a shared interpretation error, and P2-3 lies outside
  its compared outputs. The declared equal-size report-order difference was
  not treated as a new finding.
- A2's shared-slot requirement is implemented, including inventory field slots
  and the empty-output exception. A4 normalizes classification text before the
  copied classifier runs. A6 re-reads software metadata for joined systems,
  deduplicates observations, validates version dimensions and keeps those facts
  outside event-day rebuilds. No separate defect was established in those three
  agreed choices.
- No additional finding in the watermark frontier, old-span touched-day union,
  per-batch transaction boundaries, equal-fact preservation, advisory-lock order
  or apply preflight. The copied classifier itself remained outside scope.
- No demonstrated route from source descriptions/messages or disallowed memos
  to stored/output text: the memo SELECT is restricted to the three codes on
  the Information path; fact dimensions are checked; labels are reviewed or
  generic; skip reports contain closed reason keys and counts. A3's agreed
  tube-type format policy was not reopened.
- Read the requested design/reviews, implementation and supporting artifacts,
  schema and relevant GE precedents. Inspected the CV-2 rehearsal README,
  scripts, local environment definition, stubs, log and dry-run report without
  running them. Their successful recorded sample does not cover the failures
  above. No sample rows were printed.

No database, Redis or device connection; no `.env`, evidence `src/`, or
`out/db_*.json` read. No production count is needed to establish these findings,
so no production query is requested. Only `REVIEW-CV2-CODEX.md` was written;
no implementation edit or commit.
