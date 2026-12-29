# Review handoff, round 5: Philips MRI round-4 fixes

**Repo:** `/home/matt-teixeira/hep3/hhm_rpp_philips`, **branch `DEV`**. Under review: the commit "Philips MRI: Codex
round-4 fixes …" and the commit that adds this file; diff `f6d7a2e..DEV`. No `hhm_rpp_ge` change this round.

If `git log --oneline f6d7a2e..DEV` shows no "Codex round-4 fixes" commit, say so and stop. Write your findings to
**`/home/matt-teixeira/hep3/hhm_rpp_philips/REVIEW-MRI-ROUND5-CODEX.md`**: P1 / P2 / P3, each with a concrete failing
input, and for every round-4 finding one line: closed / still open (why). Edit nothing else. No commit. Read-only
against prod: no writes to the DB, Redis, `/home/prod` or the collector folders. Never print device-log message text,
patient data, hosts, IPs or serials (the GitHub remote is public, and so is your report).

## Context

Round 4 (`REVIEW-MRI-ROUND4-CODEX.md`: 1 P1, 8 P2, 2 P3) closed 6 of the 9 round-3 findings. This round covers the
round-4 fixes only. **Plan §9.10 maps each finding to its change**; §9.7 adds the generation pin. Two mechanisms are
new: the monitor reads by byte position (the shell delta reader is deleted), and the pinned generation for
checkpoint writes. Findings closed in rounds 3 and 4 are not in scope unless a round-4 change reopens them. Nothing
is deployed or applied; 013 is not on prod. If this round finds only P3s, they are fixed and the review is closed.

## What to check

1. **P1-1 / P2-7: monitor reads by position** (`data_acquisition/monitor_read.js`; `Philips_MRI_Monitor.js`
   `get_redis_line`, `get_monitor_delta`, `get_all_monitor_data`, `update_redis_monitor_line`;
   `redis/philips_monitoring.js` `getRedisLine(…, with_mark)`, `updateRedisLine(…, mark)`;
   `jobs/Philips/MRI/insert_jsonb_data.js`, `monitoring/type_1.js`).
   - Does anything from the cached line still reach a command, a note, an error or the console?
   - **The mark:** `<SME>.<file>.pos = {pos, h}`, with `h` the first 16 hex of the line's sha1. It is used only when
     `h` matches the cached line and the bytes before `pos` are that line (NULs and a trailing CR ignored, searched
     within 64 KiB). Can a mark point at the wrong occurrence and skip or re-read lines? Consider appends with repeats,
     a line still open at the read (no newline yet, then completed or grown), truncation, rotation, a rewrite in place,
     and a NUL or CR inside the cached line.
   - **Write order:** delete the mark, set the line, set the mark. A failed delete writes nothing; a failed mark write
     leaves none. Is there an order of partial failures that leaves a mark matching a newer line at an older position?
   - **No usable mark** (every prod value at deploy, or after a rollback to the old reader): the last line holding the
     cached time, the old reader's boundary, used once. Is that fallback ever worse than the old reader?
   - **Size:** a read takes the size once on the open file and reads up to it; the fallback and the whole-file read hold
     the file in memory (as `get_all_monitor_data` did). Any regression for a large file?
2. **P2-1 / P3-2: `util/safe_error.js`.** The class comes from a reviewed set and the code from Node's errno list or a
   SQLSTATE with a reviewed class. Each property is read once, inspection is guarded, and capture failures give a
   header-only error. Is any input still printed as text, or can the sanitizer throw?
3. **P2-2: tuple keys** (`insight/philips_mri/vocab.js` `cell_key`, `cell_parts`, `own`; `verify.js` `expected`,
   `stored`, `compare`; `load.js` `run_dry`; `magnet.js` `cells_of`; `verify_magnet.js` `to_map`, `safe_key`; `cli.js`
   `by_metric`). Numbers become text, so a SQL count row and the extract's value compare equal; null stays null. Can
   two distinct stored tuples still share a key, or one tuple get two (number vs text, null vs "")?
4. **P2-3: printed ids** (`vocab.js` `redact_out`, applied in `cli.js` `main`'s `print`). Every `system` and
   `system_id` field, and every `systems` entry, is redacted at any depth. Is any printed system id under another field
   name, or as an object key?
5. **P2-4: the sweep** (`load.js` `sweep_slice`, `sweep_state`, `reconcile_plan`, `reconcile_apply`). The pass end is
   pinned when a pass starts and held until the cursor reaches it, and completed passes are counted. Check: no state
   loops without progress, every day below the pinned end is visited once per pass, invalid states restart at 07-01,
   and the round-3 state (a cursor with no end) restarts cleanly. One day per slice stays; MRI-5 sets the cadence and
   measures the query (your index note is recorded there).
6. **P2-5: magnet replay accounting** (`magnet.js` `apply_source`, `replay_mark`). Each replay transaction writes
   `facts_total` with its rows and keeps the last run's watermark, start time, status and `full_replay_at`. Does
   keeping `last_run_started_at` keep the next window correct after a failed run? Is there still a commit whose count
   is not recorded?
7. **P2-6: the generation pin** (`load.js` `PIN`, `with_lock`, `preflight`, `write_job`, `STALE_GEN`). Under
   `with_lock` the apply preflight pins the generation, and `write_job` becomes `INSERT … SELECT … WHERE gen = pinned
   ON CONFLICT …` (pg-promise formats values client-side, so the literals reach PG as unknown-type and are coerced to the
   column types). Pinning is module state, cleared when the lock is released. Is there a writer path that checkpoints
   outside `with_lock`, or a state where the pin from one run leaks into another (the CLI runs one command per process;
   MRI-5's stage will run several)?
8. **P2-8 / P3-1** (`jobs/Philips/MRI/rmmu_history.js`; `data_acquisition/Philips_MRI_Rmmu.js` notes;
   `redis/index.js` listener).

## How it was checked

- **Tests:** all 37 test files pass. New: `util/__tests__/safe_error.test.js`, `jobs/Philips/MRI/__tests__/rmmu_history_cache.test.js`
  (the history stop and the Redis listener). `philips_mri_monitor_delta.test.js` was rewritten for the position reader:
  real files, including a randomised test (300 runs of appends: every line read exactly once, in order). Additions to
  `monitor_cache` (an end-to-end run with the real reader, the real parser and an in-memory Redis over appends that
  repeat the cached reading), `redis_monitor_helper` (mark order, mark failure, mark parsing) and the insight `load`,
  `verify`, `magnet` and `derive` tests (your probes: `S|X|pmr.error`, `constructor`, the two magnet tuples,
  `--system PROBEWORD` through `main`, the reconcile plan through `main`, daily runs with time advancing, the replay
  failure in both modes, the pin).
- **Mutations:** 42 of 43 caught (`~/philips_mri_evidence/mri2/review4/mutate.js`, `.out`). The one not caught is
  equivalent: the replay row's explicit `full_replay_at: prev_full`, which the current order already guarantees.
- **Local PG14** (`~/philips_mri_evidence/mri2/review4/pg/round4_apply.js` with `.out.json`; `CHECK=round4_apply.js
  ./run2.sh`): every round-2 and round-3 check repeats with the same result. New: **W**, the conditional write on real
  PG (insert, update, a mismatch writes nothing). **G**, your interleaving: a backfill paused after 07-01 while 013 is
  rolled back and re-applied. Unpinned, it reproduces your case; pinned, it stops and writes nothing. **H**, a replay
  that commits followed by a failed forward read: the count, start time and `full_replay_at` hold.

## Accepted edges and not done

- **Accepted:**
  - The first monitor read of each file after deploy keeps the old reader's boundary (no mark yet).
  - After a rollback to the old reader and a return, a stale mark is refused unless the newer cached line is textually
    identical (a repeated reading).
  - A file rewritten in place that keeps the cached line's bytes at the same position is taken as unchanged up to
    there.
  - From earlier rounds: an RMMU writer stalled for more than 10 minutes mid-file; `xmax = 0` as the insert test; the
    daily full magnet replay's cost and the sweep cadence are measured at MRI-5.
- **Not done:** logcurrent / STT file-replacement detection; magnet-verify of provenance; MRI-4 findings, MRI-5 stage,
  MRI-6 viewer; any prod apply.
