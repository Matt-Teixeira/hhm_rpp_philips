# Handoff: three read-only workstreams (CV-4 design, MRI-2a mapping, MRI-1b silent systems)

For a new Claude Code session in `~/hep3/hhm_rpp_philips`. Written 2026-12-11 ~15:40 UTC. The user is away for
2 weeks from today: produce drafts the user can answer on return. **No build, no prod change, no deploy.**

## Where things stand (2026-12-11)

| Item | State |
|---|---|
| Philips CV insights | Insight tables live and updated by the CV-5 stage (`INSIGHT_PHILIPS_CV_ENABLED=true` since 13:47 UTC). Its 5 clean days run over the break (plan §10.9; runbook `~/philips_cv_evidence/PROD-STEPS-CV5.md` step 8) |
| CV-6 viewer | Migration 011 applied on prod (schema 11). Page `reports` `1e27f6d`, verified 0 diffs; awaits the user's review (plan §11.9) |
| Philips MRI | MRI-0 first look committed `9459ac7`: `PLAN-PHILIPS-MRI-INSIGHTS.md`, Q1–Q10 open; evidence `~/philips_mri_evidence/` |
| Philips CT | Blocked: no data since 2026-11-02 (network) |
| Branches | `hhm_rpp_philips` DEV = origin/DEV; PROD = `b12f28c`. `hhm_rpp_ge` dev/staging/prod = `60db682` |

## The three workstreams (run them in parallel, e.g. one background agent each)

Each owns its own files; none edits another's. Only the main session edits a plan's header / status line at the end.

### 1. CV-4 findings: design (read-only)
- **Write:** a new `## 12. CV-4: findings — design` at the end of `PLAN-PHILIPS-CV-INSIGHTS.md` (the only file it
  edits): evidence, proposed rules, questions numbered from **Q68**, each with a recommendation first and "not
  chosen" alternatives; exit criteria; order of work.
- **Method:** as GE. Read `hhm_rpp_ge` `PLAN-CT-INSIGHTS.md` (Phase 4 findings), `PLAN-CV-INSIGHTS.md` (CV-4),
  `PLAN-MRI-INSIGHTS.md` (findings), and the code in `hhm_rpp_ge/insight/findings/` and `insight/cv/findings/`.
  Replay the CV history read-only (2026-05/07 → now) from `insight.philips_cv_*` / `api.philips_cv_*_v`:
  candidate rules (error/warning rate changes, X-ray not possible, generator faults, remote link down,
  connectivity, tube changes, temperature), with counts, how often each would fire, and examples by system and
  day (masked ids in anything written). Shared tables `insight.findings` / `insight.finding_catalog` use a
  `source` column (`ge_ct`, `ge_cv`, …); a `philips_cv` source and its catalog rows need a later migration
  (`012` or later in `hhm_rpp_ge`; MRI-1 may also want 012: say so as a question).
- Plan context: §2, §4 (CV-4 row), §8–§11, codes plan `PLAN-PHILIPS-CV-INSIGHTS-CODES.md` (17 metrics,
  viewer groups, field-service questions §5).
- Evidence: `~/philips_cv_evidence/cv4/` (sql/, out/, README rows).

### 2. MRI-2a: code mapping (read-only)
- **Write:** `PLAN-PHILIPS-MRI-INSIGHTS-CODES.md` (new), as `PLAN-PHILIPS-CV-INSIGHTS-CODES.md` was for CV:
  a cross-system inventory of codes / templates / subsystems / event types from `log.philips_mri_logcurrent`
  (and the magnet event tables), each with label, category, rule or ignore; v1 metrics; questions numbered from
  **Q11** (continuing the MRI plan), recommendation first. Settle the material for MRI Q4 (the code key: the
  top codes look per-system; is there a stable cross-system key?).
- **Method:** CV-2a's: `~/philips_cv_evidence/cv2a/` (README, `mapping.js`, `mask.js`, the generator of the codes
  doc). Put MRI's in `~/philips_mri_evidence/mri2a/` with its own README. Bound every query by time and
  partition (the table is 1.53 G rows; ≤ 5 min per query).
- **PHI is heavy here** (MRI plan §1: patient names / IDs / DOB / accession numbers and IPs in messages): store
  templates with values masked, never raw message text; mask IPs, hosts, serials; the codes doc must hold no
  data-derived free text that wasn't masked by a tested mask.

### 3. MRI-1b: the 31 silent systems (read-only diagnosis)
- **Write:** `~/philips_mri_evidence/mri1b/` (sql/, out/, README) and a report
  `REPORT-PHILIPS-MRI-SILENT-SYSTEMS.md` in this repo, written for whoever owns collection: per system, last
  data, what the run logs say each cycle (missing file, connect timeout, auth, empty), what the collector
  config says (`config.log`, `config.acquisition`, `process_log`), what is on disk in the collector folders
  (read-only listing), grouped by cause, with the fix each group needs and who would do it.
- **Where:** run logs (`util.app_run_logs`, app `hhm_rpp_philips`, PHILIPS_MRI_LOG_* / MONITOR_* / RMMU_*), the
  collector repo `~/hep3/hhm_data_acquisition` (read only; it has unrelated uncommitted WIP: never stage or
  change it), MRI plan §1 and `~/philips_mri_evidence/out/11_freshness.tsv` (the list).
- Include SME18368 (clock up to 22 min ahead, 25/48 captures missed, NUL bytes in its monitor file).
- **No connections to scanners.** Mask IPs and hosts in everything written.

## Optional, if the session stays open: CV-5 watch
One `node ~/philips_cv_evidence/scripts/watch96.js "2026-12-11 13:47+00" --stage-on` a day (≈ 15 s), saved as
`~/philips_cv_evidence/out/96_cv5_on_<YYYYMMDD>.txt`. Report anything not clean. Rollback is the user's
(`PROD-STEPS-CV5.md`, "Rollback"); while the user is away there is nobody to run it, so only report.

## Rules (the user's; follow exactly)
- **Read-only:** no writes to the prod DB, Redis, `/home/prod` or the collector folders. **Never read `.env`**
  (not even `grep -c`). DB reads only through `node ~/philips_cv_evidence/scripts/q.js <file.sql> [--timeout ms]`
  (refuses a non-read-only session). Python with `python3 -I`. No connections to scanners.
- **Never run jobs for real locally:** the local `.env` points at the prod DB.
- **PHI:** keep everything, never expose it. Never print or store message / memo text that can hold patient data,
  patient / exam / accession ids or names; mask IPs, hosts and serials in anything written.
- **Partitions are not ours** (odd-jobs owns them): only state a gap as a fact.
- **Ask before every commit.** Push only when the user asks. Prod pulls and deploys are the user's steps (sudo).
- Node 16; tests with `node --test` (run files directly for subtest counts).
- **Answers:** terse, didactic. Status as tables. Any command the user must run: each command in its own code
  block, the expected output on a plain line after it; no exact-time windows. Close reviews once findings
  converge; no confirmation-only rounds.

## Read first
1. This file.
2. `PLAN-PHILIPS-CV-INSIGHTS.md` (header, §2, §4, §11) and `PLAN-PHILIPS-MRI-INSIGHTS.md` (all).
3. `~/philips_cv_evidence/README.md`, `~/philips_mri_evidence/README.md`.
4. The GE precedents named under each workstream.
