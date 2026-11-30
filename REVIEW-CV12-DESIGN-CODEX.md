# Philips CV-1 / CV-2 design review

Reviewed `PLAN-PHILIPS-CV-INSIGHTS.md` §8 **at e021b72**, following
`REVIEW-CV12-DESIGN-HANDOFF.md`. This reviews the proposed design, not an implementation.

**Result: one P1 and seven P2 findings. No P3 findings.** Six P2s and the P1 need
design decisions before building; P2-4 can be settled in the build.

Read the specified plan sections, codes plan, ingest files, GE migrations, loaders,
verifiers, stages and migration-runner files, evidence SQL/results 60–61, and the
CV-2a classifier, mask and README. Additional inspection covered the classifier's
procedure allow-list, metadata writer and GE findings runners. No database,
Redis or device connections; no `.env`, evidence `src/`, or `out/db_*.json` reads.
Only this review file was written. No commit. The existing plan modification and
untracked handoff file were left alone.

Failures below are constructed counterexamples unless explicitly identified as
measured evidence. Their production frequency is not established by the supplied
files. The synthetic checks used pure modules in memory and printed only counts,
field-change indicators and validation results; no source records or memo values.

## P1

### P1-1 — The facts key discards most tube counters and one inventory fact

**Concerns:** §8.2 facts unique key; §8.4 classification and conflict handling;
§8.5 rehearsal. **Disposition: must change the design before the build.**

The key ends with `metric_key`, but one occurrence can emit several facts of the
**same metric**. The agreed `cv2a/mapping.js` emits 19 `pcv.tube_counter` facts with
different dimensions from one populated 10000015 report, and two `pcv.inventory`
facts from a 10000013 report containing both serial fields. A synthetic invocation
confirmed respectively 19 dimensions / one metric and two dimensions / one metric.

All 19 counter facts have the same proposed unique key. With `ON CONFLICT DO
NOTHING`, only one survives: **18 of 19 counter facts are lost**. Similarly, only
one of the tube/generator identity facts survives. Which counter or component is
retained follows insertion order. Copying MRI's key is insufficient: MRI's
one-record-per-metric assumption does not hold here. The proposed memo-NULL
rehearsal does not exercise these emitters.

Include the emitted fact's dimension, or an equivalent stable output discriminator,
in its uniqueness contract and conflict target. Require an apply/reapply rehearsal
with synthetic, populated three-code inputs: every emitted dimension must survive,
and the second pass must insert nothing. This fix is necessary independently of
the event-identity problems below.

## P2

### P2-1 — I2 still changes hashed fields outside description and memo

**Concerns:** §8.1 day-2 compatibility; §8.4 event identity; §8.5 boundary check;
§8.8 Q30. **Disposition: must change the design before the build.**

I2 explicitly says an invalid UTF-8 byte inside the old memo loses
`subsystem_number` and `thread_name`. Both remain in the proposed hash. Consider
one fact-producing warning copied by exports on both sides of day 2: the old copy
has NULL suffix fields; the corrected copy has their actual values. All other
identity fields, including the normalized description, agree. **One real warning
gets two hashes and counts twice.** Ignoring memo does not reconcile that loss.

This is reproducible with the repo's `eventlog` regex and `decode.js`: decoding a
synthetic Latin-1 record through the old UTF-8 path versus the fixed path preserves
its description and code but changes both suffix identity fields. I1's restored
rows must separately be distinguished from copies: a previously rejected row is a
newly recovered event, not an overlap to suppress.

Define an identity/reconciliation policy for parser-dependent missing fields before
fixing the schema contract. Do not simply treat every NULL as a wildcard, which
could merge distinct events. Add the known I2 loss to the compatibility fixtures,
and test historical recoveries as well as each system's immediately adjacent
old/new exports. The adjacent-boundary check alone cannot cover an older recovered
export or a system whose overlap appears later.

### P2-2 — Maximum multiplicity is not the union of partially overlapping events

**Concerns:** §8.4 event identity, segments/occurrences and classification;
§8.5 independent SQL; §8.8 Q30. **Disposition: must change the design before the build.**

Let three real events A, B and C occur in one device second with the same proposed
hash. They can differ only in memo, an expressly supported case. One export
contains A+B, and the next contains B+C. Their true union is three events;
`max(2, 2)` stores **two occurrences**. With disjoint singleton exports, two real
events become one. The same problem applies to different short-record messages:
the parser puts their content in `message`, which the proposed tuple omits, along
with `num_1`. These are projection collisions, not SHA-256 collisions.

There is also no stable association between an occurrence number and its emitted
payload. Two same-hash 10000015 observations can carry different counter values
for the same unit and dimensions. An export containing only the later observation assigns it occurrence 1;
a fuller export must assign one of its two observations that number too. With
`DO NOTHING`, whichever payload arrived first wins that key. Even after P1-1 is
fixed, a real value observation can be lost, and processing the fuller versus
partial export first can change the stored values. The proof of order independence
in §8.4 covers a set of integers, not the dimensions and values attached to them.

Decide the accuracy contract now. Preserve stable distinctions needed by the
classifier, including safe canonical memo-derived output and uncoded event
content, and specify how overlaps are aligned. Where the source cannot distinguish
copies from separate identical events, retain/report that ambiguity instead of
claiming an exact union. Add A+B / B+C and subset/full-export tests, asserting
dimensions and values in both orders. Independently implementing the same `max`
formula in SQL will reproduce this undercount and pass; it is not evidence that
the formula represents real events correctly.

### P2-3 — A time rise does not establish a replay boundary

**Concerns:** §8.1 segment measurements; §8.4 segment rule; §8.5 tests;
§8.8 Q27. **Disposition: must change the design before the build.**

Two counterexamples give opposite count errors:

- A device duplicates a 30-minute export window inside one file. The join rises
  by 30 minutes, so the rule does not split it. An event present once in the real
  window has `c_s = 2`: **one event counts twice**.
- A device clock steps backward by two hours during real operation. In reversed
  file order, the step appears as a two-hour rise. Real same-content events at a
  wall-clock second visited on both sides of the correction fall into different
  segments. Each contributes one; their maximum is one: **two events count once**.

The November evidence establishes the sizes of rises, not their causes or that
the stretches on either side are copies. Re-measuring all months is useful but
does not validate this inference. Reporting only rises between one hour and one
day misses both a short duplicated window and a larger clock correction.

Require evidence of repeated sequence/content before suppressing a segment as a
copy, or explicitly preserve uncertainty and choose a reviewed counting policy.
Add both counterexamples to acceptance. A normal one-hour DST reversal is not
split by the strict `> 1 h` rule, so a complete export can retain its two real
occurrences; that does not resolve partial-export identity collisions in P2-2.

### P2-4 — Whole groups alone do not make a safe ID watermark

**Concerns:** §8.4 batches/watermark; §8.5 whole-group tests.
**Disposition: can be settled in the build, within the whole-group design.**

An atomic multi-row INSERT does not reserve a contiguous interval of sequence IDs.
Two concurrent inserts can interleave. In a minimal example, group A has IDs
101 and 104, and B has 102 and 103. If a batch expands A to its whole group and
advances to 104 without including B, B has no row above the watermark. Scale A
above the batch target so it goes alone. During an initial historical run, later
batches can advance to November before the next run's late re-read; a skipped
May group is then outside its two-hour window. **All of B's facts are lost.**

Specify and test a completed-ID-prefix invariant: advancing to W must account for
every visible eligible group intersecting that prefix, including groups encountered
while expanding another group. An implementation may close over overlapping ID
intervals, retain a pending-group ledger, or use another safe frontier. Merely
sorting groups and advancing to the largest ID read is insufficient. Include a
batch-limit/restart test with interleaved groups and assert B is eventually read
without depending on the late window. Query A below can size existing interval
overlap; no frequency is assumed here.

### P2-5 — Capture age cannot bound how late a transaction commits

**Concerns:** §8.4 late-commit re-read; §8.5 recovery checks.
**Disposition: must change the design before the build.**

A recovery INSERT uses an old capture time, obtains IDs below those of a live
INSERT, and remains uncommitted. The live INSERT commits; CV-2 advances beyond
both ID ranges with a current capture watermark. The recovery then commits. Its
IDs are below the watermark and its capture is months outside the two-hour
re-read window. **That group's facts and export window are never extracted.**
The same failure needs no recovery if an ordinary transaction outlives the window;
no such commit-duration bound is supplied.

The gate requiring the planned 45-zip backfill to finish before CV-2 protects that
initial backfill if every INSERT has committed before extraction starts. New IDs
with old captures are otherwise handled by the forward path. Neither observation
makes capture time a safe late-commit fence for subsequent ingestion/recovery.

Define the supported concurrency/recovery contract and an eventual reconciliation
path independent of capture age, or a detectable, enforced condition that stops
watermark advancement while older inserts may still become visible. A larger
capture-time window is not a correctness proof. Test the stated commit sequence;
`rows_read` / `max_id` comparisons help only after the group is selected.

### P2-6 — One window per group invents coverage between separate files

**Concerns:** §8.2 `philips_cv_exports` as the coverage source; §8.4 group
definition and skips; §8.8 Q28. **Disposition: must change the design before the build.**

`eventlog.js` takes `capture_datetime` once before its folder loop and inserts
each folder separately. Thus one `(system_id, capture_datetime)` group can contain
several files. For example, the first covers device days D1–D2 and another covers
D8–D9; intervening exports never arrived. A single enclosing window reports
**D3–D7 as covered with zero events**, although they have no evidence. Literal
first/last file-order endpoints can also omit the outer ends; using min/max fixes
that endpoint problem but still fills the gap. A `segments` count cannot recover
the missing interval endpoints later.

Store the union of supported coverage intervals, with their bounds and any
ambiguity, rather than only one enclosing pair. CV-3 cannot reconstruct those
intervals from the proposed export row, especially after the source is detached.
Clip coverage consistently with the accepted history and skipped device-time
ranges; a window must not make intentionally excluded history appear measured.
The effect of a source detach is loss of access to those source rows; existing
insight facts survive it. This finding requires no change to `log.*` partitions.

### P2-7 — The template mask can admit a patient name with zero residual hits

**Concerns:** §8.2 code labels; §8.4 labels/dimensions; §8.5 PHI gate;
§8.6 PHI policy. **Disposition: must change the design before the build.**

For a new description shaped as `PatientName = [alphabetic value]`, `mask.js`
neither recognizes that field nor removes an ordinary alphabetic name. Its
`residual()` also lacks that field/name check. A synthetic alphabetic placeholder
survived `mask()` unchanged and returned zero residual hits. If that description
is the code's most common template, **the name is stored in the code label in
`insight.*` and passes the stated PHI gate**. No actual patient value was used.
Likewise, ordinary untagged names cannot be recognized reliably by these patterns.

The 261,857 historical template rows with zero residual hits support the measured
corpus, not arbitrary future descriptions. Internal tables and deferred API views
do not satisfy the separate promise that `insight.*` contains no patient names.

Choose a fail-closed label policy before the build: reviewed safe labels/templates
with generic code-only labels for unfamiliar wording, or an equivalent restriction
that prevents unknown free text being persisted automatically. Keep memo access
limited to the three agreed codes and emit only their named typed fields; there is
no need to read other memos for v1.

Also separate validators by output type during the build. The existing template
`residual()` flags every digit, so applying it unchanged to a legitimate numeric
code dimension fails §8.5's zero-hit gate; serial hashes and software versions can
fail too. Validate dimensions against their specific closed vocabularies/formats,
not a general exemption from PHI checks. The reviewed procedure allow-list is a
useful closed vocabulary; multi-system occurrence alone would not be a safe rule
for automatically approving future strings.

## P3

None.

## Disposition of the other handoff questions

| Question | Assessment |
|---|---|
| 1. Identity / day-2 compatibility | Must change: P2-1 and P2-2. Normalizing description and ignoring memo is insufficient. |
| 2. Segment threshold | Must change: P2-3. Measured rise sizes do not classify replay versus real clock behavior. |
| 3. Maximum occurrences / order independence | Must change: P2-2. Integer-set idempotence holds for a fixed identity, but exact event union and payload independence do not follow. |
| 4. Whole groups / late commits | P2-4 is a build safeguard; P2-5 needs an explicit recovery contract. |
| 5. GE catalog isolation / C1 ordering | Keep C1 first. The three specified CT verifier queries need the change. Other inspected shared-table counts in CT loaders/CLI/findings runner are summaries or diagnostics, not additional failing equality gates. The cited CV/MRI **stage** fingerprints are used only by `rehearse_stage`, inside `REPEATABLE READ`; concurrent foreign commits do not become visible between those stage checks. Normal `run_stage` does not run those fingerprints. Thus §8.1/Q26's claim that a concurrent catalog write aborts a live CV/MRI stage is unsupported. CV's standalone findings rehearsal has its own foreign-row check, but it is not a live stage gate either. Migration-only catalog writes remain a permissible ownership decision. No additional concrete GE failure found for CV-1/2 after C1. C1 ordering currently rests on the runbook: `PHILIPS_AWARE` exports are not inspected by the existing migration runner. A build-time deployment check can enforce that order; an extract-only check would occur after 010 has already inserted the rows. |
| 6. PHI routes | P2-7. The procedure allow-list bounds procedure output. An internal content hash/source pointer is not itself a quoted patient value; keep both out of APIs/reports and retain source access restrictions. No separate demonstrated disclosure through those columns. |
| 7. Three memo codes | Sufficient for the agreed v1 emitters. The evidence does not establish absence of patient text on every future software version; field selection and output validation must provide the boundary. P1-1 and P2-2 address losses in their actual fact outputs. |
| 8. Wall-clock key / DST / NULL zones | No separate finding requiring a timezone-based key. A complete export retains two identical occurrences when no segment split occurs. Across partial exports or clock-reset segments, P2-2/P2-3 apply. Converting through the parser's guessed zone would not supply a missing occurrence identity. |
| 9. History start / detach | Q28 is acceptable as a source-availability policy, subject to P2-6. Define separately the earliest attached **capture** month and the permitted **device** dates: a later capture can contain older device days. Losing a source partition is not evidence of quiet device days. No partition work proposed. |
| 10. Metadata software version | Exact column/key selection can be settled in the build. It needs its own cursor/late-row treatment, system/name filter, duplicate-observation policy and explicit conversion to device wall time. The metadata writer uses a separate INSERT after the event INSERT and stores `host_datetime`; the event watermark is not proof that metadata is complete. Confirm schema and duplicate shape with Query B before choosing the key. Do not claim its row-key hash deduplicates repeated event observations without checking. |

Q25's tables-only migration is within both runner scope checks; no API allow-list
change is required now. Nothing found here requires changing Q29's credential
timing or reading a credential file during this review.

## SQL for the owner's session — written only, not run

No new production counts are asserted above. These queries obtain missing sizing
and schema evidence without returning descriptions, memo values, identifiers from
patient/exam/series fields, names, network addresses or serials.

**Query A: size overlapping group ID intervals for P2-4.** This measures how often
whole-group expansion can cross another visible group's IDs. A zero result would
not prove concurrency can never produce the counterexample.

```sql
WITH g AS (
  SELECT system_id, capture_datetime, min(id) lo, max(id) hi
  FROM log.philips_cv_eventlog
  WHERE lod IS NOT TRUE
  GROUP BY system_id, capture_datetime
), ordered AS (
  SELECT lo, hi,
         max(hi) OVER (
           ORDER BY lo, hi
           ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
         ) prior_hi
  FROM g
)
SELECT count(*) AS groups,
       count(*) FILTER (WHERE lo < prior_hi) AS overlapping_id_intervals
FROM ordered;
```

**Query B: establish the metadata key/cursor options, then size repeated software
observations.** The supplied source-schema evidence describes the event table,
not this table. The first queries return schema only. The final query uses the
columns named by the inspected writer and returns aggregate counts only; confirm
their types before running it. Repeated observations may be export copies or
separate samples; this query does not decide that policy.

```sql
SELECT column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'logfile_event_history_metadata'
ORDER BY ordinal_position;

SELECT c.contype, pg_get_constraintdef(c.oid) AS definition
FROM pg_constraint c
WHERE c.conrelid = 'public.logfile_event_history_metadata'::regclass
  AND c.contype IN ('p', 'u');

SELECT indexdef
FROM pg_indexes
WHERE schemaname = 'public'
  AND tablename = 'logfile_event_history_metadata';

WITH observations AS (
  SELECT system_id, host_datetime, value, count(*) n
  FROM public.logfile_event_history_metadata
  WHERE name = 'software_version'
  GROUP BY system_id, host_datetime, value
)
SELECT coalesce(sum(n), 0) AS source_rows,
       count(*) AS distinct_observations,
       count(*) FILTER (WHERE n > 1) AS repeated_observations,
       coalesce(sum(n - 1), 0) AS excess_rows
FROM observations;
```
