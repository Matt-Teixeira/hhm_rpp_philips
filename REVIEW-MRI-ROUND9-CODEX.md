# Philips MRI round 9 review

**Request changes before deployment.** Two cutover cases skipped complete readings and then checkpointed beyond them. Both involve choosing the date for an unmarked cache. The prefix and raw-byte checks passed.

Reviewed `5357eb9..DEV` through `57ff56c`, including the required fixes commit `654a0d7`, against plan §9.14. All examples below are synthetic.

## P1

None found.

## P2

### 1. An impossible cached date can discard valid readings

`data_acquisition/monitor_read.js:65–76,85–92,157–164`, `parse/parsers.js:128–129,156–157`

Start with a line-only temperature cache whose date is `2026-13-01`. Give the job two complete rows, value 7 on 29 December 2026 and value 8 on 1 January 2027, in that order. The parser recognized both. **The job inserted only 8 and checkpointed at EOF.** A cached 32 December gave the same result. There is no valid cached day here, so the accepted rule for older readings cannot establish a boundary.

`date_key` returns a sortable tuple for every ISO-shaped token, including month 13. Day-first dates also accept impossible days and any word beginning with a recognized three-letter month. For example, with 10 December cached, a helium row whose month is `JanX` was classified as January and skipped before a valid 11 December row. The parser accepts that field and the cutover rule calls for replay from an unreadable date.

Validate the complete month token and calendar day in both forms. Return `unknown` for a date-shaped token that fails validation. Test that an invalid cached date reads the whole file and an invalid file date starts the read.

### 2. A second date can override the reading's actual day

`data_acquisition/monitor_read.js:68–76,85–92`, `parse/parsers.js:156–157`, `jobs/Philips/MRI/insert_jsonb_data.js:92–110`

Cache a day-first helium reading of 80 on 10 December 2026 without a mark. Supply 79 on the same day followed by 78 on 11 December. Append a space and the ISO date `2025-01-01` after the first value, before its LF. The helium parser still returned both readings with the correct December dates. **Only 78 reached the JSON insert.** The mark covered both rows and a second capture did not recover 79. Removing the extra date stored both.

I also reproduced the loss with clean file rows and a trailing `2026-12-11` on the cached 10 December line alone. `date_key` searches the entire string for an ISO date before considering the leading day-first field. It therefore uses the trailing date even when the parser consumes the earlier one.

Use the parser's date field for the boundary or treat multiple plausible dates as ambiguous and replay conservatively. Test both the cached and incoming lines. This case uses valid, ordered device dates.

## P3

### 1. The exported Redis writer can report success for a mark it cannot read

`redis/philips_monitoring.js:25–31,80–90,102`, `data_acquisition/Philips_MRI_Monitor.js:143–161`

With both keys absent, call `cas_monitor_line` directly with the matching absent expectation, a complete line and its correct `pos`, `start` and `h`, omitting `p`. I got `ok` and both keys were written. The next `get_redis_line(file, true)` classified the new mark as `bad` because serialization dropped the missing field.

The production wrapper refuses a missing prefix and the normal job passed the correct prefix in my probes. This is a validation gap at the exported write boundary. Refuse an incomplete mark before EVAL and test that neither key changes.

### 2. Parity accepts system headers that did not come from the run list

`util/dry_run.js:116–130,169–175,189–193`, `tooling/parity_check.js:25–30,43–46`

Record only synthetic system A with `note_systems`. Use a configured filename containing an LF, the systems-header prefix followed by a valid synthetic ID B, then another LF and the extension. The guarded checkpoint wrote the key across multiple trace lines. `systems_of` returned A and B, and the parity query stub received both. This requires unusual key metadata. Ordinary monitor payloads and binary EVAL arguments did not reproduce it.

The previous recorder also used exactly the same header for IDs extracted from SQL and values. Given a previous-format trace containing B on such a line, the new parity reader still included B. Use a distinct, versioned run-list record, escape line breaks in trace keys, and flag traces without an authoritative list before counting rows.

## Round 8 disposition

| Round 8 | Status and reason |
|---|---|
| P1-1 | **Closed** for newly recorded bound JSON and formatted bulk inserts. Only the configured ID reached parity in the original reproduction. Header provenance is a separate P3 above. |
| P2-1 | **Closed** for decreasing same-day helium values, mixed month case and numeric months. The measurement no longer participates in date ordering. The two new date-selection failures are above. |
| P2-2 | **Closed**. After truncation, changing the preceding bytes invalidated the old position even when the same final line regrew at the old offset and no intermediate checkpoint succeeded. |
| P3-1 | **Closed**. Raw Buffer expectations preserved non-UTF-8 bytes and kept absent and empty keys distinct. |

## Pre-existing, noted

- Secondary minimum and maximum selection compares integer parts, so fractional values can tie.
- The initial maximum path can pair the previous day's bucket with the next day's first timestamp.
- Numeric day-first months parse but do not match the letter-only day-first `ANCHOR`. A numeric-only file stored its reading without a new mark in my probe. The resulting replay is within the accepted duplicate policy.

## Checks and limits

All 61 tests in eight targeted suites passed, including all six changed test files. Across 119 reader checks, every returned prefix matched the bytes through its position. These covered whole, lost, since and marked reads, short chunks, multi-chunk prefixes, open tails, growth after stat and earlier-byte rewrites. A two-file capture kept each file's prefix through a concurrent append. Header-only, empty, failed-aggregate, rejected-checkpoint and read-error cases all recovered the distinct row on regrowth.

All 64 pairs of synthetic Redis replies passed through the installed node-redis RESP decoder with fragmented input and the in-memory conditional writer. I also checked the saved local Redis results. I used in-memory files and traces, stubbed database and Redis I/O, and the parity reader with a query stub. No live database, Redis, production or collector access. `git diff --check 5357eb9..DEV` passed.
