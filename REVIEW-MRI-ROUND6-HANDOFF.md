# Review handoff, round 6: Philips MRI round-5 fixes

**Repo:** `/home/matt-teixeira/hep3/hhm_rpp_philips`, **branch `DEV`**. Under review: the commit "Philips MRI: Codex
round-5 fixes …" and the commits after it; diff `854aeba..DEV`. No `hhm_rpp_ge` change this round.

If `git log --oneline 854aeba..DEV` shows no "Codex round-5 fixes" commit, say so and stop. Write your findings to
**`/home/matt-teixeira/hep3/hhm_rpp_philips/REVIEW-MRI-ROUND6-CODEX.md`**: P1 / P2 / P3, each with a concrete failing
input, and for every round-5 finding one line: closed / still open (why). Edit nothing else. No commit. Read-only
against prod: no writes to the DB, Redis, `/home/prod` or the collector folders. Never print device-log message text,
patient data, hosts, IPs or serials (the GitHub remote is public, and so is your report).

## Context

Round 5 (`REVIEW-MRI-ROUND5-CODEX.md`: 1 P1, 6 P2, 2 P3) closed 9 of the 11 round-4 findings. This round covers the
round-5 fixes only. **Plan §9.11 maps each finding to its change.** The monitor reader was rewritten again; the header
of `data_acquisition/monitor_read.js` states its rules. Findings closed in earlier rounds are out of scope unless a
round-5 change reopens them. Nothing is deployed or applied. **This is meant to be the last round:** if it finds only
P3s, they are fixed and the review is closed.

## What to check

1. **P2-1 to P2-4: the monitor reader** (`data_acquisition/monitor_read.js`; `Philips_MRI_Monitor.js`
   `get_redis_line`, `get_monitor_delta`, `update_redis_monitor_line`; `redis/philips_monitoring.js` `updateRedisLine`,
   `set_monitor_mark`, `parse_mark`; `jobs/Philips/MRI/insert_jsonb_data.js`, `monitoring/type_1.js`).
   - **Complete lines only:** a read stops at the last LF, and the bytes after it wait. Is any reading still read twice,
     read partially, or never read? Consider CR and LF in separate writes, NUL padding after the last LF, and a file
     that never gets its last LF (one collector file of 1486 ends in NULs).
   - **The mark `{pos, start, h}`:** it holds only if bytes `[start, pos)` are a whole line (LF before `start` unless
     `start` is 0, LF at `pos − 1`) whose normalised text equals the cached line. Can a mark that holds point at the
     wrong occurrence?
   - **A failed mark** reads after the first complete line equal to the cached text, or the whole file. The time is used
     only when there is no mark at all. Can a failed mark still skip a distinct reading?
   - **The idle cutover:** with no mark, the old boundary line is returned as `verified` only when it is the cached line.
     An empty read then stores that mark alone, without changing the line key. Can that mark be stored against a line
     other than the cached one, for example under a concurrent writer of the same key?
   - **Atomic writes:** line and mark go in one `MULTI`, and a failed exec returns false. Is any partial state left,
     and does the next read after a failure lose a reading?
2. **P1-1: the insert failure** (`processing/phil_mri_monitor_data/bulk_jsonb_insert.js`, `insert_jsonb_data.js`;
   `util/dry_run.js` `recordRedis`, `dryMulti`). Does anything from a monitor line still reach the console, a log, a
   note or the dry-run trace? Does any path aggregate or advance the cache after a failed insert?
3. **P2-5: sweep validation** (`insight/philips_mri/load.js` `round_trips`, `valid_day`, `valid_ts`, `sweep_slice`).
   Can any stored pair throw, loop without progress, or resume a pass it should restart?
4. **P2-6: pending records** (`derive.js` `pending_records`, used in `run_derive`'s apply output). Is any system id
   still printed as an object key?
5. **P3-1 / P3-2** (`load.js` `with_lock`, `write_job`; `util/safe_error.js` `call_site`). The second lock scope is
   refused after releasing its own lock, and a write with no pinned generation under a scope throws. Can the sanitizer
   still throw or print hook output?

## How it was checked

- **Tests:** all 39 test files pass.
  - New: `jobs/Philips/MRI/__tests__/monitor_insert_failure.test.js` and `util/__tests__/dry_run_redis.test.js`.
    The insert-failure test uses the real reader, parser and insert helper, with a pg stub that rejects with a marker
    in `e.query`.
  - Rewritten: `philips_mri_monitor_delta.test.js` (16 tests, real files). It covers split CRLF, split digits, two CRs,
    a 70 KiB line, a replaced file, a mark inside a longer line, a line grown in place, truncation, the legacy unterminated
    tail, the idle cutover, mark validation, and a randomised test with split writes (300 runs).
  - Additions to `redis_monitor_helper`, `monitor_cache`, `load`, `derive` and `safe_error`. These cover one `MULTI`,
    a failed write leaving the store unchanged, the idle cutover then a failed write end to end, your invalid sweep
    pairs, nested lock refusal, the orphan `PROBEWORD` pending key through `run_derive` and `redact_out`, and a throwing
    `prepareStackTrace`.
- **Mutations:** 26 of 27 caught (`~/philips_mri_evidence/mri2/review5/mutate.js`, `.out`). The one not caught is
  equivalent: the insert helper's failure is seen through its null date, which the caller already checks.
- **Local PG14** (`~/philips_mri_evidence/mri2/review5/pg/round5_apply.js`): every round-4 section repeats with the
  same results.

## Accepted edges and not done

- **Accepted:**
  - A reading with no LF yet waits for the next run.
  - A failed or missing mark reads the whole file into memory once.
  - A replaced file that repeats the cached line before new readings re-reads them (duplicates, not loss).
  - The SQLSTATE check accepts any suffix within a reviewed class.
  - From earlier rounds:
    - the first read after deploy uses the old boundary;
    - an in-place rewrite that keeps the cached bytes at the same position is treated as unchanged;
    - an RMMU writer stalled for more than 10 minutes mid-file;
    - `xmax = 0` as the insert test;
    - the replay and sweep costs are measured at MRI-5.
- **Not done:**
  - file-replacement detection by file identity;
  - magnet-verify of provenance;
  - MRI-4 findings, MRI-5 stage and MRI-6 viewer;
  - any prod apply.
