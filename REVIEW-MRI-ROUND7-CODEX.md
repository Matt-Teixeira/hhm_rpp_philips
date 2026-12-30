# Philips MRI round 7 review

**Request changes before deployment.** A dry run can still write device fields to disk. The checkpoint can also skip complete readings after a failed replay or a legacy cutover.

Reviewed `1d4fb56..DEV` through `8dc6d1e`, including the required fixes commit `5ae49e6`, against plan §9.12. All examples are synthetic. A, B, X and Y are distinct equal-width temperature readings with one-digit values and an LF terminator. T is a device time. Duplicate storage alone is excluded.

## P1

### 1. The shared dry-run recorder still writes values embedded in SQL

`util/dry_run.js:98–109`, `jobs/Philips/MRI/rmmu_files.js:156–161`, `utils/db/sql/pg-helpers_hhm.js:474–495`

Build one synthetic magnet row with a unique marker in the description field. Use the MRI column set and `pgp.helpers.insert`, then pass the resulting query to the guarded `db.any` as the job does. The marker appeared in the in-memory trace. The underlying database method received zero calls.

`shape` protects bound parameters. This job supplies a fully formatted statement and no parameter array. `recordPg` writes the entire statement verbatim. The new monitor test exercises a parameterized insert, so it misses this path. Keep the operation, table, row count and parameter shapes. Omit raw SQL from the trace unless the template is known to contain no values. Test a real bulk formatter as well as the JSON insert.

## P2

### 1. A position already proven invalid can become valid again and skip X

`data_acquisition/monitor_read.js:120–125`, `data_acquisition/Philips_MRI_Monitor.js:224–242`, `jobs/Philips/MRI/insert_jsonb_data.js:98–110`, `jobs/Philips/MRI/monitoring/type_1.js:46–59`

Store B, B, A with A marked in slot three. Truncate the file to a single nonblank, unparseable header exactly one row wide and capture. The reader observes that the position is past EOF. The header bypasses the empty-text reset and produces zero rows, so the job retains the rejected mark. Append X, A, Y and capture again. The old mark now matches the new A in slot three. **Only Y was stored.**

I also reproduced the loss with a one-row replacement whose aggregate insert failed, and with an empty replacement whose reset write failed once. A successful empty reset or successful one-row replay preserved X. The reader observed the truncation in every case. This differs from an undetected rewrite that always retains the marked bytes.

Conditionally retire a rejected position as soon as it is detected, before parsing or aggregation. Use the resulting reset pair as the expectation for the later checkpoint. A reset is safe for a zero-row file because it acknowledges no readings. If invalidation fails, retain a retry requirement or validate more of the preceding file before trusting that position again.

### 2. Both legacy boundaries can acknowledge unread rows

`data_acquisition/monitor_read.js:63–75,126–138`, `data_acquisition/Philips_MRI_Monitor.js:227–239`, `redis/philips_monitoring.js:41–52`

Start with A at T in the line key and no mark. I reproduced three losses.

- After rotation, the file contains X at T, another A at T, then Y at T+1. The first equal line is the new A. Mode `line` skipped X and stored only Y.
- With just X at T in the file, mode `anchor` selected X by time and the idle path checkpointed X without inserting it. If that idle write fails once, appending B at T and Y at T+1 also loses B on the **second** read.
- If the legacy reader cached a provisional value 1 and the writer completes it to 15 at T, the time fallback skips the completed value 15.

The supplied Redis evidence also shows a list-valued mark returned as missing by `MGET`, followed by a failed script write. Simulating those replies on the first input omitted X on every retry. A failed write cannot correct a skip already made during reading.

With duplicates accepted, replay unmarked files from the start. Do not promote a time match to a verified reading. This also avoids relying on `MGET` to distinguish an absent mark from a non-string key.

### 3. A zero-row aggregate update advances both checkpoints

`util/phil_mri_monitor_helpers.js:99–107,115–131,163–172`, `processing/phil_mri_monitor_data/update_secondary_table/maxValue.js:17–19,32–53`, `jobs/Philips/MRI/monitoring/type_1.js:46–59`

Give system A prior data and one new maximum-temperature reading. At its capture instant, only system B has an aggregate row. The lookup filters solely on capture time, so B's row selects the UPDATE branch. The UPDATE filters on A as well and touches zero rows. Simulating these database replies produced one ineffective UPDATE, a new Redis pair and a `process_success` update. The aggregate for A was never inserted. Deleting the matching row between the lookup and UPDATE yields the same outcome.

`db.none` checks for returned data and accepts zero affected rows. Scope the lookup and JSON completion update to the current system and capture. Check affected counts or use an atomic upsert with the appropriate unique key. A completion update by time alone can also mark a different system's failed capture successful.

### 4. Failure to mark the JSON row processed leaves Redis ahead

`jobs/Philips/MRI/monitoring/type_1.js:46–64`, `util/phil_mri_monitor_helpers.js:99–112`

Start with an empty cache and one complete reading. Allow the JSON and aggregate inserts, then reject only the UPDATE setting `process_success`. The helper rethrows after the position has already advanced. Capture again without appending. Across both runs I saw one JSON insert, one failed completion attempt and no retry. The stored row remains unprocessed.

Complete and verify the database state transition before publishing positions. If the cache write then fails, replay is already an accepted outcome. If the two operations must remain in this order, provide a retry keyed to the original capture.

## P3

### 1. The conditional write cannot distinguish missing from empty

`redis/philips_monitoring.js:45–52,64–67,77–80`

Read a line-only cache for A and pause the idle checkpoint. Create the mark key with an empty string, then resume. The script returned success and overwrote the changed key. A fresh read of that empty mark would classify it as bad and replay. Both the expected pair and the Lua comparison collapse absence to the empty string. The normal writer creates neither empty value, so this requires another writer or damaged state. Encode presence separately for each key and compare it before comparing bytes.

### 2. An inherited stack formatter can still supply frames

`util/safe_error.js:44–81`

In an isolated Node process, remove the own `Error.prepareStackTrace` property and define a formatter on `Function.prototype` that returns a fabricated Node-style frame. Calling `safe_error({}, "op")` retained that frame. The descriptor check sees no own hook, while V8 resolves the inherited one. Separately, deleting `Error.stackTraceLimit` before the call left a new own limit of 12 afterwards.

Shadow an inherited formatter with an own undefined value during capture, or return only the header. Restore absence as well as existing descriptors. I found no such inherited hook in the reviewed application.

### 3. The anchor-only API throws on a valid reset without a time

`data_acquisition/Philips_MRI_Monitor.js:111–138,227–235`

Put a nonempty token with no time in the line key, an invalid string in the mark key and leave the file empty. One capture creates a valid reset for that token. Calling `get_redis_line(file)` then throws a TypeError indexing a null match. The job uses the two-argument form, which correctly returned a null anchor. Return null explicitly in the anchor-only form when there is no match.

### 4. Raw EVAL records the script as a Redis key

`util/dry_run.js:149–165,174–183`

Use the guarded client's `sendCommand` with EVAL, a script containing a unique marker and a key count of zero. The marker reached the trace because `recordRedis` treats the first argument as a key. No command was sent. The current monitor calls `eval` directly, so this affects only the generic command path. Route raw EVAL through the same length-only recorder or refuse that form.

## Round 6 disposition

| Round 6 | Status and reason |
|---|---|
| P1-1 | **Closed** for the parameterized monitor insert. Its JSON values no longer appear in the trace. Preformatted bulk SQL is a separate disclosure above. |
| P2-1 | **Closed**. An open first line and a file with no matches are omitted from the insert and cannot block a valid sibling. |
| P2-2 | **Still open**. The immediate failed-mark replay is correct, but a zero-row or unsuccessful replay can leave the rejected position usable after regrowth. |
| P2-3 | **Closed** for the late idle writer. One read and a conditional pair write preserve a newer ordinary checkpoint. Missing versus empty is a separate edge above. |
| P2-4 | **Still open**. Exact matching fixes the original append-only case. A missing legacy line and failed idle checkpoint can still lose a later same-time append. |
| P2-5 | **Closed**. The script issues one MSET after comparing both keys. The former mixed two-command result is gone. |
| P2-6 | **Closed** for rejected aggregate writes. All 12 rejection probes stopped both checkpoints and exposed no marker. Zero affected rows and final completion failure are separate cases above. |
| P3-1 | **Closed** for own accessor and frozen hooks. The descriptor tests pass. Inherited hooks are covered separately above. |

## Checks and limits

All 95 tests in 14 targeted files passed, including the eight changed suites. Fixture and trace writes used in-memory storage. The sanitizer suite passed separately with its isolated Node children. Additional probes exercised the real reader, parser, job, aggregation helpers and SQL formatter with synthetic inputs and stubbed I/O. Rejections covered initial and secondary insert and update paths for maximum, minimum and Boolean aggregation.

The monitor's guarded `mGet` passed reads through and `eval(script, options)` recorded lengths without sending the script or exposing the argument marker.

Reviewed the saved local Redis check. No live Redis, database, production or collector access. No schema or deployment changes. `git diff --check 1d4fb56..DEV` passed.
