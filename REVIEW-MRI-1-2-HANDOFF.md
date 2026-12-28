# Review handoff: Philips MRI MRI-1b, MRI-1 (migration 013) and the MRI-2 logcurrent extract (one round)

**Repos:**
- `/home/matt-teixeira/hep3/hhm_rpp_philips`, **branch `DEV`**. Under review: commits `45c50e7`, `dea3ef0`, `b4a00b6`,
  `2732570`, `764cc4d`, and the plan commit that adds this file; diff `e444ddd..DEV`.
- `/home/matt-teixeira/hep3/hhm_rpp_ge`, **branch `dev`**, commit `67b2986` (migration 013); diff against `2b44d41`.

If `git log --oneline -1 764cc4d` (philips) or `git log --oneline -1 67b2986` (ge) doesn't show the message the plan
cites, say so and stop. Write your findings to
**`/home/matt-teixeira/hep3/hhm_rpp_philips/REVIEW-MRI-1-2-CODEX.md`**, as P1 / P2 / P3 with a concrete failing
input for each. Edit nothing else. No commit. Read-only against prod: no writes to the DB, Redis, `/home/prod` or the
collector folders, and never print device-log message text, patient data, hosts, IPs or serials (the GitHub remote is
public, and so is anything in your report).

## Context

Philips MRI insights follow the Philips CV method (`PLAN-PHILIPS-CV-INSIGHTS.md`), adapted to MRI's very large system
log (`log.philips_mri_logcurrent`, about 6 M rows/day, monthly partitions). The decisions Q1–Q25 are agreed
(`PLAN-PHILIPS-MRI-INSIGHTS.md` §3, `PLAN-PHILIPS-MRI-INSIGHTS-CODES.md` §11). Key ones: the dim is (subsystem,
family), never `code_1`/`code_2` (process/thread ids); rules run on the masked message, in memory only, and no message
text is stored (Q21); families seen at 2+ sites and a fixed subsystem list (anything else folds to `other`); RMMU and
STT content is deduped by a content hash in the extract, not by rewriting the parsers.

This round covers four pieces:
1. **MRI-1b ingest integrity** (plan §7): read-only proof that file = DB, plus three parser fixes.
2. **Q10**: NUL bytes in monitor lines (`45c50e7`).
3. **MRI-1 schema**: migration 013 (plan §8), rehearsed locally, not applied.
4. **MRI-2 logcurrent extract** (plan §9, `insight/philips_mri/`), dry-run on prod read-only. Not applied. The magnet
   extract (§9.3) and the backfill tool are not built yet.

## What to check

1. **RMMU per-file guard** (`jobs/Philips/MRI/rmmu_{short_cryogenic,long_cryogenic,magnet}.js`, `2732570`).
   - Each file runs in its own `try`. A file that cannot be *parsed* is logged and passed: the cache moves past it.
   - A file that cannot be *stored* stops the loop; the cache stays on the last stored file.
   - Is passing an unparseable file safe? Files are rolling windows, so the next file should repeat most of its
     records: can a record be lost for good?
   - Can `storing` be true when the error came from something other than the insert?
   - Does `data` or `mappedData` carry rows from one file into the next?
   - Does the move from `System.last_file_in_dir` to the per-file cache change behaviour for a normal capture (one
     new file)?
   - One system has been stuck since July on a 2025-05-07 file. After deploy, the next capture reads every later
     file in name order (Node's `readdir` sorts). Any risk in that catch-up (hundreds of files in one capture,
     run-log size)?
   - What happens when the cached name is no longer in the folder? `indexOf` returns −1, so the job re-reads
     everything; that is pre-existing, so flag it, don't block on it.
2. **Rotation read** (`data_acquisition/Philips_MRI_Logcurrent.js` `getFileData`, `2732570`).
   - The delta read now runs only when the file grew. Is the full-read branch right for null/0/negative?
   - Is a rotation that grows past the old size before the next capture (delta > 0, only the tail read) reachable
     at the 30-minute cadence? Pre-existing.
   - The STT job uses the same class: any STT-specific difference?
3. **Run-log PHI** (`util/row_ref.js`; `jobs/Philips/MRI/logcurrent.js`; `jobs/Philips/CV/{eventlog,lod_eventlog}.js`;
   `764cc4d`).
   - Notes now name a row by date, time, type and ids.
   - Find any remaining path by which logcurrent message text, or CV memo/description, reaches
     `util.app_run_logs`. Look at other notes, error objects, and pg-promise errors whose stack or message could
     quote row values.
   - The STT notes still carry the line: STT messages are magnet self-test text. Agree?
4. **Integrity method** (plan §7; `~/philips_mri_evidence/mri1b/integrity/`, README is the index).
   - Does each script compare what it claims: file records vs DB rows per device hour, both directions?
   - Are the content keys in §7.2 really lossless (no two contents per narrow key)?
   - Is STT's planned hash (every field except `message`) safe, given the narrow key has 0 conflicts in files?
   - Is `rmmu_history` rightly out of v1?
5. **NUL fix** (`data_acquisition/Philips_MRI_Monitor.js` `strip_nul`, `45c50e7`). It is applied to the Redis line,
   the tail line and the cached line. Any place a NUL still reaches the cache, the pointer match or a run log?
6. **Migration 013** (`hhm_rpp_ge/migrations/013_philips_mri_schema.sql`, `.down.sql`, `migrations/test/m013.test.js`;
   plan §8).
   - 43 objects, nothing outside `insight.philips_mri_*` except 16 `pmr.*` catalog rows and grants.
   - Do the CHECKs (metric list, value rule, magnet kind/value) match `insight/philips_mri/rules.js` REGISTRY exactly?
   - Facts partitions cover 2026-07..2028-12; the extract refuses rows outside (`PART_END`).
   - Is the unique key on facts right for idempotent re-runs?
   - Does the down restore the catalog exactly?
   - Do the pinned checksums for 001–012 match prod (`schema_migrations.checksum`/`down_checksum`)?
7. **Extract correctness** (`insight/philips_mri/{rules,mask,extract,load}.js`).
   - The mapping block in `rules.js` must be byte-identical to the evidence
     `~/philips_mri_evidence/mri2a/mapping.js` lines 10–99, and `mask.js` identical to `~/philips_mri_evidence/mri2a/mask.js` from `function light` down.
   - The SQL prefilter (`ROWS_SQL`: E/W/F rows plus I/S rows matching the needles) must never drop a row that
     `classify` would turn into a fact. `passes_prefilter` is the JS mirror: is it the same predicate?
   - Every E/W/F row must be a severity fact or one of the counted skip reasons: the identity in `verify.js`.
   - Gradient value parsing.
8. **Groups, batches, watermark** (`load.js`).
   - A capture group is a block of ids. Concurrent jobs interleave ids and some groups arrive in chunks.
   - Can `plan_batches` or `final_watermark` skip a late chunk, or count a group twice?
   - Reconcile covers the last 3 days: is that enough, given the job's capture lag?
   - Store: captures upsert, tallies delete+insert, facts `ON CONFLICT DO NOTHING`. Is a second `--apply` a no-op,
     and does a failure mid-batch leave nothing?
   - Lock, `MIN_SCHEMA_VERSION`, the catalog diff in preflight.
9. **Verify independence** (`verify.js`). It must use no `rules.js` or `mask.js` code, only its own SQL.
   - Does it compare every metric × dim the extract writes?
   - Would each check catch its own mutation?
10. **CLI** (`cli.js`). Dry run is read-only and rolled back. `--apply` asks for the database name, then `APPLY`.
    Can any default path write?
11. **Public repo hygiene.** Any real system id, site, serial, IP or message text in the diff, the tests or the plan?

## Read

- `PLAN-PHILIPS-MRI-INSIGHTS.md`: status lines, §1.3–§1.6, §3, §4, §7, §8, §9.
- `PLAN-PHILIPS-MRI-INSIGHTS-CODES.md` §0, §11 (the mapping and Q11–Q25).
- The diffs; then `insight/philips_mri/*.js` and `test/*.js`; the parser files and tests named above.
- CV precedent: `insight/philips_cv/{load,count,rules}.js` (watermark, batches, reconcile).

## Results already run (2026-12-28)

- **Tests, hhm_rpp_philips:** all 24 test files pass.
  - `insight/philips_mri/test/` 9 + 4 + 4
  - `data_acquisition/__tests__/` 3 (rotation) + 5 (NUL)
  - `jobs/Philips/MRI/__tests__/` 4 (RMMU) + 2 (run-log notes)
  - `jobs/Philips/CV/__tests__/` 13 + 9 + 7 + 3
  - CT 53; `insight/philips_cv/test/` 121
- **Mutations:** each new parser test fails with its fix removed (RMMU 4/4, rotation 1, notes 2, CV memo 1+1). Rules
  mutations: removing a needle fails rules test 8; changing the battery regex fails tests 1, 4 and 8.
- **Tests, hhm_rpp_ge:** all suites pass (insight 8, cv 4, mri 4, migrations 7, test 7).
- **Rehearsal** (`~/philips_mri_evidence/mri1/m013/rehearse.sh`, `.log`; local PG14 with stub source tables):
  - up, roundtrip, dry run and apply: +170 −0 ~0; protected objects unchanged;
  - 35/35 behaviour checks pass;
  - `down --to 12` restores the catalog.
- **Dry runs on prod**, read-only REPEATABLE READ, rolled back (`~/philips_mri_evidence/mri2/dry/`):
  - one cycle: 72/72 cells equal to the independent SQL; E/W/F 10,570 = 3,320 severity + 7,137 ignore +
    89 continuation + 24 dump;
  - two cycles: 24 groups, 606 k rows, 498/498 cells, identity 24/24;
  - full day 2026-12-27: 528 groups, 4.31 M rows, 149 s, 766/766 cells, identity 528/528, about 51 k facts.
- **Integrity** (plan §7.1): logcurrent 116/116 device hours equal on 13 systems; monitor 62,526 = 62,526; RMMU and
  STT equal except the stuck system and one truncated 2013 STT row.
