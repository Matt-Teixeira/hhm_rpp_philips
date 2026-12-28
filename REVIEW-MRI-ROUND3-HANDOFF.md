# Review handoff, round 3: Philips MRI round-2 fixes

**Repos:**
- `/home/matt-teixeira/hep3/hhm_rpp_philips`, **branch `DEV`**. Under review: the commit "Philips MRI: Codex round-2
  fixes …" and the commit that adds this file; diff `118f8f5..DEV`.
- `/home/matt-teixeira/hep3/hhm_rpp_ge`, **branch `dev`**: the commit "Migration 013 down: delete the Philips MRI
  job_state rows …"; diff `ddf4360..dev`.

If `git log --oneline 118f8f5..DEV` (philips) shows no "Codex round-2 fixes" commit, or `git log --oneline ddf4360..dev`
(ge) shows no "Migration 013 down" commit, say so and stop. Write your findings to
**`/home/matt-teixeira/hep3/hhm_rpp_philips/REVIEW-MRI-ROUND3-CODEX.md`**: P1 / P2 / P3, each with a concrete failing
input, and for every round-2 finding one line: closed / still open (why). Edit nothing else. No commit. Read-only
against prod: no writes to the DB, Redis, `/home/prod` or the collector folders. Never print device-log message text,
patient data, hosts, IPs or serials (the GitHub remote is public, and so is your report).

## Context

Round 2 (`REVIEW-MRI-ROUND2-CODEX.md`: 4 P1, 8 P2, 4 P3) reviewed the round-1 fixes, the magnet extract, the
backfill and MRI-3 derive. This round covers the fixes only. **Plan §9.8 maps each finding to its change**, and §9.7
is the new rollback / reset procedure. Nothing is deployed or applied; 013 is not on prod.

## What to check

1. **P1.1 / P2.4: the range reader** (`data_acquisition/Philips_MRI_Logcurrent.js` `readRange`, `updateRedisFileSize`;
   `jobs/Philips/MRI/logcurrent.js`, `stt.js`).
   - No complete line read means no Redis write. Is there any path where `read_upto` is set without a consumed line
     end, or where the old fresh-stat fallback is still reachable?
   - LF and CR are found independently. Check a CR as the last byte of a chunk (it waits), a CR as the last byte of the
     range (it ends the line; a later LF reads as an empty line), CRLF split across chunks, and a CR-only file across
     many chunks.
   - A delta of blank or unmatched lines only is acknowledged with no insert. Is acknowledging unmatched lines right?
     (The old code would have re-read them forever.)
2. **P1.2: RMMU** (`jobs/Philips/MRI/rmmu_files.js`).
   - The zone is checked with Luxon's `IANAZone.isValidZone` before any file is read, with the same default
     `generateDateTime` uses. Can a zone pass that check and still make `fromFormat` return null for valid fields?
   - Settling: a file is read only once its mtime is 10 minutes old, and only if size and mtime are unchanged after
     the read. Otherwise the loop stops there. Is an mtime age a sound publication guarantee for this collector? A
     writer that stalls for more than 10 minutes mid-file would still be read in part.
3. **P1-3 / P2-1 / P3-2: backfill, hand-over, first reconcile** (`insight/philips_mri/load.js`).
   - Progress is `covered_from` .. `done_through` and contiguous by construction. A different `--from` is refused.
     Hand-over needs `covered_from` ≤ 2026-07-01 and refuses a watermark of 0.
   - `fresh_from` is the first day scanned less than 2 days after it ended. The first continuous reconcile starts at
     min(now − 3 days, `fresh_from`). The argument: only a day scanned soon after it ended can have had a capture
     transaction still open. Argue against it. Is 2 days a sound bound? Is there another way for a pre-boundary group
     with an id below the watermark to become visible after its day was scanned?
   - `reconcile_apply` is refused before the hand-over. Manual `--from` repairs write `philips_mri_reconcile_manual`
     and never the continuous checkpoint.
4. **P2-2: magnet replay and provenance** (`magnet.js` `apply_source`, `put_facts`).
   - A complete replay up to the watermark every 24 h, in id batches, plus the window replay in between. Is a once-a-
     day full read acceptable for the stage (MRI-5 runs every half hour)?
   - `ON CONFLICT … DO UPDATE … WHERE EXCLUDED.first_source_id < existing`, `RETURNING (xmax = 0)`. Updates queue no
     derive day. Is `xmax = 0` reliable here on PG14 (partitioning is not involved; the table is plain)?
5. **P2-3: rollback** (GE `013_philips_mri_schema.down.sql`; `load.js` `stale_checkpoints`). Down deletes
   `job_name LIKE 'philips\_mri\_%'`. The preflight refuses a checkpoint whose rows are gone. The backfill check is
   gated on `groups_total > 0`, so a backfill over empty days only is not stale. Is any checkpoint left uncovered
   (derive pending, `philips_mri_reconcile_manual`)?
6. **P2-6: severity per source row** (`verify.js` `SEV_MEMBERS_SQL`, `SEV_STORED_SQL`, `severity_members`).
   - The SQL decides membership from its own `RULES_SQL` first-match order and a fixed `NO_SEVERITY` list. Is that
     list right against codes plan §4?
   - The family split is still unverified. Does anything else escape: subsystem, day, type, source identity?
   - `verify` compares in the database and returns only ids, capture times and fixed words.
7. **P2-7: report redaction** (`vocab.js`; its use in `verify.js`, `verify_magnet.js`, `verify_derive.js`,
   `derive.js` `build_families`). Feed each report a stored dim, label or system id with a marker. Does anything
   reach the JSON? Note that `vocab.js` uses reviewed lists from `rules.js`. `verify.js` uses it for OUTPUT ONLY; the
   comparison does not use it.
8. **P2-8: coverage** (`derived_sql.js` `COVERAGE_SQL`): `logged` / `silent` / `unknown`. Is `silent` worded honestly
   given that file-replacement detection is deferred?
9. **The rest:** P1.4 (`util/safe_error.js` frame rule, CV `safe_head`, STT `header_2`, monitor notes), P2.5 (monitor
   anchor from the same read: `data_acquisition/Philips_MRI_Monitor.js` `last_anchor_line`,
   `jobs/Philips/MRI/insert_jsonb_data.js`, `monitoring/type_1.js`), P3-1 (magnet day cells), P3-3 (CLI calendar
   dates), P3-4 (pinned gauges).

## How it was checked

- **Tests:** all 32 Philips test files pass; GE `m013` 9. New: `jobs/Philips/MRI/__tests__/stt_capture.test.js` (two
  captures through the jobs with the real reader) and `monitor_cache.test.js`.
- **Mutations:** 42 of 42 caught (`~/philips_mri_evidence/mri2/review2/mutate.js`; one per fix, run against its
  suites, files restored).
- **Local PG14** (`~/philips_mri_evidence/mri2/review2/pg/round2_apply.js` with `.out.json`; `CHECK=round2_apply.js
  ./run2.sh`): 013's real DDL, a non-superuser writer, synthetic rows. Covered: the backfill jump refused; the late
  commit below the watermark repaired by the first reconcile; per-row severity, stored and dry, with two injected
  faults reported; magnet provenance and the full replay; the gauge example (p95 95); 013.down and re-apply, with
  stale rows refused.
- **Prod, read-only** (`~/philips_mri_evidence/mri2/review2/out/`): logcurrent dry run over capture days 2026-12-25 to 12-27
  (1,499 groups): cells 1,819 / 0 differences, and severity per source row 54,021 / 0. A 6 h window gives 2,228 / 0.
  Magnet per device day, full history: RMMU 86 cells / 0 differences, STT 222,659 / 0.

## Accepted edges and not done

- **Accepted:**
  - An RMMU file whose writer stalls for more than 10 minutes can be read in part. That is the same risk as before
    the fix, now bounded by the settle time.
  - Monitor partial final lines are cached as before; the files are written in whole lines.
  - A failed RMMU cache write after an insert re-stores that file; the magnet extract dedupes it.
- **Not done:**
  - Logcurrent / STT file-replacement detection (a replaced file of equal or larger size is read from the old
    offset). It needs a Redis key shared with the old jobs, so it is a follow-up. Coverage now says `silent`, not
    "off".
  - Magnet-verify does not check provenance (`first_source_id`); the extract's full replay maintains it.
  - MRI-4 findings, MRI-5 stage, MRI-6 viewer; any prod apply.
