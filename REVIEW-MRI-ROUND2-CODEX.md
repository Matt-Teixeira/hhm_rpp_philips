# Philips MRI round 2 review

**Request changes before deployment.** The new STT reader can acknowledge bytes it never parsed. RMMU can advance past valid files on a configuration error. The backfill can certify a gap in history, and several logging paths still expose arbitrary text.

Reviewed Philips `a45a025..118f8f5` on `DEV` and GE `67b2986..ddf4360` on `dev`. The required subjects for `fecee48` and `ddf4360` matched. Examples use synthetic data. Extract paths below are relative to `insight/philips_mri/`.

## P1

### 1. STT acknowledges an unfinished record when the entire delta is partial

`data_acquisition/Philips_MRI_Logcurrent.js:174–185,309–337`, `jobs/Philips/MRI/stt.js:49–55,173–188`, `redis/redisHelpers.js:38–49`

I ran the STT job with the real range reader and stubbed persistence. Start at byte 100 with three new bytes and no newline. The generator yields nothing and leaves `read_upto = null`. The job skips both inserts but still calls the size updater. I observed **zero transactions and one fresh size lookup**. Redis can advance to 103, or even farther if the writer appends meanwhile. The next capture starts inside the record. A short read after truncation with no complete line takes the same path.

For range reads, make a null completed offset an explicit no-op. Keep the prior pointer until a complete record boundary is consumed. Exercise two successive captures through the job and Redis stub, with the first one ending before the first newline. The current test stops after checking the generator.

### 2. RMMU treats an invalid time zone as confirmed bad data

`jobs/Philips/MRI/rmmu_files.js:93–122`, `processing/date_processing/generateDateTimes.js:44–70`, `processing/date_processing/dateTimeTemplate.js:16–29`

I ran two valid magnet files with the real date helper. UTC produced two inserts. With an unsupported zone in the system configuration, Luxon returned null for each valid record. The job wrote zero rows, rejected both files as undated and advanced the cache twice. A single configuration mistake can drain the backlog 50 files at a time. The tests make the date helper throw on operational failure, which misses this return path.

Validate the configured zone before processing files and distinguish invalid configuration from invalid record fields. A thrown read error now stops correctly. A successful read of an empty or partially published file is still acknowledged immediately. For example, B is visible at zero bytes, the job passes it, then the writer completes B under the same name. Require a publication guarantee or defer rejection until a subsequent stable observation. Empty files currently get only an informational event and are absent from the reject total.

### 3. Backfill progress can skip months and still authorize handover

`load.js:342–357,371–381,388–404`, `cli.js:86–95`

Complete July 1, then request only December 27 with exclusive end December 28. Both ranges are legal. The second call jumps directly to December 27 and overwrites the single `done_through` value. I confirmed that asking for July 1 through December 28 then reports **zero days left**, and handover with first subsequent id 501 accepts watermark 500. A September group at id 200 now falls behind both the live reader and ordinary reconciliation. Starting with just the December range has the same defect.

Persist a contiguous interval starting at the agreed history boundary, or track completed days and check for holes. Reject a discontinuous resume and require demonstrable coverage through the handover boundary. A failed day within a continuous run does resume correctly and skips already committed, unchanged groups.

### 4. Rejected records and multiline errors can still reach run logs

`jobs/Philips/CV/decode.js:32,72–74`, `jobs/Philips/CV/{eventlog.js:133,lod_eventlog.js:183}`, `jobs/Philips/MRI/stt.js:18–24,104–119`, `util/safe_error.js:9–20`

I recovered a synthetic marker through each of these paths.

- Give a rejected CV record an arbitrary first field, a correctly shaped date and time and a malformed remainder. `safe_head` returns the first field verbatim, bypassing the new category vocabulary.
- Put an unrecognized alphabetic marker in STT field `header_2` and use day 99. The warning keeps the field because it passes a character-class test. Use the reviewed STT keys or omit it.
- Put a newline, four spaces, `at ` and a marker in an error message. The stack filter copies the message continuation as a frame. The logger serializes that stack. Keep only a fixed operation and validated code, or generate fresh frames at the catch site.

The original malformed MRI subsystem and ordinary single-line error probes now pass. The monitor also still logs complete cached and tail lines at `data_acquisition/Philips_MRI_Monitor.js:82,105,134–136,164–168`. A marker after a valid timestamp survives NUL stripping. Keep the pointer private and log only status and counts.

## P2

### 1. The first reconciliation and a narrow manual repair can leave permanent holes

`load.js:307–328,356–372,388–405`, `cli.js:100,236–244`

Suppose the December 20 backfill query misses uncommitted id 100. It commits after that day's scan, and the first id on or after December 28 is 501. Handover sets 500. The first reconciliation on December 28 starts December 25 and never sees 100. This can also happen with a short commit delay followed by a delayed handover. A pre-boundary group above 500 is safe because the regular listing reaches it.

There is a second way to lose coverage. After a successful December 10 reconciliation, run `reconcile --from 2026-12-28 --apply` on December 28. It replaces the global success marker even if it scans nothing. The next default scan can skip a late December 15 group. Seed the first repair from verified backfill coverage, retain a checkpoint for continuous scans only, and require an overlap that covers outstanding transactions. Keep manual repair progress independent.

### 2. Magnet replay misses older commits and can retain the wrong first source

`magnet.js:79–89,96–110,118–155`

I made id 101 visible on December 28 and then exposed id 100 with a December 26 capture time. The two successive passes selected **101, 101**. The second replay starts December 27 and the forward scan starts above 101. The late content never enters facts or pending days. No source-side bound on visibility delay is enforced.

Even inside the replay window, if 100 is another copy of 101, the conflict handler keeps 101 as `first_source_id`. A full build chooses 100. Add periodic complete content reconciliation or a provable source boundary, and update both provenance fields together when a smaller id arrives if lowest id is the contract. A provenance-only correction need not enqueue a daily rebuild.

### 3. Rolling back 013 leaves new job checkpoints valid against empty tables

`load.js:214–219,350–353,388–404`, `magnet.js:125–136`, GE `migrations/013_philips_mri_schema.down.sql:8–15`

Finish a backfill and a magnet pass before setting the regular watermark. Roll down to 012 and reapply 013. The regular watermark is still zero, so preflight passes. The old backfill checkpoint skips all completed days, and an old magnet watermark skips historical events outside replay. With a previously positive regular watermark the original guard fires, but resetting only the job it names leaves the other checkpoints stale.

Provide a coordinated reset or rebuild procedure covering backfill, both magnet sources, reconciliation, extract and derive. Refuse inconsistent checkpoints before any writer resumes. Include a populated rollback test.

### 4. Bare CR records stall, and empty logcurrent deltas attempt an empty insert

`data_acquisition/Philips_MRI_Logcurrent.js:309–337`, `jobs/Philips/MRI/logcurrent.js:149–169`

Two one-byte records each terminated by CR produced zero rows and a null offset. The reader searches only for LF and splits bare CR inside an already LF-terminated buffer. A CR-only file can grow in memory and be recopied on each chunk. A partial-only logcurrent delta also reaches `pgp.helpers.insert([])`, which throws on a normal incomplete write.

Handle CR independently, preserving a possible cross-chunk CRLF and byte offsets. Return cleanly on zero complete lines. A split CRLF followed by LF yielded both records and the correct offset in my probe. A trailing unterminated line after a complete line stayed pending. A short stream ending at a complete LF acknowledged only bytes actually consumed.

### 5. Monitor recaching can jump over an append

`jobs/Philips/MRI/insert_jsonb_data.js:75–88,129–130`, `jobs/Philips/MRI/monitoring/type_1.js:45–51`

Let the cached anchor A be at EOF. The delta reader returns empty. Append B before the separate tail lookup. That lookup now caches B with no insert. The same race occurs after a successful aggregation if C appears between the read and cache update. This requires no repeated timestamp. Leave the cache unchanged on an empty delta and return the last consumed complete anchor from the same read that produced the stored records.

### 6. Severity verification can certify a missing error

`verify.js:92–95,115–123,137–159`, `cli.js:136–144`

Use one ordinary E row that should produce an error and no named metric. Remove its severity fact and increment the capture's own E skip count for the same subsystem. I obtained zero differences. Replacing the fact's source id with an unrelated id also passed. The source SQL counts E/W/F inputs and trusts the extractor to explain every missing fact. `unverified` reports only family counts and can even be zero for this case.

The new SQL is separately implemented and checks named dimensions, ordering, severity totals and duplicates. It follows the same first-match design and approximates the mask, so a shared rule error or balanced substitution can survive. Independently derive expected severity membership by source key and type, or disclose the unchecked skip decisions, source identity and day assignment. Keep the family limitation explicit.

### 7. The leak check prints the values it rejects

`derive.js:40–42,110–118`, `verify_derive.js:28–35,119–133`, `cli.js:187–204`

I supplied a stored severity dimension consisting of an allowed subsystem and an unreviewed marker. The verifier correctly returned `clean = false`, but the JSON report contained the marker in its samples. The family fallback also copied the suffix as a label. A malformed stored label is similarly exposed by the row comparison. Standard extraction closes these dimensions correctly. A check intended to catch a broken writer must remain safe when that writer fails.

Validate dimensions before building families and redact untrusted keys, labels and values before constructing diagnostic samples. Apply the same rule to stored differences in `verify.js` and `verify_magnet.js`. Test the serialized CLI output with an unexpected marker.

### 8. Coverage can report a logged day with no records

`derived_sql.js:6–27`, plan §10.3

One group containing dated rows on December 1 and December 3 yields a full December 2 span marked logged, even with zero rows that day. Conversely, a 100-byte file replaced by a 150-byte file can lose its first 100 bytes and produce an apparent silence between spans. Contiguous byte offsets alone cannot establish device inactivity. Use observed device days for logged status, distinguish inferred spans and unknown gaps, and defer any claim of device shutdown until collection continuity is independently established.

## P3

### 1. Magnet verification cannot detect a fact on the wrong day

`magnet.js:174–178`, `verify_magnet.js:17–42`

Moving an otherwise identical event from December 1 to December 2 yielded zero differences. SQL independently selects distinct content and validates calendar dates, but groups only by system, dimension and value. Derive then verifies against the misplaced fact. Include device day in both comparisons and test timestamp and provenance changes separately.

### 2. Zero is both an accepted starting watermark and a refusal condition

`load.js:265–267,392–405`

With completed empty days before the boundary and first subsequent id 1, the preview returns watermark 0 with no refusal. The regular reader rejects that same value. An empty source also produces zero. Distinguish an initialized zero from an uninitialized job, or refuse this handover with an actionable reason.

### 3. CLI date parsing silently shifts impossible dates

`cli.js:43–49,86–95`

An input start day of 2026-02-30 became 2026-03-02 in my backfill argument probe. Validate calendar components before converting to UTC. The zone-free timestamp problem from round 1 is fixed.

### 4. Derive verification shares the gauge list with the implementation

`derive.js:34,54–58`, `verify_derive.js:19,83–101`

Remove the load metric from the shared gauge list and feed it two values, 0 and 100. Both SQL paths then accept a null p95 instead of 95. The window-function last-value check and separate percentile subquery are useful independent checks. Sharing PostgreSQL's percentile function is reasonable. Pin the two required gauges independently and add a known numeric example with tied timestamps.

## Round 1 disposition

| Finding | Status and evidence |
|---|---|
| P1-1 RMMU retry | **Still open.** Thrown read, map, date, insert and cache errors stop the loop. Invalid configuration and unfinished files can still advance it. See P1-2. |
| P1-2 Run-log text | **Still open.** The original subsystem, raw STT line and single-line error cases pass. Rejected fields and multiline stacks still disclose markers. See P1-4. |
| P2-1 Prefilter | **Closed.** The split-needle and tab-padded type cases pass. SQL and JS remove the same five quote characters and trim the same type whitespace. |
| P2-2 Suspension | **Closed.** I preserves the spectrometer fact without a fatal, and W yields a warning. Mapping and evidence agree. |
| P2-3 Gradients | **Closed.** Extra 999, partial channels and incorrect units fail the anchored payload check. |
| P2-4 Verification | **Still open.** The prior connectivity deletion and severity swap now fail verification. Source membership and self-reported skips remain unchecked. See P2-6. |
| P2-5 Exit status | **Closed.** Stubbed dry run and verify both exit 2 for either comparison failure and 0 when clean. |
| P2-6 STT CHECK | **Closed.** Explicit non-null guard is present. Saved PG14 checks reject NULL and 2 and accept 0 and 1. |
| P2-7 Batch snapshots | **Closed.** The batch passes REPEATABLE READ to the transaction containing both group queries and writes. |
| P2-8 Late commits | **Still open.** A four-day outage after established coverage is handled. Initial, partial and older replay cases remain. See P2-1 and P2-2. |
| P2-9 Planning | **Closed.** The 150,000-group test passes with one batch and all batches. A missing watermark blocks full-history discovery. |
| P2-10 Monitor NUL | **Closed.** The embedded-NUL case finds its anchor and returns the next row. The recache race is separate. |
| P2-11 Integrity method | **Closed.** Complete-hour substitutions, missing monitor tails and per-key RMMU copy mismatches are now checked within stated boundaries. |
| P2-12 Per-file notes | **Closed.** Reference-retaining logger tests preserve distinct notes. Capture work is capped at 50 files. |
| P2-13 Catalog drift | **Closed.** Changed visibility and schema 13 without the facts relation both fail preflight. |
| P3-1 File offsets and transactions | **Still open.** Both insert pairs are transactional and STT permits empty optional data. Partial-only STT, bare CR and deferred generation detection remain. |
| P3-2 Missing RMMU anchor | **Closed.** With B missing from A,C only C is selected and a warning is recorded. Cache-write replay remains accepted. |
| P3-3 Rollback state | **Still open.** The positive regular watermark guard works, but the new checkpoints also survive rollback. See P2-3. |
| P3-4 Zoned CLI | **Closed.** Zone-free times are rejected and explicit offsets normalize to UTC. |
| P3-5 Public plans | **Closed by owner decision.** Internal system and model identifiers are retained. No new real site, endpoint or serial was identified in my added-line scan. |

## Checks and limits

- **123 tests passed in 16 targeted files**, with no skips. Both revision ranges passed whitespace checks. I used offline tests, synthetic job and connection stubs, and the saved evidence. I did not connect to a database or Redis, rerun the local migration rehearsal or access collector files.
- The saved logcurrent run reports 781 cell and 1,454 severity comparisons with zero differences and 24,471 severity facts outside family verification. The corrected magnet run reports 3,146 RMMU events and 247,183 STT results with zero count differences. I excluded the superseded ordering run.
- The integrity outputs confirm 127 equal complete hours, 95 equal configured monitor files, 538 long and 671 magnet keys with missing copies, and 45,518 equal in-scope STT keys. Partial hours test missing rows only. RMMU boundary copies are intervals. STT expected copies depend on inferred whole-file reads, with boundary dates excluded. These limits prevent a conclusion about continuous collection across all days.
- RMMU uses validated integer time fields, fixed codes 01–11, matching names and exact event, data and description strings. Padding in a description produces two keys despite the same trimmed name, consistent with exact content identity. STT numeric scale and message-only truncation fold correctly. Keep the exact-text convention explicit if upstream formatting changes.
- I found no missing pending-day write in the reviewed paths. Old and replacement tally days and newly inserted fact days are recorded in the writer transaction. Conflicting unchanged facts add no work. System rebuilds clear pending and mark families owed atomically. The three daily metric sets are disjoint, tie-breaks match the plan and self-test sums count errors. Both saved derive verifications and the full-rebuild fingerprint agree.
