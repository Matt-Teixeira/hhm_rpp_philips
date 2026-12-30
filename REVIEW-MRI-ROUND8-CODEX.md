# Philips MRI round 8 review

**Request changes before deployment.** The dry-run recorder still copies a narrow class of device values into the trace. I also reproduced two ways to skip complete readings, one at cutover and one after a failed reset.

Reviewed `8dc6d1e..DEV` through `5357eb9`, including the required fixes commit `a0c41d6`, against plan §9.13. All examples use synthetic inputs. No duplicate alone is counted as a finding.

## P1

### 1. Free text can still supply a value to the trace and change the parity query

`util/dry_run.js:102–115`, `jobs/Philips/MRI/rmmu_files.js:156–161`, `tooling/parity_check.js:24–32,43–46`

Build one magnet row for synthetic system A. Put a second, distinct token B matching the system-ID pattern only in the description, separated by whitespace. Format the row using the real MRI column set and `pgp.helpers.insert`, then call the guarded `db.any`. Repeat with B only in a scan-name field of bound monitor JSON for A.

**Both traces included B verbatim.** Running the parity reader against the trace with a stubbed database passed both A and B into the system filter. The insert headers survived, the ordinary text marker was absent, and no write reached the pool.

The recorder searches the entire formatted statement and serialized parameter tree for ID-shaped substrings. Only the matching token escapes, but its shape establishes neither its source nor which systems the job touched. Collect IDs from the job's known system field or the mapped rows' system column before formatting. Test that the trace and parity arguments contain only A even when B occurs in a payload.

## P2

### 1. The cutover treats a helium measurement as an hour

`data_acquisition/monitor_read.js:59–86,135–142`, `parse/parsers.js:156–157`, `jobs/Philips/MRI/insert_jsonb_data.js:92–94,106–110`

Use the `HELIUM_LEVEL` parser with an unmarked cache for 10 December 2026 and value 80. After rotation, supply a complete reading of 79 on the same day, followed by 78 on 11 December. The parser alone recognized both. The job inserted only 78 and checkpointed past 79. With only 79 present it returned no rows.

In this format the number after the date is the measurement. The parser has no time group and the job supplies a default time. `time_key` instead compares 79 with 80 as hours. This loses a reading on the **same device day**, even with dates in order. It falls outside the accepted older-time case.

I also reproduced a skip with a newer day whose month was written as `Dec` followed by one using `DEC`. The parser accepted both, but the uppercase-only time matcher ignored the first. Recognized ISO and day-first forms did trigger replay when mixed.

Make the comparison follow the file's parser. For date-only helium data include the whole cached day, normalize month case and read conservatively when the boundary cannot be established. Test decreasing values on the same day with the original cached line gone.

### 2. A failed reset can still revive the rejected position on the next run

`data_acquisition/monitor_read.js:103–111,129–146`, `data_acquisition/Philips_MRI_Monitor.js:198–225`, `jobs/Philips/MRI/insert_jsonb_data.js:79–80`

Use equal-width, LF-terminated temperature rows. Store B, B, A with A marked in slot three. Truncate to just B and reject the reset EVAL once. This capture read the replacement bytes but correctly sent no rows to the parser or insert. Restore Redis and append X, A, Y before the next capture. Give X and A the same time and Y the next second.

**Only Y was stored on retry.** The old position remained in Redis, the second A satisfied it again and the job advanced past X. The truncation had already been detected. Waiting one run is accepted, losing X on that run is not.

There is a second failure window. After the size check proves the old position is past EOF, `read_monitor` reads and decodes the replacement before the caller can reset. Injecting a read error there produced the same loss without any Redis fault. A successful reset protected X through a header-only replay, a rejected aggregate insert and a zero-row completion update. The later checkpoint correctly expected the reset pair.

Separate validation from reading the replacement. Retire the invalid position before loading the replay. If the conditional reset fails while the old pair remains, preserve the need to retry invalidation across captures or validate enough preceding content to reject the regrown prefix. Respect a genuinely newer pair. Extend the failed-reset test through regrowth and the next successful capture.

## P3

### 1. A non-UTF-8 Redis string can block every attempted reset

`redis/philips_monitoring.js:44–54,66–70,79–82`, `data_acquisition/Philips_MRI_Monitor.js:216–223`

Keep an ordinary cached line and set the mark to a Redis string containing the single byte `0xff`. Supply one new complete reading. With the installed node-redis 4 RESP decoder and a bytewise simulation of the Lua comparison, two consecutive captures both reported a changed pair and stored nothing. There was no concurrent writer.

The default decoder replaces invalid UTF-8. Re-encoding the decoded expectation cannot reproduce the stored bytes, so comparison fails indefinitely. This is a string key, distinct from the accepted wrong-type key. The normal writer produces valid text. Missing, empty, digit-only, embedded NUL and valid multibyte controls all compared correctly.

Keep the original bulk replies as buffers for the conditional comparison and decode a separate copy for parsing. Prefix the original bytes with the presence tag.

## Round 7 disposition

| Round 7 | Status and reason |
|---|---|
| P1-1 | **Still open** in narrower form. Raw SQL is gone, but a matching token from a description or bound payload still reaches the systems line and parity filter. |
| P2-1 | **Still open**. A successful reset survives downstream failures. A rejected reset or a replay read error can leave the proven-invalid position usable after regrowth. |
| P2-2 | **Still open**. The original ISO same-time, rotated and provisional cases pass. The new boundary skips lower same-day helium values and some parseable month spellings. |
| P2-3 | **Closed**. The per-capture lookup and completion update include the system, and zero-row updates stop the job. |
| P2-4 | **Closed**. Completion is awaited before publishing positions. Rejected and zero-row completion updates left the readings available for retry. |
| P3-1 | **Closed** for missing versus empty. The presence tags distinguish them on both sides. Non-UTF-8 byte preservation is a separate issue above. |
| P3-2 | **Closed**. Inherited formatters are shadowed, absent properties are removed again and protected descriptors are restored. |
| P3-3 | **Closed**. The anchor-only call returns null when a valid reset has no time. |
| P3-4 | **Closed**. Raw EVAL records argument lengths and omits the script marker. |

## Pre-existing, noted

- Secondary minimum and maximum selection uses integer comparisons, so fractional readings in the same integer range can tie (`processing/phil_mri_monitor_data/update_secondary_table/{minValue,maxValue}.js`).
- The initial maximum path can pair the previous day's bucket with the next day's first timestamp at a date change (`processing/phil_mri_monitor_data/initialUpdate/maxValue.js:29–59`).

## Checks and limits

All 66 tests in nine targeted suites passed, including all seven changed test files. The sanitizer suite ran separately to allow its isolated Node children. Twelve additional descriptor combinations and a non-configurable writable limit restored correctly. All 18 rejected or zero-row UPDATE probes across initial aggregation, secondary aggregation and completion stopped checkpointing. The dry-run result path recorded the update and sent no write.

Used in-memory fixtures and traces, stubbed database and Redis I/O, the installed Redis decoder and the saved local Redis check. No live database, Redis, production or collector access. No deployment or schema changes. `git diff --check 8dc6d1e..DEV` passed.
