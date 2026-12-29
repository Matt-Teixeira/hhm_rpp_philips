# Review handoff, round 4: Philips MRI round-3 fixes

**Repo:** `/home/matt-teixeira/hep3/hhm_rpp_philips`, **branch `DEV`**. Under review: the commit "Philips MRI: Codex
round-3 fixes …" and the commit that adds this file; diff `44b7bb1..DEV`. No `hhm_rpp_ge` change this round.

If `git log --oneline 44b7bb1..DEV` shows no "Codex round-3 fixes" commit, say so and stop. Write your findings to
**`/home/matt-teixeira/hep3/hhm_rpp_philips/REVIEW-MRI-ROUND4-CODEX.md`**: P1 / P2 / P3, each with a concrete failing
input, and for every round-3 finding one line: closed / still open (why). Edit nothing else. No commit. Read-only
against prod: no writes to the DB, Redis, `/home/prod` or the collector folders. Never print device-log message text,
patient data, hosts, IPs or serials (the GitHub remote is public, and so is your report).

## Context

Round 3 (`REVIEW-MRI-ROUND3-CODEX.md`: 2 P1, 5 P2, 2 P3) closed 11 of the 16 round-2 findings. This round covers the
round-3 fixes only, and the new mechanisms they add. **Plan §9.9 maps each finding to its change**, and §9.7 now
describes the stale-checkpoint rule (schema generation). Round-2 findings closed in round 3 are not in scope unless
a round-3 change reopens them. Nothing is deployed or applied; 013 is not on prod.

## What to check

1. **P1-1: the Redis monitor helper** (`redis/philips_monitoring.js`; its callers `data_acquisition/Philips_MRI_Monitor.js`
   `get_redis_line`, `jobs/Philips/MRI/insert_jsonb_data.js`; `data_acquisition/Philips_MRI_Rmmu.js`).
   - No note carries a cached value; errors go through `util/safe_error`; the client closes in `finally`. Does any
     path still log a value, the command's arguments, or throw a second error?
   - A failed cache read is now `undefined` from all four helpers (connect failures used to throw). Check every
     caller: the monitor job skips that file; `rmmu_files.js` stops on `undefined`. Can `undefined` be read as "no
     cache" anywhere (which would re-read a whole file or folder)?
2. **P1-2: `util/safe_error.js`.** Frames now come from `Error.captureStackTrace` at the call site; nothing is read from
   the supplied error. Is there any input (name, code, op, a getter on the error object, a Proxy) that reaches the
   serialized stack as text? Is `Error.stackTraceLimit` restored on every path?
3. **P2-1: report ids** (`insight/philips_mri/vocab.js` `SYSTEM_ID`, `safe_capture`, `safe_source_id`; `verify.js`
   `severity_members`, `stored`; `verify_magnet.js` `safe_key`; `verify_derive.js` `same_rows`; `cli.js` `by_metric`).
   - Only `SME` + five digits is printed (all 23 systems; digits carry no text). Is that an acceptable reviewed rule?
   - Cell keys are still `system|day|metric|dim` strings. The comparison classifies a key by its third field; every
     printed field is validated on its own. Can a `|` in a stored system id hide a real difference (two different
     tuples, one key), or print anything unvalidated?
4. **P2-2: the reconcile sweep** (`insight/philips_mri/load.js` `sweep_slice`, `reconcile_plan`, `reconcile_apply`).
   - Each continuous reconcile also re-checks capture days [cursor, cursor + 1 day), the cursor walking from
     2026-07-01 up to the window's start and wrapping. Is every group below the window revisited once per pass,
     including at the wrap, with a cursor that is garbage, before the history start, or past the window?
   - With `SWEEP_DAYS = 1` a pass is about 180 runs. MRI-5 sets the cadence (the stage runs half-hourly, so about 4
     days). Is that bound acceptable, or should a slice be larger?
   - The slice query is the reconcile's own (`count(*)` per group over one capture day). Any reason it would not use
     the `(system_id, capture_datetime)` index range?
5. **P2-3 / P3-2: stale checkpoints** (`load.js` `GEN_SQL`, `write_job`, `stale_checkpoints`, `extract_step`,
   `backfill`, `set_start_watermark`; `magnet.js` `apply_source`).
   - `write_job` stamps `last_run_stats.gen` = the OIDs of `philips_mri_facts`, `_tallies`, `_captures` and
     `_magnet_facts` in the same statement. Preflight refuses a checkpoint row of another generation or none. Can a
     row from an older generation be re-stamped before preflight sees it (every apply path calls preflight first: check
     `cli.js`, `derive.js`)? Is OID reuse after a drop and re-create a practical risk?
   - Within a generation, `groups_total` (extract, backfill) and `facts_total` (magnet) count what was stored,
     cumulative, written in the same transaction as the rows. A positive count with empty tables is refused; zero
     claims nothing. Check the counts through: the reconcile's re-reads (they go through `extract_step` and add to
     the extract row), the hand-over (carries the row's count), a batch rolled back, an error-path write.
   - Your two round-3 cases now pass preflight (the all-skip RMMU batch, and the hand-over above an empty day).
     Is there a state the old test caught that the new one misses?
6. **P2-4: RMMU read check** (`jobs/Philips/MRI/rmmu_files.js`): first-stat size = bytes read = last-stat size, and
   mtime, inode and device unchanged.
7. **P2-5: monitor delta** (`read/sh/get_monitor_delta.sh`; `Philips_MRI_Monitor.js` `get_redis_line(file, true)`,
   `get_monitor_delta`).
   - The start is the last line equal to the cached line (NULs and a trailing CR ignored). Only when no line equals
     it, the last line holding the timestamp, as before. Values reach awk through `ENVIRON`. Can the fallback start
     a delta later than the old code would have? Can an equal line earlier in the file than the true one be chosen?
   - Prod's current cache values were written by the old jobs (`tail -1`). On cutover they either equal a file line
     or fall back to the timestamp. Is there a cutover case that reads the whole file?
8. **P3-1** (`rmmu_files.js` `log`, `utils/logger/log.js`): an E event without an error gets a fixed sanitised one; the
   shared logger stores a null error as null. The logger change affects every Philips job: any caller that relied
   on the TypeError?

## How it was checked

- **Tests:** all 35 Philips test files pass; GE migration tests pass. New: `jobs/Philips/MRI/__tests__/redis_monitor_helper.test.js`
  (the real helper and the real logger against a rejecting Redis stub), and additions to `stt_notes`, `monitor_cache`,
  `philips_mri_monitor_delta`, `rmmu_files`, and the insight `load`, `verify`, `magnet`, `derive` tests (your probes:
  the fictitious `node:` module, `PROBEWORD`, `S|probeword`, the same-timestamp reading, the emptied and the
  swapped RMMU file, the invalid zone through the real logger, the resumed backfill day, the all-skip RMMU batch).
- **Mutations:** 31 of 31 caught (`~/philips_mri_evidence/mri2/review3/mutate.js`). The round-2 set still catches 36;
  its other 6 target code round 3 replaced.
- **Local PG14** (`~/philips_mri_evidence/mri2/review3/pg/round3_apply.js` with `.out.json`; `CHECK=round3_apply.js
  ./run2.sh`): 013's real DDL, a non-superuser writer, synthetic rows. Every round-2 check repeats with the same
  result. New: the generation on every checkpoint row; the sweep repairing a late group older than every window;
  the old job rows restored verbatim after 013 re-applied, refused; the two zero-output states passing preflight,
  then later work going through.

## Accepted edges and not done

- **Accepted:**
  - An RMMU writer that stalls for more than 10 minutes mid-file can be read in part (round 2).
  - An identical monitor line repeated (same time, same value) reads as one.
  - `xmax = 0` as the insert test on the plain magnet table: kept by a regression test; recheck on a PG upgrade.
  - The daily full magnet replay's cost under the shared lock is measured at MRI-5.
- **Not done:** logcurrent / STT file-replacement detection; magnet-verify of provenance; MRI-4 findings, MRI-5 stage,
  MRI-6 viewer; any prod apply.
