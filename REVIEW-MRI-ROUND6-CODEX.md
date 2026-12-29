# Philips MRI round 6 review

**Request changes before deployment.** The JSON insert failure now stops the capture safely. The acquisition dry run still records parsed fields, and the monitor can lose or duplicate complete readings.

Reviewed `854aeba..DEV` through `1d4fb56`, including the required fixes commit `5bca0ed`, against plan §9.11. Inputs below are synthetic. A, B, X and Y denote complete temperature readings with distinct single-digit values. T is a device time and T+1 is one second later. Each reading ends in LF unless specified.

## P1

### 1. The PostgreSQL dry-run trace still contains free-text monitor fields

`util/dry_run.js:87–103,116–124,218–222`, `jobs/Philips/MRI/insert_jsonb_data.js:123–148`, `processing/phil_mri_monitor_data/bulk_jsonb_insert.js:24–29`

Enable `DRY_RUN=1` and process one complete scan-name reading with a unique synthetic marker in its parsed field. I ran the reader, parser and JSON insert through the installed dry-run wrapper with an in-memory output sink. The marker appeared in the PostgreSQL values comment. Neither of the two Redis records contained it.

`recordPg` serializes the entire parameter array, including the monitoring JSON, before truncating to 2,000 characters. A short field near the start survives intact even on a successful dry run. Omit the monitor payload from the trace before serialization and keep counts or parameter types. Check the **whole** trace in the regression test, including the PostgreSQL write.

## P2

### 1. A file waiting for its first LF makes other files replay

`data_acquisition/monitor_read.js:133–143`, `jobs/Philips/MRI/insert_jsonb_data.js:78–87,102–135`, `processing/phil_mri_monitor_data/initialUpdate/maxValue.js:25–26,95–102`, `jobs/Philips/MRI/monitoring/type_1.js:35–52`

Start with no cache or prior aggregates and two files configured for maximum temperature. The first has a parseable value with no LF. The second has one complete reading B. Capture twice, append LF to the first file and capture again. I observed **three JSON inserts containing B**, with no cache writes on the first two runs.

The whole-file path returns empty text while waiting. The match iterator is truthy even with zero matches, so the first file reaches aggregation as an empty array. Accessing its first element fails after the JSON insert and blocks every file's checkpoint. A permanently unterminated file can keep this going indefinitely. Skip empty reads and omit files with zero parsed rows before constructing the insert and cache candidates. Test this with the real aggregator.

### 2. A failed position can skip new readings before a repeated line

`data_acquisition/monitor_read.js:71–76,92–99,116–134`, `data_acquisition/Philips_MRI_Monitor.js:193–205,224–246`

Cache A at T as the only row. Replace the file with X at T, A at T, then B at T+1. The bytes at the saved position now **differ**. Validation fails, but `from_line` finds A later and discards everything through it. I got only B. The accepted case of a repeat *before* new readings does not cover X.

The wrong occurrence can also pass validation after an observed truncation. Cache the third of three equal-width rows, A. Truncate to just A and run once. The old mark is past EOF, yet the empty fallback leaves it in Redis. Append X, A and B with the same row widths. The old position now holds the second A and the next capture skips X. I reproduced both sequences.

When a position fails, replay from the beginning unless continuity can be established. Retire the rejected position even on an idle read. Matching text alone cannot establish which prefix was stored.

### 3. A late idle writer can invalidate a newer checkpoint

`redis/philips_monitoring.js:35–47,79–88`, `data_acquisition/Philips_MRI_Monitor.js:129–134,226–229`, `data_acquisition/monitor_read.js:126–130`

Start with a line-only cache for A. Pause an idle capture immediately before its mark SET. Append B at T and let another capture store B and its mark. Resume the idle SET, then append X at T and Y at T+1. I verified that B had a valid mark before the late SET, then no usable mark afterwards. The next capture returned only Y.

The hash check rejects A's mark against B, but converts the mismatch to a legacy timestamp search. Install the idle mark only if the line and prior mark still equal the observed state, in one conditional operation. Fetch both keys together as well. The two independent GETs can otherwise straddle a writer. Treat inconsistent pairs as failed positions.

### 4. The second legacy read can still skip a same-time append

`data_acquisition/monitor_read.js:61–68,126–130`, `data_acquisition/Philips_MRI_Monitor.js:224–246`, `redis/philips_monitoring.js:82–94`

Cache A at T without a mark. Let the file contain A and B, both at T. On the first capture the legacy rule chooses B, so `same` is false and nothing is verified. Append X at T and Y at T+1. The **second** capture again uses the legacy rule and stores only Y. This loss extends beyond the accepted first read. I also lost X starting with just A when the first idle mark SET failed once and Redis recovered before the append.

If the last time match differs, recover from the exact cached line or replay conservatively. Do not treat a failed cutover write as a successful idle capture. Retry the verified checkpoint conditionally and surface persistent failure. Test the next read after both cases.

### 5. A mixed EXEC result can leave a new line with the old mark

`redis/philips_monitoring.js:55–75`, `data_acquisition/Philips_MRI_Monitor.js:129–134`, `jobs/Philips/MRI/monitoring/type_1.js:46–51`

Begin with a valid pair for A. Capture B at T. Inject an EXEC result with a successful line SET and an execution-time error for the mark SET, leaving the first write applied. The installed client’s reply decoder throws `MultiErrorReply`. The helper returned false, but B was now paired with A's mark. Append X at T and Y at T+1. Only Y was read. A control that rejected the transaction before either write preserved the old pair and replayed B and X correctly.

This was a simulated per-command failure, not a live Redis fault. The suite tests rejection before writes. A rejected promise alone cannot prove neither key changed. Use a single `MSET` for the two strings when a mark is present, update the dry-run guard accordingly, and recover conservatively from a mismatched pair. Check the helper result in the caller.

### 6. An aggregate insert failure still logs values and advances the cache

`processing/phil_mri_monitor_data/initialUpdate/maxValue.js:84–94`, `util/phil_mri_monitor_helpers.js:65–74,134–179`, `jobs/Philips/MRI/monitoring/type_1.js:46–51`

Use one complete temperature reading, maximum aggregation and no prior aggregate. Let the JSON insert succeed and reject only the aggregate INSERT with a query-bearing error. The helper sent the raw error to the captured console and the argument array to the run log. It swallowed the failure, so the aggregator returned true. I observed both Redis keys advance and the JSON row get marked processed. With prior data, the secondary helper also copied the selected value into its normal success-path note.

This is the downstream insert path. The fixed JSON helper stops on its own failure. Sanitize aggregate errors, remove value arrays from notes and propagate write failure through aggregation before allowing either checkpoint. Extend the failure test beyond its stubbed display step.

## P3

### 1. A protected stack hook can still supply frames or throw

`util/safe_error.js:42–64,82–90`

Define `Error.prepareStackTrace` as a non-writable function returning a synthetic frame matching the allowed Node frame syntax. Call `safe_error({}, "test")`. On Node 16 the assignment to disable it silently failed, and the returned stack retained the fabricated frame. In separate probes, a throwing getter escaped at line 45 and a throwing setter escaped during restoration at line 57.

The application showed no such hook. Inspect the property descriptor under a guard and fall back to the fixed header for accessors or a hook that cannot be disabled. Guard restoration too. The ordinary writable throwing and fabricating hooks in the suite are handled.

## Round 5 disposition

| Round 5 | Status and reason |
|---|---|
| P1-1 | **Closed** for the JSON failure and Redis trace. The sanitized null return stops aggregation and cache advancement. The PostgreSQL trace and downstream insert are separate paths above. |
| P2-1 | **Closed** for split digits and CRLF. Only LF-terminated bytes reach parsing. The empty first read has a separate cross-file effect in P2-1 above. |
| P2-2 | **Still open**. A quiet exact match now seeds a mark, but an unmatched last time occurrence, failed SET or late writer can leave later reads using time. |
| P2-3 | **Still open**. A pre-execution failure preserves the pair. A mixed result can still leave a new line without a usable position. |
| P2-4 | **Still open**. Long lines and extra CRs work, but a failed mark can skip a distinct prefix or become usable again after truncation. |
| P2-5 | **Closed**. Finite parsing and exact round trips reject malformed dates and rolled-over ends before resuming. |
| P2-6 | **Closed**. Apply emits a record per pending key and the CLI redacts each system ID field. |
| P3-1 | **Closed**. The second acquisition is released and refused, the outer pin survives, and an unpinned write under the lock throws. |
| P3-2 | **Still open**. Ordinary hooks are handled, but protected properties can bypass suppression or throw outside the guard. |

## Checks and limits

All 174 tests passed across 18 targeted files, including all eight changed suites. File operations for fixtures and traces used in-memory storage. Additional probes used synthetic inputs, stubbed database and cache I/O, and captured output. All 3,744 sweep-state combinations tested advanced without throwing. Five unusual pending keys remained separate and none appeared in redacted output. `git diff --check 854aeba..DEV` passed.

No production access, live database or Redis tests, migration, or collector inspection. An open final reading followed only by NUL padding still waits for LF. If LF never arrives that reading remains pending, as specified. No claim about the contents of the collector file ending in NULs.
