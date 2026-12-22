# Review handoff: CV-3, the Philips CV derive (design and code, one round)

**Repo:** `/home/matt-teixeira/hep3/hhm_rpp_philips`, branch `DEV`. **Under review:** the commit whose message
starts with "CV-3" (`git log --oneline -3`; if HEAD's message doesn't start with "CV-3", say so and stop). Write
your findings to **`REVIEW-CV3-CODEX.md`** in this repo. Edit nothing else. No commit.

## What to check

The design (plan §9, Q40–Q46 AGREED) and the build (§9.5). Please don't re-open the agreed answers unless the
code shows they can't hold. CV-2 (extract, counting) is reviewed and closed (§8.12): out of scope, except the
pending recording added to `load.js`.

1. **Pending protocol** (`pending.js`, `load.js` `process_batch` / `run_meta`, `derive.js`): is every fact
   change (insert, update, delete; `run_meta`'s inserts; a re-read group's old days; reconcile) recorded in
   the same transaction as the facts? Can a day be cleared without being rebuilt, or a failed codes rebuild
   lose `codes_pending`? Compare with `hhm_rpp_ge/insight/pending.js` and `insight/mri/derive.js`.
2. **Daily** (`derive.js` `DAILY_*`): `n`, `value_*`, `value_last` order (Q44), device day, the per-day
   delete + insert vs `--full`.
3. **Codes** (`derive.js` `build_codes`, `CODES_ROWS_SQL`): `n` = distinct events, systems, first / last,
   error_type ties, category / group (Q43, `code_categories.js` from `tools/build_code_categories.js`), labels
   (Q35: reviewed or `<group> code <key>`, never text from the data).
4. **Derived queries** (`derived_sql.js`): coverage (Q41: union of spans, adjacent seconds, midnight, gap days
   as `no_data`, `full` = 86,400 s), capabilities, inventory (`current`, biplane).
5. **Independence of `verify_derive.js`:** would A–D catch a bug in `derive.js` / `derived_sql.js`, or do they
   share a reading? (B takes the category map and labels from the same modules as derive: say if that is a
   real gap.)
6. **PHI:** any route by which text from the data reaches `philips_cv_daily`, `philips_cv_codes`, a log line
   or the CLI output.

## Read

- `PLAN-PHILIPS-CV-INSIGHTS.md` §9 (and §8.2 for the 010 tables, §8.4 for spans / days).
- `insight/philips_cv/README.md`, `pending.js`, `derive.js`, `derived_sql.js`, `verify_derive.js`,
  `code_categories.js`, `tools/build_code_categories.js`, `test/derive.test.js`, the `load.js` / `cli.js` diff
  of the commit.
- Schema: `/home/matt-teixeira/hep3/hhm_rpp_ge/migrations/010_philips_cv_schema.sql`. GE precedent:
  `hhm_rpp_ge/insight/pending.js`, `insight/mri/derive.js`, `derived_sql.js`, `verify_derive.js`,
  `PLAN-MRI-INSIGHTS.md` §8.
- Evidence: `~/philips_cv_evidence/cv12/cv3/` (`rehearse3.sh`, `rehearse3.log`, `README.md`).

## You may run

- `node --test insight/philips_cv/test/` (no DB; Node 16). Synthetic inputs in memory are fine.

## Rules

- Read-only. **No database, Redis or device connection**, no `.env`, no `cli.js` run (the repo's `.env`
  points at prod). If a prod number would settle a point, write the SQL in your review; don't run it.
- Don't open `~/philips_cv_evidence/src/`, `~/philips_cv_evidence/out/db_*.json`, or print rows of
  `cv12/cv2/sample_*` files.
- Findings as P1 / P2 / P3, each with file:line, a concrete failing input (synthetic) and the fix you'd
  propose. Say "none" for an empty level. Prefer the simpler design.
