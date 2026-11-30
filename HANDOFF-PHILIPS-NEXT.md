# Handoff: Philips next steps after CV-2a (PCT-1b monitor, CV-1b day 2, CV-2a leftovers)

For a new Claude Code session in `~/hep3/hhm_rpp_philips`. Written 2026-11-30 ~13:00 UTC by the CV-2a session.

## Where things stand (2026-11-30 12:53 UTC)

| Item | State |
|---|---|
| **CV-2a** (Philips CV code mapping) | **Done.** AGREED 2026-11-25 (Q12–Q24). `PLAN-PHILIPS-CV-INSIGHTS-CODES.md` committed `bda000d`, pushed to `origin/DEV`. Docs only: nothing runs on prod. Evidence and the classifier: `~/philips_cv_evidence/cv2a/` (README there) |
| **PCT-1b** (Philips CT parser) | Deployed to prod `ac64c5c` on 2026-11-25 13:11 UTC; first run 0 warnings / errors. **1b.6: its 5 clean days end today.** CT systems still unreachable, so the live-capture part of 1b.6 waits |
| **CV-1b day 1** (collector `60e91aa`) | Live on prod since 2026-11-25 15:43 UTC; first run clean (CV plan §7.14). Not re-checked since |
| **CV-1b day 2** (new CV parser) | **Not done** (planned 11-26). Its code is on `DEV` only |
| Branches | `origin/DEV` = `bda000d`; `origin/PROD` = `ac64c5c`. `DEV` is 12 commits ahead of `PROD`, **including the CV-1b parser (`fb3d510`, `49d016b`)**: promoting `DEV` → `PROD` and pulling on prod **is** day 2 |
| December partitions | **Missing** on all 24 partitioned tables (incl. `log.philips_cv_eventlog`, `log.philips_ct_eal_events`), none has a DEFAULT. **Not ours: see the rule below** |

## Tasks, in order

### 1. PCT-1b 1b.6: the 5-day check (read-only, today)
- Criteria: `PLAN-PHILIPS-CT-INSIGHTS.md` §9, the **1b.6 Monitor** row (search "1b.6 Monitor"): spool empty after every run, no retained files, no capacity WARN, no `late` entry, no unknown outcome, no offset-change WARN; the alert-processor monitor `tooling/philips_ct_reader_monitor.js` (daily) with 0 missed / multiple slots, 0 violations, 0 uncertain runs, 0 `ERROR` entries.
- Window: 2026-11-25 13:11 UTC → now. Evidence and earlier checks: `~/philips_ct_evidence/pct1b/` (README).
- Report a table. If clean: 1b.6's 5-day part is met; the live-capture part still waits on CT reachability (CT plan §8.1).

### 2. CV-1b day 2 readiness (read-only), then the user deploys
- Runbook: `PLAN-PHILIPS-CV-INSIGHTS.md` **§7.11** (day 2 row) and §7.14 (the day-1 checks to repeat).
- Before day 2, check that **every collector run since 2026-11-25 16:00 UTC** was like the first one: 0 unzip errors, only the known 39 listing warnings + 2 unreachable systems, no temp folders left, and any folder fetched since then got its `EventLog.txe` within one run. Scripts: `~/philips_cv_evidence/sql/54_day1_runlog.sql`, `scripts/day1_state.sh` (read them first).
- The day-2 row has a precondition: **if it's December, `log.philips_cv_eventlog_2026_12` must exist.** If it doesn't, day 2 waits; the user raises it with the odd-jobs owner. Do not work around it.
- The user promotes `hhm_rpp_philips` and pulls; the user said they will deploy only when they can watch the first runs. After each step, do the read-only checks in §7.11.
- Then: 5 clean days, then the backfill of the 45 zips (§7.11, user-run after a `DRY_RUN`).

### 3. CV-2a leftovers (small)
- Apply the proposed text in **§12 of `PLAN-PHILIPS-CV-INSIGHTS-CODES.md`** to `PLAN-PHILIPS-CV-INSIGHTS.md` (§4 CV-2a row → AGREED 2026-11-25; §5 field-service questions; §1.4 power-on hours are per disk). The CV-1b session that owned that file is no longer active, so this session may edit it. Ask before committing.
- Add the CV-2a line to `~/philips_cv_evidence/README.md` **only if the user OKs it** (the CV-2a session was barred from that file). Text: `**CV-2a code mapping (2026-11-25):** cv2a/ (see cv2a/README.md) — masked inventory, mapping.js, mask.js, checks, generator of PLAN-PHILIPS-CV-INSIGHTS-CODES.md. No PHI, no memo values.`

### 4. Later, time-gated
- **Q24** (codes file §11): a week after day 2, re-run `~/philips_cv_evidence/cv2a/sql/13_alert_phrases.sql | node alert_phrases.js`. Two of the three enabled CV alert phrases ("Grid smallest focus is defect", "Gigalink lock dropped") had 0 rows since May; "Gigalink" lines are Image Detector events that `eventlog_2` drops today (I1).
- After day 2's 5 clean days and the backfill: CV-1 (schema), per CV plan §4. `cv2a/mapping.js` becomes `insight/philips_cv/rules.js` in CV-2.

## Rules (the user's; follow exactly)

- **Partitions are not ours.** The monthly partitions come from the "odd-jobs" `add-pg-table-partitions.sql`, which belongs to someone else. **Never run, schedule, build or suggest running partition work.** If a read-only check shows a gap that affects Philips tables, state it once as a fact for the user to pass on. From 2026-12-01 00:00 UTC, insert errors into the Philips log tables may come from missing December partitions: report them as such, not as a parser defect.
- **Read-only:** no writes to the prod DB, Redis, `/home/prod` or the collector folders. **Never read `.env`.** No connections to scanners. DB reads only through `node ~/philips_cv_evidence/scripts/q.js <file.sql> [--timeout ms]` (CV) or `~/philips_ct_evidence/scripts/q.js` (CT); both refuse a non-read-only session. Python with `python3 -I`.
- **Never run jobs for real locally:** the local `.env` points at the prod DB.
- **PHI:** keep everything, never expose it. Never print or store `Memo` values (Patient Administration, every `Command: Set*`), patient / exam / series IDs or names; mask IPs, host IDs and serials in anything you write (`~/philips_cv_evidence/cv2a/mask.js` is the tested mask). `~/philips_cv_evidence/src/` and `out/db_*.json` hold PHI: don't copy from them.
- **Ask before every commit.** Push or promote only when the user asks. Prod pulls and deploys are the user's steps.
- Node 16; tests with `node --test`. Raw device data stays out of the repo; fixtures masked (`SME00001…`), lower-case folder names.
- **Answers:** short and didactic. Commands with where to run them. Tables for status. Close reviews once findings converge; no confirmation-only rounds.

## Read first
1. This file.
2. `PLAN-PHILIPS-CT-INSIGHTS.md` §9 (the 1b.6 row) and `~/philips_ct_evidence/pct1b/README.md`.
3. `PLAN-PHILIPS-CV-INSIGHTS.md` §7.11, §7.13, §7.14 and `~/philips_cv_evidence/README.md`.
4. `PLAN-PHILIPS-CV-INSIGHTS-CODES.md` §11 (Q24) and §12.
