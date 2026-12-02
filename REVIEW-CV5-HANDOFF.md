# Review handoff: CV-5, the Philips CV insight stage and its PHILIPS_CV hook (design and code, one round)

**Repo:** `/home/matt-teixeira/hep3/hhm_rpp_philips`, **branch `cv5`** (local; not on DEV). **Under review:** the
commit whose message starts with "CV-5" (`git log --oneline -3`; if HEAD's message doesn't start with "CV-5", say so
and stop); diff against its parent. Write your findings to **`REVIEW-CV5-CODEX.md`** in this repo. Edit nothing
else. No commit.

## What to check

The design (plan §10, Q47–Q58 AGREED 2026-12-02) and the build (§10.12). Please don't re-open the agreed answers
unless the code shows they can't hold. CV-2 / CV-3 are reviewed and closed (§8.12, §9.6): out of scope except
what this commit changes in `load.js`, `derive.js`, `cli.js`.

1. **Ingest isolation** (root `index.js`, `insight/philips_cv/index.js`): off (any value but exactly `true`) loads
   nothing beyond the caller and changes no ingest call; `DRY_RUN` (any value `util/dry_run.isDryRun` accepts)
   never runs the stage; no outcome of the stage (failure, deadline, lock skip, throwing logger, failed require)
   can throw into `onBoot`, skip `dbInsertLogEvents` / `writeLogEvents` / `process.exit()`, or leave a handle,
   pool or unhandled rejection. Compare with the GE hook blocks (`hhm_rpp_ge/index.js`) and MRI-5 §11.9.
2. **Locks** (`stage.js` `run_stage`, `rehearse_stage`; `load.js` `with_locks`): the second lock on the same
   connection, same order as the CLI, released on every path the connection survives; the re-entrancy note
   (§10.3); the rehearsal's session locks around an always-rolled-back transaction.
3. **The extract core split** (`load.js` `extract_step` / `run_apply`): is `run_apply` behaviourally unchanged?
   `final_watermark` (no candidate → top listed id): can it ever skip an unread row (interleaving, a one-system
   run, the override path)? `behind_groups` / `behind_rows`.
4. **Reconciliation** (`reconcile_step`, `run_reconcile`, the `philips_cv_reconcile` row; §10.5): due / done
   logic across UTC dates, a partial repair, a failure, the manual tool; one repair batch per stage run; can a
   late commit be missed for more than one UTC day?
5. **Completion** (Q52; `derive.js` `write_last_run`, `stage.js` `state_equal`): can `watermarks_equal` be true
   while work is owed (pending days, codes, a failed step), or false on a clean caught-up run?
6. **Rehearsal** (`rehearse_stage`): one REPEATABLE READ transaction, always rolled back; stop at the first
   failure without SQL in an aborted transaction; verify scoped to touched systems; the after-rollback check.
7. **PHI / logs** (§10.7): any route by which a source value (memo, description, ids, names, hosts, IPs,
   serials) reaches `util.app_run_logs` (via the wrapper's events / `err.stack`), `insight.job_state`
   (`stats.error`), or the CLI output.

## Read

- `PLAN-PHILIPS-CV-INSIGHTS.md` §10 (all), §9.2 (pending), §8.4 (batches, watermark, late commits).
- The commit's diff; `insight/philips_cv/stage.js`, `index.js`, `test/stage.test.js`; `insight/stage_wrapper.js`
  (vendored, byte-identical to `hhm_rpp_ge/insight/stage_wrapper.js`: review its use, not its code).
- `utils/logger/log.js` (what `addLogEvent` stores), `util/dry_run.js`.
- GE precedent: `hhm_rpp_ge/insight/mri/index.js`, `insight/mri/stage.js`, `insight/mri/test/stage.test.js`,
  `index.js` (hook blocks), `PLAN-MRI-INSIGHTS.md` §11–§12.
- Evidence: `~/philips_cv_evidence/cv12/cv5/` (`rehearse5.sh` → `rehearse5.log`, `stage_run.js`,
  `hook/hook_harness.js`, `hook/hook_compare.sh` → `hook/hook_compare.log`); prod reads behind §10.1:
  `~/philips_cv_evidence/sql/93`–`95` → `out/93`–`95`.

## You may run

- `node --test insight/philips_cv/test/` and `node --test processing/ jobs/` (no DB; Node 16).
- `~/philips_cv_evidence/cv12/cv5/hook/hook_compare.sh` (DB-free; it refuses to run next to a `.env`).

## Rules

- Read-only. **No database, Redis or device connection**, no `.env`, no `cli.js` run, no job run (the repo's
  `.env` points at prod). Don't run `rehearse5.sh` (it uses a local cluster you shouldn't need). If a prod
  number would settle a point, write the SQL in your review; don't run it.
- Don't open `~/philips_cv_evidence/src/`, `~/philips_cv_evidence/out/db_*.json`, or print rows of
  `cv12/cv2/sample_*` files.
- Findings as P1 / P2 / P3, each with file:line, a concrete failing input (synthetic) and the fix you'd propose.
  Say "none" for an empty level. Prefer the simpler design.
