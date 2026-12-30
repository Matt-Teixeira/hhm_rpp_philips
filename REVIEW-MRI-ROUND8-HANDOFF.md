# Review handoff, round 8: Philips MRI round-7 fixes

**Repo:** `/home/matt-teixeira/hep3/hhm_rpp_philips`, **branch `DEV`**. Under review: the commit "Philips MRI: Codex
round-7 fixes …" and the commits after it; diff `8dc6d1e..DEV`. No `hhm_rpp_ge` change and no insight code change.

If `git log --oneline 8dc6d1e..DEV` shows no "Codex round-7 fixes" commit, say so and stop. Write your findings to
**`/home/matt-teixeira/hep3/hhm_rpp_philips/REVIEW-MRI-ROUND8-CODEX.md`**: P1 / P2 / P3, each with a concrete failing
input, and for every round-7 finding one line: closed / still open (why). Edit nothing else. No commit. Read-only
against prod: no writes to the DB, Redis, `/home/prod` or the collector folders. Never print device-log message text,
patient data, hosts, IPs or serials (the GitHub remote is public, and so is your report).

## Context

Round 7 (`REVIEW-MRI-ROUND7-CODEX.md`: 1 P1, 4 P2, 4 P3) closed 6 of the 8 round-6 findings. **Plan §9.13 maps each
finding to its change.** The monitor checkpoint is now simpler:
- **The mark is the only boundary trusted.** It is `{pos, start, h}`, and `{0, 0}` means "from the start".
- **No mark** (the old reader's cache, at cutover): the read starts at the first complete line whose device time is at
  or after the cached line's time, and nothing is written until the rows are stored.
- **A mark that fails or cannot be used** is reset before anything is parsed, conditionally. If the reset is not
  written, the file is skipped this run.
- **Every checkpoint** is one Lua script: it compares both keys with the presence-encoded pair the capture read, then
  writes both with one `MSET`.
- **The aggregate helpers** scope their per-capture lookup and the completion update to the system, and every UPDATE
  must change a row. The JSON row is marked processed before the checkpoints.

**Scope, to close the review:**
- Report findings in code that round 7 changed, or that round 7 broke.
- Behaviour of the old display aggregation (`processing/phil_mri_monitor_data/*`) that predates this work and that round
  7 did not touch goes in a short "pre-existing, noted" list, not as findings.
- Duplicates are accepted by design. A reading lost, read partly, or disclosed is a finding.
- **If this round finds only P3s, they are fixed and the review is closed.**

## What to check

1. **The reader** (`data_acquisition/monitor_read.js` `read_monitor`, `time_key`, `not_before`, `from_time`).
   - Can the `since` start skip a reading that the old reader had not consumed?
   - Is `time_key` wrong for either device time form, and is mixing forms read rather than skipped?
2. **The reset** (`data_acquisition/Philips_MRI_Monitor.js` `get_monitor_delta`; `jobs/Philips/MRI/insert_jsonb_data.js`).
   - Is the reset written before any parse, and is its pair what the later checkpoint expects?
   - When the reset fails, is nothing read?
3. **The conditional write** (`redis/philips_monitoring.js` `CAS`, `enc`, `cas_monitor_line`, `getRedisLine`).
   - Does presence encoding hold for every reply node-redis 4 can give?
4. **The aggregate helpers** (`util/phil_mri_monitor_helpers.js` `update_one` and its callers;
   `jobs/Philips/MRI/monitoring/type_1.js` order).
   - Can a write fail, or change no row, while the checkpoint or `process_success` still moves?
   - Does the dry-run `DRY_RUN` result path still record and skip?
5. **The dry-run trace** (`util/dry_run.js` `recordPg`, `recordCommand`). Does any value reach the trace file? Does
   `tooling/parity_check.js` still get its header lines and system ids?
6. **`util/safe_error.js` `call_site`.** Inherited hooks, absent properties, and restore.

## How it was checked

- **Tests:** all 41 test files pass. Each of your round-7 inputs is a test:
  - **The reader:**
    - B, B, A, then a one-row header, then X, A, Y;
    - a reset that fails or is overtaken;
    - the rotated legacy file X, A, Y;
    - only X;
    - a provisional value completed (1 then 15);
    - both time forms.
  - **The helpers:** an empty versus an absent mark.
  - **The aggregate path:**
    - another system's row at the same capture;
    - an UPDATE that changes no row;
    - a failed `process_success`;
    - a file whose reset fails next to a good file.
  - **Dry run:** a real `pgp.helpers.insert` statement, and a raw `sendCommand` EVAL.
  - **`safe_error`:** an inherited formatter and a deleted limit, each in a child process.
- **Real Redis:** `~/philips_mri_evidence/mri2/review7/redis_cas.js` with `.out`, run against a throwaway local Redis 6
  through node-redis 4. It adds empty versus absent to the round-6 cases.
- **Mutations:** 22 of 22 caught (`review7/mutate.js`, `.out`).

## Accepted edges and not done

- **Accepted:**
  - The cutover re-reads each file's last reading.
  - A failed or unusable mark replays the whole file.
  - A file whose mark cannot be reset waits for the next run.
  - A non-string key under the mark name makes checkpoints fail (logged) until it is removed.
  - Older-time readings placed before the cached time in a replaced file are not read (the device writes in time
    order).
  - A reading with no LF yet waits.
  - Lua scripting on the Redis server.
- **Not done:**
  - file-replacement detection by file identity;
  - magnet-verify of provenance;
  - MRI-4, MRI-5 and MRI-6;
  - any prod apply.
