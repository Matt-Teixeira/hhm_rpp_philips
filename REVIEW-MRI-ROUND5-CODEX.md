# Philips MRI round 5 review

**Request changes before deployment.** The shell disclosure is fixed, but a monitor insert failure can still expose a cached field. The position reader can duplicate or skip readings, and an invalid sweep cursor can stop every continuous reconciliation.

Reviewed Philips `f6d7a2e..DEV` through `854aeba`. The required fixes commit is `10c79d9`. Extract references are relative to `insight/philips_mri/`. All failing inputs below are synthetic.

## P1

### 1. A monitor insert failure can print a field from the cached line

`data_acquisition/monitor_read.js:78–85`, `jobs/Philips/MRI/insert_jsonb_data.js:102–130,145–158`, `processing/phil_mri_monitor_data/bulk_jsonb_insert.js:23–32`

Cache a parseable scan-name reading containing a marker with no terminator. Complete it with CRLF. The new reader returns the cached reading again. Let the JSON insert fail with a database error carrying the formatted query, as pg-promise attaches at `lib/query.js:163–164`. I exercised the real reader, parser, insert helper and query formatter with a rejecting database stub. The marker reached the captured console output.

The insert helper logs the raw error and swallows it before the new outer catch can sanitize it. I also got a cache candidate and an undefined insert date back from the caller. Sanitize inside the helper or propagate the exception directly to the sanitized catch. Stop before aggregation and cache advancement on insert failure. Test the inner failure with a query-bearing error.

The separate acquisition dry-run recorder also copies SET arguments into its local SQL trace (`util/dry_run.js:141–167`). I confirmed the marker with an in-memory output sink. That trace intentionally records skipped writes and is ignored by Git. Treat it as sensitive or omit monitor values there.

## P2

### 1. Completing an open line with CRLF duplicates a reading

`data_acquisition/monitor_read.js:30–49,73–85,113–120`, `jobs/Philips/MRI/insert_jsonb_data.js:102–130`

Read temperature 1 at time T without a newline. Append CRLF and temperature 3 at T+1. Across the two captures the real parser handed **three readings** to the insert stub. The byte at the mark is CR, so the reader treats it as content growth and replays the first line. Completing with LF alone works. The randomized test closes open lines with LF only.

There is a related partial-value case. Read through the first digit of 15, then append the second digit and LF. The job stores 1 and then 15. Re-reading the grown line cannot retract the earlier value. Defer unterminated records until completion or explicitly replace provisional values. At minimum, distinguish CRLF completion from content growth, including when CR and LF arrive separately.

### 2. A quiet cutover never installs the position mark

`data_acquisition/monitor_read.js:100–120`, `data_acquisition/Philips_MRI_Monitor.js:221–239`, `jobs/Philips/MRI/insert_jsonb_data.js:77–86`

Start with an old line-only cache for temperature 1 at T, exactly at EOF. Run the new job once with no append. It finds the boundary, returns null and saves no mark. Now append 2 at T and 3 at T+1. I got only 3. The **second** read still selected the last timestamp occurrence. This can repeat indefinitely, beyond the accepted first legacy read.

When the legacy boundary is unambiguous and nothing is pending, save the verified position from that same read, conditional on the cache still being unchanged. Do not advance to a later unmatched reading. Test an idle cutover followed by a same-time append.

### 3. A failed mark write can silently lose the next distinct reading

`redis/philips_monitoring.js:54–78`, `jobs/Philips/MRI/monitoring/type_1.js:46–51`, `data_acquisition/monitor_read.js:101–111`

Start with a valid mark. Store value 1 at a new time T, let the line SET succeed, and reject only the position SET. The helper reports success. Restore Redis and append 2 at T followed by 3 at T+1. I observed 1 and 3 with 2 missing. The timestamp fallback cannot identify the consumed occurrence. A successful DEL followed by a failed line SET also removes a previously usable position.

For one writer I found no ordinary partial failure that retained an older matching mark. The failure here is losing the mark altogether. Update both keys atomically and distinguish failure from a successful checkpoint. Preserve a recoverable previous boundary and test the next capture after each injected failure.

### 4. A known invalid position falls back to an unrelated reading

`data_acquisition/monitor_read.js:73–85,100–111`, `data_acquisition/Philips_MRI_Monitor.js:128–132,190–219`

Store 1 at T with a valid position. Replace the file with 2 at T and 3 at T+1. The bytes at the mark now **differ**. The reader detects the mismatch, then matches the timestamp of the new 2 and skips it. I got only 3 from the replacement. This differs from the accepted rewrite that preserves the cached bytes at the same position.

I also reproduced the loss on append-only input with a cached line padded beyond 64 KiB, then another value at its timestamp. The fixed lookback forces fallback. Two trailing CR bytes can do the same because the read and cache paths each strip one CR, invalidating the hash.

Distinguish an unmarked legacy file from failed validation of a known position. Use file identity where available, read replacements from the start, and extend the backward search to a real line boundary. Normalize the cached line once. A timestamp alone cannot prove a different reading was consumed.

### 5. A malformed sweep cursor can block every retry

`load.js:388–409,427–431,457–458`

Set the last successful continuous row's `sweep_next` to `2026-09-00` and `sweep_end` to December 26 UTC. I got a RangeError from `toISOString()` on an invalid Date. The failure occurs before the replacement checkpoint, so every retry reads the same bad cursor. It also throws with month 99 and no pinned end. Separately, a September 31 end with an August 1 cursor normalizes to October 1 and resumes in August instead of restarting.

Check for a finite instant before formatting, validate the calendar components of both fields, and restart an invalid pair at July 1. Exercise both dates that roll over and dates that produce an invalid Date.

### 6. Full derive can print an unreviewed ID as an object key

`derive.js:86–88,171–182,192–198`, `vocab.js:87–101`, `cli.js:204–206,217–224`

Leave a pending entry keyed by `PROBEWORD` for December 1 with no corresponding captures, magnet facts or daily rows. Run full derive. Its system list excludes the orphan, so `pending_after` retains it. I recovered the marker from the serialized result of `redact_out` applied to the real derive step with a stubbed connection. The printer validates named fields but copies map keys verbatim.

Print the remaining count or a list of records with validated `system_id` fields. Avoid collapsing multiple unknown keys into one. Keep the database map unchanged.

## P3

### 1. Nested lock scopes clear the outer generation pin

`load.js:218–221,279–308`

Enter `with_lock`, preflight generation A, then enter and leave another successful `with_lock` on the same task connection. Simulate a change to generation B before the outer checkpoint. With a reentrant connection stub I observed the outer write take the unconditional `none` path. The inner finally cleared the shared pin. A second database in the same process can also overwrite it.

I found no nesting in the current CLI. Sequential commands and failed lock acquisition leave the pin in the expected state. Before composing writers, pass the checked generation with the run or reject overlapping scopes. Fail closed if a writer loses its pin.

### 2. Lazy stack formatting can still throw from the sanitizer

`util/safe_error.js:38–56,73–80`

Install an `Error.prepareStackTrace` hook that throws and pass an ordinary Error to the sanitizer. I observed the exception escape. Capture itself succeeds and the limit is restored, but reading `holder.stack` invokes the formatter outside the guard. A custom formatter returning a fabricated Node frame also supplied its own text. I found no such hook installed in the reviewed application.

Guard formatting as well as capture, read the formatted stack once, and fall back to a header-only result when the formatter is untrusted or fails. Current operation names are supplied by code. The SQLSTATE check validates classes and accepts arbitrary three-character suffixes within them.

## Round 4 disposition

| Finding | Status and evidence |
|---|---|
| P1-1 Delta command disclosure | **Closed for the command.** The shell reader is gone and file errors are sanitized. The inner insert disclosure is separate, covered in P1-1 above. |
| P2-1 Error header | **Closed.** Reviewed names, restricted codes and guarded single reads block the changing getter and throwing Proxy probes. |
| P2-2 Tuple collisions | **Closed.** JSON tuples preserve field boundaries. Own-property checks reject inherited metrics. Numeric self-test values agree with SQL text, and both magnet paths encode the absent event value consistently. |
| P2-3 Printed IDs | **Still open.** Range, reconciliation and daily fields are covered. Pending map keys escape in full derive. |
| P2-4 Moving sweep end | **Closed.** Valid daily and half-hourly passes wrap. Invalid checkpoint handling is separate, covered in P2-5. |
| P2-5 Replay counts | **Closed.** Each replay transaction records its inserts. Keeping the previous start, status, watermark and full replay time preserves the retry window. |
| P2-6 Generation change | **Closed for the reported interleaving.** The ordinary CLI pins before writes, including error checkpoints. Nested scope handling is covered in P3-1. |
| P2-7 Repeated monitor reading | **Still open.** Valid marks preserve the intervening reading. Idle cutover, failed mark writes and failed validation can still skip distinct same-time values. |
| P2-8 History cache failure | **Closed.** Undefined stops the history job before file selection. A missing key remains distinct. |
| P3-1 Cache notes and listener | **Closed.** The RMMU cache helper and its wrapper omit the filename value. The shared listener emits the sanitized header. |
| P3-2 Stack limit | **Closed.** The limit is restored in finally after a failed capture. Lazy formatting remains a separate issue. |

## Checks and limits

- **160 tests passed in 15 targeted files**, including all changed suites, with no skips. Three file-based suites used in-memory file operations. Additional probes used the real reader, parser, Redis helpers and report functions with synthetic inputs and stubbed persistence. The diff passed whitespace checks.
- Starting December 29 at noon UTC, the first sweep wrapped on run 179 at both cadences. Over 1,000 runs I observed two daily completions and five half-hourly completions. The previous cursor-only state restarted at July 1 for valid dates.
- The saved PG14 rehearsal showed the pinned backfill stopped with no checkpoint or captures after replacement. Replay retained one counted fact through the forward failure and retry. I did not rerun the migration or connect to a database or Redis.
- Marked reads normally allocate the lookback and unread bytes. A missing or invalid mark still allocates the whole file, even for an empty delta. I did not measure peak memory on collector files or access production.
