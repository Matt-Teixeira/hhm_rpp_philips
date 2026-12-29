# Review handoff, round 7: Philips MRI round-6 fixes

**Repo:** `/home/matt-teixeira/hep3/hhm_rpp_philips`, **branch `DEV`**. Under review: the commit "Philips MRI: Codex
round-6 fixes …" and the commits after it; diff `1d4fb56..DEV`. No `hhm_rpp_ge` change and no insight code change this
round.

If `git log --oneline 1d4fb56..DEV` shows no "Codex round-6 fixes" commit, say so and stop. Write your findings to
**`/home/matt-teixeira/hep3/hhm_rpp_philips/REVIEW-MRI-ROUND7-CODEX.md`**: P1 / P2 / P3, each with a concrete failing
input, and for every round-6 finding one line: closed / still open (why). Edit nothing else. No commit. Read-only
against prod: no writes to the DB, Redis, `/home/prod` or the collector folders. Never print device-log message text,
patient data, hosts, IPs or serials (the GitHub remote is public, and so is your report).

## Context

Round 6 (`REVIEW-MRI-ROUND6-CODEX.md`: 1 P1, 6 P2, 1 P3) closed 5 of the 9 round-5 findings. **Plan §9.12 maps each
finding to its change.** The monitor checkpoint now follows three rules:
1. A stored mark that does not hold, or is unparseable, or was written with another line, makes the next read replay
   the whole file.
2. Line and mark are written by one Lua script. It compares both keys with the raw pair the capture read (one `MGET`)
   and, if they still match, writes both with one `MSET`.
3. A cache with no mark (the old reader's) uses the first complete line equal to its own line, else the last line
   holding the time. The boundary it finds is stored even when nothing follows.

**Duplicates are accepted by design.** A replay or a re-read that stores a reading twice is not a finding. A reading
lost, read partly, or disclosed is. Findings closed in earlier rounds are out of scope unless a round-6 change reopens
them. Nothing is deployed. **If this round finds only P3s, they are fixed and the review is closed.**

## What to check

1. **The checkpoint** (`redis/philips_monitoring.js` `getRedisLine(…, true)`, `CAS`, `cas_monitor_line`;
   `data_acquisition/Philips_MRI_Monitor.js` `get_redis_line`, `update_redis_monitor_line`, `get_monitor_delta`'s idle
   checkpoint; `jobs/Philips/MRI/insert_jsonb_data.js` (`expect` carried); `monitoring/type_1.js`).
   - Can any interleaving of captures, the old reader, or a failure leave a pair that skips a reading on the next read?
   - Is `expect` (a missing key is "") ever ambiguous, for example a key that holds an empty string?
   - In node-redis 4, `eval(script, {keys, arguments})` and `mGet` are the calls used. Is the dry-run guard
     (`util/dry_run.js` `recordEval`) complete for them?
2. **The reader** (`data_acquisition/monitor_read.js`): the modes `mark`, `lost`, `line`, `anchor` and `whole`, and the
   reset mark `{pos: 0, start: 0}`.
   - Can a mark that holds point at the wrong copy of the line?
   - Can the legacy `line` or `anchor` boundary skip a reading?
   - Is the reset mark ever stored when it should not be, or left in place after rows are stored?
3. **The aggregate path** (`util/phil_mri_monitor_helpers.js`; `processing/phil_mri_monitor_data/initialUpdate/*`,
   `update_secondary_table/*`; `jobs/Philips/MRI/insert_display_data.js`). Helpers log `safe_error` and rethrow it;
   aggregators return false.
   - Does any value still reach a note, the console or a log?
   - Does any write failure still let the checkpoint or `process_success` move?
4. **Zero-row files** (`insert_jsonb_data.js`). They are left out of the insert and the checkpoints.
5. **The dry-run trace** (`util/dry_run.js` `shape`, `recordPg`, `recordRedis`, `recordEval`). Does any value reach the
   trace file?
6. **P3-1** (`util/safe_error.js` `call_site`). Descriptor checks, accessor refusal, frozen hooks and guarded restore.

## How it was checked

- **Tests:** all 41 test files pass. The reader, helper and job tests now run the real Redis helper over
  `jobs/Philips/MRI/__tests__/fake_redis.js`, an in-memory client with the script's semantics.
  - New: `monitor_aggregate.test.js`. It runs the real JSON insert, `initialUpdate` / `maxValue`, the helpers and the
    logger, and covers your P2-6 and P2-1 inputs, a zero-row file, and a checkpoint that is not written.
  - New: `monitor_dry_run.test.js`, the real job under `DRY_RUN=1`. The whole trace is checked.
  - `philips_mri_monitor_delta.test.js` covers each of your P2-2 to P2-4 sequences: X before a repeated line, the
    truncation then equal-width rows, the late idle writer, A then B at the same time, and the failed idle write.
  - `redis_monitor_helper.test.js` covers one `MGET`, the conditional write, and a write that is rejected.
  - `safe_error.test.js` covers accessor hooks and frozen hooks (in child processes).
- **Real Redis:** `~/philips_mri_evidence/mri2/review6/redis_cas.js` with `.out`, run against a throwaway local Redis 6
  through node-redis 4. It covers the first write, the read, a stale expectation, an interleaved late writer, a rollback
  write of the line alone, a wrong-type key, and the dry-run guard around a real client.
- **Mutations:** 22 of 25 caught by the suite (`review6/mutate.js`, `.out`).
  - The script's line comparison is caught by the real-Redis check.
  - Two mutations are equivalent; `mutate.out` explains why.

## Accepted edges and not done

- **Accepted:**
  - Duplicates from a replay (a failed mark, a rollback to the old reader and back) and from a checkpoint not written.
  - A reading with no LF yet waits.
  - A failed or missing mark reads the whole file into memory once.
  - Lua scripting on the Redis server.
  - From earlier rounds: an in-place rewrite that keeps the cached bytes at the same position is treated as unchanged.
- **Not done:**
  - file-replacement detection by file identity;
  - magnet-verify of provenance;
  - MRI-4, MRI-5 and MRI-6;
  - any prod apply.
