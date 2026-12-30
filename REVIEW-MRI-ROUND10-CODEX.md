# Philips MRI round 10 re-check

**Request changes on round-9 P2-2.** Overlapping dates can still cause a complete reading to be skipped permanently. The original non-overlapping examples now pass.

Reviewed `57ff56c..DEV` through `dc7b14b`, including the required fixes commit `9ead0c7`. Scope is limited to the four round-9 findings in plan §9.15. All inputs below are synthetic.

## Round 9 disposition

| Finding | Result |
|---|---|
| P2-1 | **Closed**. Impossible dates and invalid month names now trigger conservative reads. The original cases and 13,728 calendar checks passed. |
| P2-2 | **Still open**. Separate conflicting dates trigger replay, but the global matcher consumes shared digits and misses an overlapping date that the reading parser uses. |
| P3-1 | **Still open**. An initially incomplete mark is refused, but the writer validates a mutable object before awaiting Redis and serializes it afterwards. I reproduced an unreadable mark reaching EVAL. |
| P3-2 | **Closed**. Embedded line breaks stayed within one trace record. Missing and old-format run lists both produced exit 2 with zero queries. Only the configured ID reached the query for a current trace. |

## P2-2 — Overlapping dates still lose a reading

`data_acquisition/monitor_read.js:70,84–93,102–109,174–180`, `parse/parsers.js:128–129,156–157`

1. Start with an unmarked temperature cache for 10 December 2026.
2. Supply two LF-terminated readings in date order, value 7 on 10 December and value 8 on 11 December. Prefix the first ISO date with `01-01-`, giving the date fragment `01-01-2026-12-10`. Leave its time and value unchanged.
3. Run two captures without changing the file.

The temperature parser recognized both readings and assigned 10 December to the first. The cutover scanner matched 1 January 2026 and resumed **after** the shared year. It missed the ISO date beginning at that year. The job inserted only 8, checkpointed at EOF, and never recovered 7 on retry. The actual device dates were in order and neither preceded the cached day.

I also reproduced the loss on the cache side by prefixing the cached ISO date with `31-12-` and supplying ordinary readings on 10 and 31 December. The scanner chose 31 December. The inverse overlap also failed for helium when an ISO date ended with the day digits of the actual day-first date.

Check candidate dates at overlapping offsets, for example with a zero-width lookahead. When candidates disagree, return `unknown` as for separated dates. Re-check both sides through the real parser, insert and next capture.

## P3-1 — The checked mark can change before EVAL

`redis/philips_monitoring.js:25–31,80–90,102–105`

Start with both keys absent. Call `cas_monitor_line` with a complete mark, retain the returned promise, delete `mark.p` synchronously, then await the promise. The writer returned `ok` after one EVAL. The next read found a stored mark but parsed it as null. Omitting `p` before calling the writer correctly made zero EVAL calls.

Snapshot the four fields once into a private object, validate it and serialize that same snapshot before the first await. The current monitor wrapper creates a fresh mark. I observed this failure only through the exported writer.

## Verification

All 42 tests in the four changed suites passed with in-memory fixtures. The parity suite used isolated JavaScript contexts for its child calls. Separate Node invocations with a stubbed pool confirmed the CLI exit codes and query arguments. The job probes used the real reader and parsers with in-memory files and stubbed database and Redis I/O. I checked the saved Redis rerun result. No live services, production systems or collector files were accessed. `git diff --check 57ff56c..DEV` passed.
