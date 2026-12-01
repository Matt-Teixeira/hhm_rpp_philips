# Review handoff: CV-2, the Philips CV insight extract (code review, one round)

**Repo:** `/home/matt-teixeira/hep3/hhm_rpp_philips`, branch `DEV`. **Under review:** the commit that adds
`insight/db.js` and `insight/philips_cv/` (its hash is in `git log --oneline -3`; if HEAD's message doesn't
start with "CV-2", say so and stop). Write your findings to **`REVIEW-CV2-CODEX.md`** in this repo. Edit
nothing else. No commit.

## What to check (narrowed: one round)

The build against its design. The design reviews are closed (§8.9, §8.10) and A1–A8 are AGREED (§8.11);
please don't re-open the agreed rules unless the code shows they can't hold. Check that the code does what
they say. Out of scope: the classifier block of `rules.js` (it is `cv2a/mapping.js` lines 22–280 verbatim;
a test checks the copy and all 261,857 CV-2a rows).

1. **Counting** (`count.js`, `identity.js`, `extract.js`) against plan §8.4 (Q36–Q38): stretches, views
   (whole / edge), the count formula, the five statuses and their precedence, memo reports (with A2),
   occurrences, history clipping. Arrival order and capture packaging must not change a count.
2. **Rebuild and batches** (`load.js`) against §8.4 "Rebuild per system-day", "Batches and watermark",
   "Late commits": the touched days (incl. a re-read group's old spans), frozen days, the fact diff (equal
   rows keep id), one transaction per batch, the watermark frontier (round 1 P2-4), the two advisory locks,
   reconcile, preflight (writer only, schema ≥ 10, catalog = registry: Q26).
3. **Independence of `verify.js`** (lists from the codes plan via `tools/build_verify_lists.js`): would it
   catch a JS counting or classification bug, or does it share one of the JS side's readings of §8.4?
   Known difference by construction: report order among equal-size outputs (counted as
   `multi_output_seconds`).
4. **PHI** (§8.6; the Codex 010 notes in §8.2): memo selected only for 10000012/13/15 on the Information
   path; description and message never stored; every dim checked (`rules.js` `DIMS`, `check_fact`); labels
   reviewed or generic; `exports.skipped` counts only. Any route by which text from the data could reach a
   table, a log line or the CLI output.
5. **A2, A4, A6** (§8.11): A2 requires a shared slot to join a report; A4 classifies normalised text; A6
   re-reads the metadata table each run with no cursor. Wrong or unsafe against §8?

## Read

- `PLAN-PHILIPS-CV-INSIGHTS.md` §8.1–§8.11 (§8.11 = this build), §3 Q5–Q11.
- `PLAN-PHILIPS-CV-INSIGHTS-CODES.md` §1–§6, §11 (the agreed mapping).
- `REVIEW-CV12-DESIGN-CODEX.md`, `REVIEW-CV12-DESIGN-CODEX-2.md`, `REVIEW-010-PHILIPS-CV-CODEX.md`.
- `insight/philips_cv/README.md` and every file in `insight/philips_cv/`; `insight/db.js`.
- Schema: `/home/matt-teixeira/hep3/hhm_rpp_ge/migrations/010_philips_cv_schema.sql`. GE precedents:
  `/home/matt-teixeira/hep3/hhm_rpp_ge/insight/mri/` (`load.js`, `verify.js`, `cli.js`).
- Evidence: `~/philips_cv_evidence/cv2a/mapping.js`, `~/philips_cv_evidence/sql/65_count_status.sql`
  (verify's first form), `~/philips_cv_evidence/cv12/cv2/` (rehearsal: `README.md`, `rehearse.sh`,
  `rehearse.log`, `01_dry_run.json`, `env.sh`, `stubs_cv2.sql`; the sample files hold masked rows only).

## You may run

- `node --test insight/philips_cv/test/` (no DB; Node 16). Synthetic inputs in memory are fine.

## Rules

- Read-only. **No database, Redis or device connection**, no `.env`, no `cli.js` run (the repo's `.env`
  points at prod). If a prod number would settle a point, write the SQL in your review; don't run it.
- Don't open `~/philips_cv_evidence/src/` or `~/philips_cv_evidence/out/db_*.json` (PHI). Don't print
  rows of `cv12/cv2/sample_*` files.
- Findings as P1 / P2 / P3, each with file:line, a concrete failing input (synthetic) and the fix you'd
  propose. Say "none" for an empty level. Prefer the simpler design.
