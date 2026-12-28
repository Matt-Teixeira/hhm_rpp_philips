# Review handoff: CV-6b, findings on the Philips CV Insights viewer (one round)

**Repo:** `/home/matt-teixeira/hep3/reports` (the `sme_reports` package), **branch `DEV`**. **Under review:** commit
`50be72f` ("Philips CV viewer CV-6b: …"); diff against its parent `1e27f6d`. If `git log --oneline -1 50be72f`
doesn't show that message, say so and stop. Write your findings to
**`/home/matt-teixeira/hep3/hhm_rpp_philips/REVIEW-CV6B-CODEX.md`**. Edit nothing else. No commit.

## Context

The Philips CV findings (CV-4) have been on prod since 2026-12-22 and closed on 12-28 (plan §12.9): 8 rules, rows in
`insight.findings` with `source = 'philips_cv'`, read through `api.philips_cv_findings_v` (hhm_rpp_ge migration
012). The internal viewer (CV-6, `1e27f6d`, reviewed and closed in plan §11.8–§11.9) had no findings. CV-6b adds
them as agreed in **Q86** (plan §12.5):
- an open-findings column in the fleet view, and ordering by it (most attention first, GE CV's order) instead of
  errors per covered day;
- a findings section per system: the cards, open first, with the first data day and `data_through`;
- the findings as bands on the day axis (GE CV's chart);
- a "same day at this site" mark: another system at the same site (`public.systems.site_id`) has the same
  finding key **opened on the same device day**. On prod that matches 8 mains-power pairs and nothing else;
  other keys only overlap over long windows, which the mark leaves out on purpose.

Philips findings have only the device wall clock (Q85): `opened_at`, `resolved_at`, `window_*` are device times
written as UTC, `window_end` is exclusive, and `data_through` and the evidence days are device days. The cards must
show device days, never "… UTC".

## What to check

1. **Shared code** (`insights/page.js` `finding_card`): the new `device_days` option is opt-in. With the default,
   is the output byte-identical for GE CT and GE CV? Evidence: `~/philips_cv_evidence/cv6b/ge_pages_hash.js` (builds
   both GE pages from their fixtures, no DB) vs `ge_hash_before.txt`, taken before the change. Any other route by
   which this commit changes a GE page?
2. **Device days** (`philips_cv/data.js` `findings` SQL; `model.js` `pcv_finding`): `window_from` / `window_to`
   are read with `AT TIME ZONE 'UTC'` and `window_end - 1 day`. Are they right for every row, independent of the
   session TimeZone and of the Node TZ? Does anything on the page still show a Philips finding time as UTC or as
   an instant?
3. **The site mark** (`model.js` `site_marks`; `render.js` `site_mark`): same site, same key, same opened day,
   other systems only; no mark when the site is unknown. Can it mark across sources, or mark a system against
   itself? Does it link only systems that are on the page?
4. **Order and counts** (`model.js` `build_model`): `open` per severity, `attention`, `max_severity` (info is never
   "attention"); the reporting order (max severity, then attention count, then errors per covered day, then id);
   the card order (CT's); the band order and clipping (GE CV's `finding_bands`, imported).
5. **Verify** (`philips_cv/verify.js`): is it really independent of the model? It reads `insight.findings` and
   `insight.finding_catalog`, not the view; it derives the window days in JS from the instants; it gets the site
   mark from a self-join. Any field of a card, a band or the fleet column that it doesn't compare? Are the probes
   meaningful (each one would be missed if its check were gone)?
6. **Privacy** (`philips_cv/privacy.js` `check_evidence`; `tools/build_fixture.js`): evidence is limited to
   identifier keys and day / numeric code / lowercase word / `os:<source>` strings, plus the address / path / host
   / system-id scan. Can a free-text value from the device log reach the page through a finding (evidence,
   label, description) or the fixture? The fixture masks system ids, numbers sites by id order and uses placeholder
   names: is `site_id` (an internal integer) handled safely, and does it ever reach the page?
7. **Removal of the dev-only inline-views switch** (`data.js`, `cli.js`, `verify.js`, `build_fixture.js`): no
   leftover path, no behaviour change for the five 011 views.
8. **Escaping**: finding labels and descriptions with markup, band labels in the client tooltip.

## Read

- `hhm_rpp_philips/PLAN-PHILIPS-CV-INSIGHTS.md` §11 (CV-6: design, Q59–Q67, review §11.8), §12.2 (the rules),
  §12.5 (Q72, Q80, Q85, Q86), §12.8–§12.10.
- The diff; then `sme_reports/philips_cv/{data,model,render,privacy,verify}.js`, `philips_cv.client.js`,
  `test/model.test.js`, `dev/check_philips_cv.js`, `tools/build_fixture.js`.
- GE precedent: `sme_reports/cv/{model,render,verify,privacy}.js`, `cv/cv.client.js` (`bandsChart`),
  `ct/model.js` (`open_findings`, `finding_view`), `insights/page.js`.
- The view: `hhm_rpp_ge/migrations/012_philips_cv_findings.sql`. The evidence shapes:
  `hhm_rpp_philips/insight/philips_cv/findings/rules.js`, `insight/findings/state.js`.

## Results already run (2026-12-28)

- `node sme_reports/philips_cv/test/model.test.js`: 11 / 11. GE: `cv/test` 13 + 4, `ct/test` 14, all pass.
- `node sme_reports/dev/check_philips_cv.js`: all assertions pass (5 systems, headless Chromium). Three mutations
  (cards back to UTC, no bands chart, no site mark) were each caught by the assertion meant for them.
  `check_ct.js` and `check_cv.js` pass.
- `verify.js` on prod (read-only): 0 differences in 7,377 comparisons (2,339 finding fields, 38 band sets).
  `--probe`: 28 / 28 planted errors caught.
- A real build: 2.34 MB, 100 cards, 14 site marks, no hash, email or UTC time in any card.

## You may run

- `node sme_reports/philips_cv/test/model.test.js`, `node sme_reports/cv/test/*.test.js`,
  `node sme_reports/ct/test/*.test.js` (no DB; Node 16).
- `node sme_reports/dev/check_philips_cv.js` (no DB; needs puppeteer's Chromium), `check_cv.js`, `check_ct.js`.
- `node ~/philips_cv_evidence/cv6b/ge_pages_hash.js`, then compare with `ge_hash_before.txt`.

## Rules

- Read-only. **No database connection**: don't run `cli.js`, `verify.js`, `tools/build_fixture.js` or
  `npm run report:philips-cv` (the repo's `.env` points at prod). Don't read any `.env`. If a prod number would
  settle a point, write the SQL in your review; don't run it.
- Don't open `~/philips_cv_evidence/src/` or `~/philips_cv_evidence/out/db_*.json`.
- Findings as P1 / P2 / P3, each with file:line, a concrete failing input (synthetic) and the fix you'd propose.
  Close in one round if nothing serious is found.
