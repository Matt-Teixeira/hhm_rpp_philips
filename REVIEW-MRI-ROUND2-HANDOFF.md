# Review handoff, round 2: Philips MRI round-1 fixes, magnet extract, backfill, MRI-3 derive

**Repos:**
- `/home/matt-teixeira/hep3/hhm_rpp_philips`, **branch `DEV`**. Under review: `0a47687`, `f374317`, `420b8b2`,
  `d71a0d3`, `fecee48` and the commit that adds this file; diff `a45a025..DEV`.
- `/home/matt-teixeira/hep3/hhm_rpp_ge`, **branch `dev`**, commit `ddf4360` (migration 013 STT CHECK); diff `67b2986..ddf4360`.

If `git log --oneline -1 fecee48` (philips) or `git log --oneline -1 ddf4360` (ge) doesn't show "Philips MRI MRI-3:
derive …" / "Migration 013: the STT self-test CHECK requires a value …", say so and stop. Write your findings to
**`/home/matt-teixeira/hep3/hhm_rpp_philips/REVIEW-MRI-ROUND2-CODEX.md`**: P1 / P2 / P3, each with a concrete
failing input, and for every round-1 finding one line: closed / still open (why). Edit nothing else. No commit.
Read-only against prod: no writes to the DB, Redis, `/home/prod` or the collector folders. Never print device-log
message text, patient data, hosts, IPs or serials (the GitHub remote is public, and so is your report).

## Context

Round 1 (`REVIEW-MRI-1-2-CODEX.md`: 2 P1, 13 P2, 5 P3) reviewed MRI-1b, migration 013 and the logcurrent extract.
This round covers the fixes, plus three pieces built since:
1. **Round-1 fixes** (`0a47687`, GE `ddf4360`, `d71a0d3`). Plan §9.6 maps each finding to its change; §7.1 is the
   P2-11 rework (per-key multisets).
2. **Magnet extract** (`f374317`, plan §9.3): RMMU magnet events and STT self-tests, content-hashed into
   `insight.philips_mri_magnet_facts`.
3. **Backfill and watermark hand-over** (`420b8b2`, plan §9.4).
4. **MRI-3 derive** (`fecee48`, plan §10): daily, families, pending days, read-only coverage / capabilities /
   inventory.

Nothing is deployed or applied. 013 is not on prod, so the derive and the apply paths have only run on local PG14.

## What to check

1. **Round-1 closure.** For each finding, rerun your failing input against the new code. Points to look at:
   - P1-1: the shared `jobs/Philips/MRI/rmmu_files.js` loop. Can an operational failure still advance the cache?
     Is a "confirmed bad input" pass ever reached by a transient read error?
   - P1-2: `util/row_ref.js`, `util/safe_error.js`. Can any note or error path still carry row text?
   - P2-1: SQL `translate(message, '"“”«»', '') ILIKE ANY` and JS `prefilter_text`. Do they agree on every input the
     mask can produce?
   - P2-4: `verify.js` `RULES_SQL`. Is it really independent of `rules.js`, or a transliteration that would share a
     bug? What does `unverified` leave out?
   - P3-1: `data_acquisition/Philips_MRI_Logcurrent.js` `readRange`, now an async generator that streams
     `[start, end)`. It handles CRLF, LF and bare CR, keeps complete lines only, and stores `start + consumed`.
     Check: a CRLF split across chunks, a file truncated during the read, a final line with no newline.
2. **Magnet extract** (`insight/philips_mri/magnet.js`, `verify_magnet.js`, `stt_keys.js`).
   - RMMU: event codes 01–11 only (12–14 are value records, skipped). The name must match the code; the device time
     is validated. Hash = [system, year…hs as ints, event, data, descr]. Can two distinct events share a hash, or
     one event get two?
   - STT: hash over every field except `message`, with numeric values normalised (`num_text`). A truncated re-read
     differs only in `message`. Is that the right identity?
   - Watermark per batch, plus the replay of rows captured since one day before the last successful run, read by
     `id <= W`. Can a late commit still be missed?
   - Is `verify_magnet.js` independent: DISTINCT over content columns, and its own time validation?
3. **Backfill and hand-over** (`load.js` `backfill`, `start_watermark_plan`, `set_start_watermark`; `cli.js`).
   - UTC capture days, resumable from `job_state` `philips_mri_backfill`. A failed day is redone, and its stored
     groups are skipped as unchanged.
   - Hand-over: `W` = the first id captured at or after `--to`, minus 1. It is refused while the extract has a
     watermark, or while the backfill is not done through the day before `--to`.
   - Argue it both ways. Can a group captured before `--to` be left unread (a late commit with an id below `W`
     after the backfill passed its day)? Is that the reconcile's job, as §9.4 says, and does the reconcile window
     reach it?
4. **MRI-3 derive** (`derive.js`, `pending.js`, `verify_derive.js`, `derived_sql.js`).
   - **Pending completeness.** Every write that changes daily inputs must record its days in the same
     transaction: `put_group` (extract, reconcile, backfill) and `put_facts` (magnet). Is any path missing? Check the
     days of a replaced tally that the new read no longer has, and facts that already exist (not pending, by
     design).
   - **Daily.** Disjoint metric keys across the three sources; `value_last` tie-breaks; p95 for the gauges only;
     the self-test `value_sum` = errors.
   - **Families.** Built from daily rather than facts, with labels from the reviewed map or the bare family. Can a
     family string itself carry row text? The family allow-list was generated from masked, cross-site-guarded
     templates (codes plan §10).
   - **Coverage.** §10.3 claims the gaps between capture spans are the device not logging, because logcurrent is
     read as contiguous deltas. Is that sound given the file-generation detection that is not done (below)?
   - **Verify independence.** Is `DAILY_EXPECTED_SQL` (window functions, separate percentile) independent enough
     from `daily_select`? Both use `percentile_cont`.
5. **Migration 013** (`ddf4360`): STT `value_num IS NOT NULL AND value_num IN (0, 1)`; the rehearsal checks NULL
   refused and 0 accepted.

## How it was checked

- **Tests:** `for f in insight/philips_mri/test/*.test.js; do node "$f"; done`. All 29 Philips test files pass;
  GE `m013` 8, `m012` 6.
- **Mutations** (each run against these suites, 0 missed in the end):
  - round-1 fixes 13 of 14 (the miss: removing the P2-4 unknown-label guard, harmless because the key still
    differs);
  - parser fixes: all;
  - magnet 9 of 9;
  - backfill 12 of 12;
  - derive 17 of 17 (one stub tightened after a first miss).
- **Prod, read-only** (`~/philips_mri_evidence/mri2/review1/dry/`):
  - logcurrent, capture day 2026-12-27: cells 781 / 0 differences; severity 1,454 / 0;
  - magnet, full history: RMMU 573,415 rows → 3,146 facts (43 cells, 0 differences); STT 488,591 rows → 247,183
    facts (481 cells, 0 differences).
  - `02_magnet_full_BUGGY_ORDER.*` is invalid. It ran before the `ORDER BY src.id` fix; prod ids happen to be
    equal-length, so its numbers match.
- **Local PG14** (`~/philips_mri_evidence/mri2/review1/pg/`, `run2.sh` with `CHECK=<script>`, each with an
  `.out.json`):
  - `check.js`: logcurrent edge rows, 0 differences;
  - `magnet_apply.js`: apply twice, then a late row replayed;
  - `backfill_apply.js`: the hand-over;
  - `derive_apply.js`: 013's real DDL and a non-superuser writer (rehearse, apply, re-read, `--full` fingerprint).
- **Integrity** (`~/philips_mri_evidence/mri1b/integrity2/README.md`): the P2-11 multisets. Plan §7.1 has the numbers.

## Accepted edges and not done

- **Accepted:**
  - A failed RMMU cache write after an insert re-stores that file (the magnet extract dedupes it).
  - Monitor last-occurrence anchor matching could skip a reading that has the same timestamp.
  - Rehearse asks for the APPLY confirmation even though it rolls back (as CV).
- **Not done:**
  - Logcurrent / STT file-generation detection: a file replaced by one of equal or larger size is read from the old
    offset. It needs a Redis key shared with the old jobs, so it is a follow-up.
  - MRI-4 findings, MRI-5 stage, MRI-6 viewer.
  - Any prod apply: 013, grants, backfill and derive are the owner's.
- **P3-5 decision:** system ids (SMExxxxx) and model names stay in the plans. They are internal ids with no site,
  serial or address.
