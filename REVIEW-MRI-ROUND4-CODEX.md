# Philips MRI round 4 review

**Request changes before deployment.** A routine monitor read failure exposes the cached record. The sweep can miss an old group indefinitely at the documented daily cadence. Verification can also return clean with an extra stored fact.

Reviewed Philips `44b7bb1..DEV` through `f6d7a2e`. The required fixes commit is `ba13236`. Extract paths below are relative to `insight/philips_mri/`. Examples use synthetic inputs.

## P1

### 1. A failed delta command exposes the complete monitor line

`jobs/Philips/MRI/insert_jsonb_data.js:70–87`, `data_acquisition/Philips_MRI_Monitor.js:183–187,229–239`, `read/exec-monitor_delta.js:9–19`

Cache a valid timestamp followed by a marker, then remove the file between the existence check and the delta read. I ran the real script against a missing synthetic path. It exited 2. Node included the third argument in the command error, and I recovered the marker from **both console output and the real logger's serialized error**. The shell's use of `ENVIRON` starts after Node has already passed the whole line in argv.

Keep the line out of argv. Pass it privately to the reader or compare in process. Sanitize the exception before either output and exercise exit 2 through the actual caller with a nonempty cached line. The existing failure test omits the third argument.

## P2

### 1. The error header still accepts arbitrary text and can throw during handling

`util/safe_error.js:35–46`, `redis/philips_monitoring.js:29–32,45–49`

An object with name `PROBEWORD` and code `EPROBEWORD` puts both strings into the generated stack. A getter returning `Error` twice and a punctuation-bearing marker on its third read bypassed even the shape check. A Proxy throwing on property access made the sanitizer itself throw. The Redis helper then rejects instead of returning its failure sentinel, even though its finally block still runs.

The original fabricated frame is blocked. Operation strings also pass through by shape, but the callers I traced supply fixed operations or fixed step names. Use a constant error class or a reviewed set, read any retained code once under a guard, and fall back to a fixed header if inspection fails.

### 2. A pipe in a system ID can hide an extra fact

`verify.js:143–159,190–204`, `verify_magnet.js:36–47`, `vocab.js:34–39`, `cli.js:126–131`

Give an empty source window one extra stored `pmr.scan` fact with system ID `S|X|pmr.error`, day December 1 and empty dimension. The third field of the joined key is a severity metric. The cell check skips it, and the SQL severity check filters on the actual scan metric. I got **zero cells compared, one unverified family fact and a clean report**. Using `S|X|constructor` instead caused a TypeError because the vocabulary lookup accepts inherited properties.

I also obtained zero magnet differences for two distinct tuples. Use system `S|2026-12-01`, day December 2, dimension `other`, value 1 on one side and system `S`, day December 1, dimension `2026-12-02|other`, value 1 on the other. Both serialize to the same key.

Use structured tuple keys throughout, as severity membership now does. Classify by the actual metric and check own properties of the dimension map. Redact only when formatting output.

### 3. CLI output still has paths around the system ID check

`cli.js:75,143,153,235,258–260`, `load.js:385–398`, `derive.js:108,177–182`

Use `--system PROBEWORD` with `verify` over an empty day. I recovered the marker from `range.system`. Separately, give the sweep a missing source group at ID 11 with the same system ID and watermark 500. I recovered it from `differ[0].system_id` without supplying a CLI filter. Apply returns that plan too. Derive apply also returns raw IDs in daily statistics.

The SME prefix and five digits are reasonable for the agreed printable format, though they do not prove fleet membership. Apply the shared rule to output copies of the range, reconciliation and derive results. Keep original IDs for queries and repairs.

### 4. A daily sweep never catches its moving endpoint

`load.js:351–386,411–413`, plan §§9.2 and 9.9

Start December 29 at noon UTC. Immediately after the first sweep, make a July 1 group at ID 100 visible below watermark 500. Run a successful continuous reconcile every 24 hours as §9.2 describes. Each run advances both the cursor and the window start by one day. In 1,000 simulated runs July 1 was visited only once. The cursor never wrapped. The late group stays missing.

At half-hourly successful reconciles the first wrap took 183 runs, about 3.8 days. One day per run is reasonable for that cadence if this repair delay is acceptable. A half-hourly stage alone does not specify how often it reconciles. Pin the endpoint for each pass or size the sweep to outpace elapsed days, and test with advancing time. Monitor completed passes.

The continuous query passes a null system filter. The stated index leads with `system_id`, so the date condition alone does not define a narrow contiguous range in that index. Check the actual partition plan and elapsed time before increasing the slice. I did not measure production query cost.

### 5. Magnet replay commits facts before recording their count

`magnet.js:150–199`, `load.js:241–255`

Begin with an all-skip source at watermark 2 and `facts_total = 0`. Make eligible ID 1 visible. Commit the replay transaction, then fail the first forward query. On retry the fact already exists and contributes zero inserts. I reproduced this with **both replay modes**. The stored total remained zero after success. Simulating an empty table of the same generation then yielded no stale warning.

Persist the cumulative count in each replay transaction with the unchanged watermark. Preserve the prior successful replay time until the entire replay finishes. Forward batches already write their counts atomically.

### 6. A running backfill can stamp old progress with a new generation

`load.js:263–273,281–285,458–487`, `cli.js:246–250`

Consider a two-day backfill with one group per day. Let July 1 finish, pause the writer between transactions, roll 013 down and back up, then resume July 2. The writer still holds July 1 progress in memory. Its next checkpoint computes the **new** OIDs and records both days as covered. July 2 supplies a capture, so the next preflight accepts the row even though July 1 disappeared.

This is a code-path analysis of concurrent DDL. The migration runner and MRI writer take different advisory locks. All reviewed apply entry points, including derive, do preflight before writing. I found no ordinary path that re-stamps a previously restored checkpoint before that check. Reuse of all four OIDs during a normal same-database reapply is a much smaller concern than the gap between transactions.

Serialize schema changes against the writer or pin the preflight generation and abort each transaction on mismatch, including error-checkpoint writes. A rollback procedure that stops and drains writers would also exclude this interleaving.

### 7. Full-line matching can still skip a distinct reading

`read/sh/get_monitor_delta.sh:20–29`, `read/exec-tail-last-line.js:11`

Cache value 1 at time T. Append values 2 and 1 at T, then 3 at T+1. The real script returned only 3. Folding the identical repeat was accepted, but the distinct intervening 2 was lost too.

Cutover has a second ambiguity. Let the old tail end in spaces after value 1. The old helper trims it. Append 2 at T and 3 at T+1. With no exact match, the timestamp fallback returned only 3, the same boundary as the old reader. If an earlier unpadded 1 exists, the exact match can instead select that earlier occurrence and replay already stored rows. A blank or undated old tail, or a missing timestamp after rotation, still triggers a whole-file read.

Persist a position or enough neighboring context to identify the consumed occurrence. Treat ambiguous legacy matches explicitly. The ordinary 1 then 2 at T case now works.

### 8. The history caller treats a Redis failure as an empty cache

`jobs/Philips/MRI/index.js:97–108`, `jobs/Philips/MRI/rmmu_history.js:45–53,78–81`, `data_acquisition/Philips_MRI_Rmmu.js:89–97,157–177`

Configure the legacy `rmmu` directory with files A and B, previously processed through B. Reject Redis connection. The helper returns undefined. The history job immediately selects files using `indexOf(undefined) + 1`, which starts at zero. With the actual history caller and stubbed storage I observed both names selected and a read of A. This path is outside v1 extraction but still dispatched when configured.

Stop history on undefined before selecting files. The monitor job skips the affected file and the three newer RMMU paths stop correctly.

## P3

### 1. Some Redis diagnostics still include the value or raw error

`redis/philips_monitoring.js:53–62`, `data_acquisition/Philips_MRI_Rmmu.js:119–151`, `redis/index.js:15`

Use a marker as the RMMU filename and reject SET. I found the marker in two notes. Here the filename is the Redis value. The key uses the system and file type. Separately, making a stub client emit an error carrying a marker before rejecting connection exposed it on the console through the shared listener. The helper's sanitized event did not contain it. Omit raw cache values from these notes and sanitize the listener's output.

### 2. A capture failure leaves the process-wide stack limit changed

`util/safe_error.js:20–27`

Set the limit to 4 and stub `Error.captureStackTrace` to throw. The sanitizer propagated the exception and left the limit at 12. Restore it in finally and return a header-only error if frame capture fails.

## Round 3 disposition

| Finding | Status and evidence |
|---|---|
| P1-1 Monitor cache write | **Closed for SET.** The helper logs length and tolerates failed cleanup. The new delta command discloses the same value on read failure, covered in P1-1 above. |
| P1-2 Fabricated frame | **Closed.** The supplied stack is ignored. Header inspection and capture cleanup remain separate findings. |
| P2-1 Report IDs | **Still open.** The original verification samples redact both probes, but range and reconciliation output bypass the rule. |
| P2-2 Late groups | **Still open.** The sweep repairs old groups at half-hourly cadence but can fail to wrap at daily cadence. |
| P2-3 Zero-output runs | **Closed.** Valid zero counts pass and subsequent work proceeds. Replay accounting and concurrent replacement are separate findings. |
| P2-4 RMMU size change | **Closed.** Both sizes must equal the byte count. Device, inode and mtime must agree. The accepted long stall remains. |
| P2-5 Shared timestamp | **Still open.** A single distinct append survives, but another identical occurrence can hide intervening distinct readings. |
| P3-1 Invalid zone | **Closed.** The real logger keeps the zone event and accepts a null error. I found no caller depending on the TypeError. |
| P3-2 Resumed day | **Closed.** Batch progress carries the cumulative count through interruption and unchanged resume. |

## Checks and limits

- **137 tests passed in 13 targeted files**, including all changed suites. Two suites used in-memory fixtures and a pipe into the real shell script. The diff passed whitespace checks.
- The saved PG14 run showed four matching generation stamps at its first check, five restored checkpoints refused, one late group repaired, and both zero-output cases followed by successful work. Extract and backfill promote batch counts only after commit. Reconcile re-reads add to the extract count, handover carries the prior extract count, and ordinary error writes preserve committed counts.
- With a fixed endpoint the sweep covers the partial final day and wraps. Garbage, early and past-window cursors reset. A date-shaped invalid cursor such as September 31 normalizes to October 1. Validate calendar components if corrupted cursors must always restart from July 1.
- I used offline probes and saved evidence. I did not connect to a database or Redis, run migrations, access collector files or measure production performance.
