# Philips MRI round 3 review

**Request changes before deployment.** Monitor cache failures still disclose entire records. Error frames and verification reports admit unreviewed text. A late group can still escape reconciliation, and valid empty results can block all writers.

Reviewed Philips `118f8f5..DEV` through `44b7bb1` and GE `ddf4360..dev` through `ccc2a31`. Both required subjects matched. Extract file references are relative to `insight/philips_mri/`. All examples are synthetic.

## P1

### 1. A failed monitor cache write logs the complete anchor

`data_acquisition/Philips_MRI_Monitor.js:131–158`, `redis/philips_monitoring.js:30–49`, `utils/logger/log.js:40–63`

Use a valid monitor timestamp followed by a marker. Let aggregation succeed and make Redis SET reject. The caller records only the length, but the Redis helper puts the entire line into `note.first_line` before calling the logger. I recovered the marker from that note. The catch then raises a second error because `redisClient` is scoped inside the try.

Remove the line from the helper's note, sanitize the error and close the client from a scope that owns it. Exercise the real helper with a failing Redis stub and inspect every serialized event.

### 2. A fabricated Node frame survives error sanitization

`util/safe_error.js:16–25,33–46`

Construct an Error with a newline, four spaces, `at `, the `node:` prefix, a nine-letter lowercase marker, `:1:2` and another newline. I recovered the marker from the sanitized stack. The module check accepts any lowercase path matching the pattern, including nonexistent modules. The logger persists that stack.

Discard frames from the supplied stack or generate new frames at the catch site. Keep the operation and validated error code. Test the serialized stack with a well-shaped fictitious module.

## P2

### 1. All three verification reports can print unreviewed system IDs

`vocab.js:14,35,49–63`, `verify.js:148–157,168–182,201`, `verify_magnet.js:43–47`, `verify_derive.js:31–38`

Use `PROBEWORD` as the stored system ID in an extra scan cell, a self-test cell and a daily row. I recovered it from each serialized comparison. Both validators accept arbitrary uppercase words of up to 24 characters. Migration 013 permits arbitrary text here. The decision to publish internal system IDs does not establish that every such string is an internal ID.

There is a second path. Give an unexpected dry-run severity fact the system ID `S|probeword`. Splitting its composite key copies the suffix into the reported capture time, bypassing ID validation altogether. The dry-run metric summary also takes a field by position from a split key (`cli.js:133–136`).

Use one reviewed ID set or opaque report aliases across checks. Preserve structured fields for output and use unambiguous tuple keys for comparison. The dimension and label probes were redacted, and family construction refused the bad dimension.

### 2. The first reconciliation can permanently miss an older group

`load.js:343–365,437–454,473–485`, `jobs/Philips/MRI/index.js:47–67`

Finish through December 19 with at least one stored group. Scan December 20 on December 23 at 00:00 UTC, exactly 48 hours after the day ended. With no December 20 group visible, I got `fresh_from = null`. Now make a December 20 group at ID 100 visible before handover. Let the first capture on or after December 21 have ID 501. Handover for December 21 accepts 500. The first continuous scan on December 28 starts December 25. Neither reader reaches 100.

This needs no two-day database transaction. The job assigns capture time before file processing. A delayed producer can insert with that older time after the day scan and before the first post-boundary ID is allocated. Restoring an older source partition can also expose old IDs. No writer or database invariant enforces the cutoff. A later continuous checkpoint can age out a still-invisible group too.

Recheck the covered interval in bounded slices and periodically revisit older groups, or establish an enforceable source completion boundary. Preserve the separate manual checkpoint.

### 3. Valid zero-output runs trip the rollback guard

`magnet.js:62–65,179–195`, `load.js:215–222,248–254,473–491`

- Start with one RMMU row at ID 1, event code 12. I observed one intentional skip, zero inserts and watermark 1. The next preflight calls this stale. Even a later eligible event cannot be processed because every apply checks both sources before reading. A committed all-skip first batch followed by interruption has the same effect.
- Backfill an empty July 1 with the first following ID 501. Handover for July 2 accepts 500. The very next apply refuses the positive watermark against empty captures. Sequence gaps alone suffice.

Record whether a checkpoint actually requires any stored rows, including across batches, or use a schema generation marker. Refuse an unusable handover before writing it. Resetting every job as suggested by the current diagnostic can recreate the same failure.

### 4. RMMU can advance after a size change during the read

`jobs/Philips/MRI/rmmu_files.js:109–133`

Return a size of 100 and an hour-old mtime from the first stat. Replace the file with an empty file preserving that timestamp before the read. Return zero bytes and a final size of zero. I observed one cache advance. The check compares the final size to the buffer length and never compares it to the initial size.

Require both sizes and the byte count to agree. Compare file identity as well where replacement is possible. An old mtime alone cannot establish publication. This failure requires no ten-minute stall. The separately accepted stalled-writer risk remains even with matching stats.

### 5. An appended monitor reading can share the cached timestamp

`data_acquisition/Philips_MRI_Monitor.js:107–128`, `read/sh/get_monitor_delta.sh:17–20`

Cache a temperature reading of 1 at second T. Append a reading of 2 at T and a reading of 3 at T+1. The parser accepts all three. The real delta script returned only the third. Although the cached line comes from the correct read, the lookup reduces it to a timestamp and takes its last occurrence. The second reading is lost.

Track a position with enough context to distinguish occurrences. At minimum match the full normalized line for different values at the same time. This ambiguity predates the change. The separate tail-read race is fixed.

## P3

### 1. An invalid RMMU zone loses its diagnostic

`jobs/Philips/MRI/rmmu_files.js:74,86–90,172–173`, `utils/logger/log.js:54–55`

Provide one file and zone `Not/A_Zone`. The error event gets a null error argument. With the real logger I saw a TypeError from accessing `err.stack` and no zone-specific event. The outer catch records a generic failure. The cache stays safe. Pass a fixed, sanitized Error or make the logger null-safe and test with its real event builder.

### 2. A resumed backfill can classify a populated day as empty

`load.js:248–251,406–409,441–455`

Commit the only group of July 1, then interrupt after the batch checkpoint and before the day checkpoint. Resume with that group unchanged. I observed July 1 marked done with `groups_total = 0`. The batch persisted `groups = 1`, but resume keeps only the prior total and the unchanged group contributes nothing. Restoring just this checkpoint against empty tables passes preflight and skips July 1.

Persist a cumulative indication of stored groups in the batch transaction or count the groups confirmed present when completing the day. The normal GE down migration removes this checkpoint correctly.

## Round 2 disposition

| Finding | Status and evidence |
|---|---|
| P1-1 STT offset | **Closed.** No consumed terminator leaves a null offset and no size write. The fresh-stat fallback is gone. |
| P1-2 RMMU | **Still open.** Invalid zones stop before file reads, but a changed size can still be acknowledged. See P2-4 and P3-1. |
| P1-3 Backfill gaps | **Closed.** Completed progress requires the same start, and handover checks both history start and end. |
| P1-4 Run logs | **Still open.** CV categories and STT keys are restricted. Monitor failure notes and fabricated frames leak. See P1-1 and P1-2. |
| P2-1 Reconciliation | **Still open.** Manual repairs are isolated and pre-handover apply refuses. Older groups can escape the first scan. See P2-2. |
| P2-2 Magnet replay | **Closed.** Daily full replay reaches older IDs and corrects both provenance fields without adding pending work for an update. |
| P2-3 Rollback | **Still open for preflight.** GE down clears the whole prefix, including manual and derive rows. Empty-output and resumed states defeat the guard in opposite directions. See P2-3 and P3-2. |
| P2-4 Line ends and empty inserts | **Closed.** Split CRLF, final CR and repeated bare CR preserve offsets. Complete blank or unmatched lines bypass insertion. |
| P2-5 Monitor recache | **Closed for the reported race.** Empty deltas leave the anchor alone and successful aggregation caches the same read. See P2-5 for repeated times. |
| P2-6 Severity | **Closed.** The five exclusion categories match codes §4, including the six combined ignore rules. Both checks compare source identity, multiplicity, type, subsystem and day. Family assignment remains explicitly unverified. |
| P2-7 Report redaction | **Still open.** Unreviewed system IDs and delimiter-bearing IDs can escape. See P2-1. |
| P2-8 Coverage | **Closed.** Logged requires counted lines. Silent means zero counted lines inside a span, including skipped-only days. Unknown has no span. Neither establishes device inactivity. |
| P3-1 Magnet days | **Closed.** Device day participates on both sides. Within-day time and provenance remain outside this comparison. |
| P3-2 Zero watermark | **Closed.** Handover refuses zero. A positive watermark with empty captures is separate, covered in P2-3. |
| P3-3 Calendar dates | **Closed.** Calendar components are checked before UTC conversion and impossible dates fail. |
| P3-4 Gauges | **Closed.** Verification independently pins both gauges. The saved tied-time example gives p95 95 and last value 0. |

## Checks and limits

- **138 Philips tests in 15 files and 9 GE migration tests passed**, with no skips. Five Philips files used in-memory fixtures instead of temporary files, including a pipe into the real monitor script. Both diffs passed whitespace checks.
- An additional 3,646 range probes passed, covering all six-byte CR/LF/data combinations at every single split and 75,000 multibyte CR-only records. Acknowledging a complete unmatched line is consistent with mixed deltas. Repeating the same bytes cannot repair a parse failure. Keep reject counts visible for format changes.
- Luxon 3.6.1 produced no nulls across 427 accepted zone inputs at three valid field sets, including transition dates. I found no collector publication guarantee in the reviewed code.
- I checked the saved PG14 rehearsal. It recorded one provenance correction, zero inserts and unchanged pending work, then a full replay recovered one late fact. The observed `xmax = 0` distinction worked on this plain table. Keep that regression on upgrades. At the documented roughly one million source rows, one batched replay per day looks reasonable to trial. Measure elapsed time, conflict locking and write load under the shared lock before relying on the half-hour schedule.
- The saved rollback went from nine job rows to two unrelated rows and reported zero stale checkpoints after reapplication. Manual history never controls continuous coverage. Derive pending requests recomputation and cannot authorize skipped source reads. Neither needs a separate empty-table refusal.
- I used offline stubs and saved evidence. I did not connect to a database or Redis, access collector files, rerun the migration or measure production performance.
