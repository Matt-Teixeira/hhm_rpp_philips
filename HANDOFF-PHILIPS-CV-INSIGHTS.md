# Handoff: start Philips CV insights (phase CV-0, decide)

For a new Claude Code session in `~/hep3/hhm_rpp_philips`. Written 2026-11-25.

## Goal

Build insights for **Philips CV (cath lab)** the way they were built for GE CT, MRI and CV in
`~/hep3/hhm_rpp_ge`. Start with **CV-0: decide**. It's read-only: measure what the data really holds,
then bring the user a plan and a short list of decisions. **No code, no writes in CV-0.**

Deliverable: `PLAN-PHILIPS-CV-INSIGHTS.md` in this repo (uncommitted until the user says), plus
evidence in `~/philips_cv_evidence/` (create it; outside the repo).

## Why Philips CV

The user chose it on 2026-11-25. It's the Philips modality with data and the most systems sending it.
Philips CT insights are blocked: no CT data since 2026-11-02 (the scanners are unreachable).

## What exists (verified 2026-11-25, read-only)

- **Data:** `log.philips_cv_eventlog`: about 629,000 rows from **20 systems** in the last 7 days.
  **76 systems** are configured. Columns: `system_id, category, host_date (date), host_time (time),
  error_type, num_1, technical_event_id, description, channel_id, module, source, line, memo,
  subsystem_number, thread_name, message, host_datetime, status, capture_datetime, lod (bool)`.
- **Two source files per system** (`config.log`): `EventLog.txe` and `lod_EventLog.txe` (`lod = true`),
  with regex model `eventlog` (75 systems) or `eventlog_2` (1 system).
- **Parser:** `jobs/Philips/CV/eventlog.js`, `lod_eventlog.js`, `index.js`. Job `PHILIPS_CV`
  (boot query in `data_acquisition/on_boot_queries.js`). Prod cron: `:18` and `:48` from
  `/home/prod/hhm_rpp_philips`.
- **Collector** (it fetches the files from the systems): `~/hep3/hhm_data_acquisition/read/sh/Philips/`.
- **Template to copy:** `~/hep3/hhm_rpp_ge/PLAN-CV-INSIGHTS.md` (structure: §1 what the data supports,
  §2 design, §3 questions, §4 phases, then ingest integrity, code inventory and mapping, schema,
  extract, derive, findings, staging). Its code is in `hhm_rpp_ge/insight/cv/`; its schema migrations
  are in `hhm_rpp_ge/migrations/`.
- **Precedent for where code goes** (Philips CT plan §4, agreed): schema and migrations in
  `hhm_rpp_ge`; runtime in `hhm_rpp_philips/insight/<modality>/`. Confirm this with the user for CV.
- **Read-only DB helper:** `node ~/philips_ct_evidence/scripts/q.js <file.sql> [--timeout ms]`. It
  opens its own read-only session with this repo's credentials (never printed). Use it for every DB
  read.

## CV-0 steps (suggested)

1. **Coverage:** which of the 76 configured systems send data, since when, and why the others don't
   (no rows, stale, collector errors in `util.app_run_logs`).
2. **The source:** copy one current `EventLog.txe` and one `lod_EventLog.txe` from a system's
   collector folder (`debian_server_path`, read-only) into the evidence folder. Describe their format.
3. **Ingest integrity, first:** compare what the parser stored with the source file, row for row and
   field for field. The CT work found the old parser dropping about half the Events rows, and the
   collector dropping more. Check the CV byte-offset/delta logic, the `lod` handling, and both regex
   models. Use an independent reference (for example a Python reader), not the parser's own code.
4. **Content:** inventory the codes, messages and error types; the share of readable text; data quality.
5. **Design and questions:** propose what CV insights should show (use GE CV as the model), the
   phases, and 5–12 numbered questions, each with a recommendation. Stop and wait for the user's answers.

## Rules (the user's standing rules; follow them exactly)

- **Read-only** evidence work: no writes to the prod DB, Redis, `/home/prod` or collector folders.
  **Never read `.env`.** No connections to scanners.
- **Ask before every commit.** Push or promote only when the user asks.
- **Never run jobs for real locally:** the local `.env` points at the **prod DB** (with the dev Redis).
  Use `DRY_RUN=1`, and pass `DEV_ENV=prod` or `DEV_ENV=dev` explicitly on the command line (`dotenv`
  doesn't override a variable already set). `ONLY_SME=SME…` limits a run to listed systems.
- **Raw device data stays out of the repo.** Fixtures must be masked (system ids `SME00001…`). The
  repo `.gitignore` ignores any path component named `Philips_Cath` (and `Philips_CT`, `Philips_MRI`),
  so use lower-case folder names such as `philips_cv`.
- **Node 16** (server). Tests: `node --test` (no jest).
- **Reviews:** Codex reviews designs and code through `REVIEW-*-HANDOFF.md` → `REVIEW-*-CODEX.md`.
  Close a review once findings converge. No confirmation-only rounds. Prefer the simpler design: added
  machinery creates new things to review.
- **How the user wants answers:** short and didactic. Commands with where to run them. Tables for
  status. The user's `sudo` uses their own password. The prod checkout is owned by `prod`
  (`sudo -u prod git -C /home/prod/hhm_rpp_philips …`).

## Prod facts that matter for any parser change

- The **alert processor** (`/home/prod/alert-processor`, cron `:24`/`:54`) reads log rows with
  `capture_datetime > NOW() - 30 min`. A parser change must keep rows inside that window. See Philips
  CT plan §9.5 `coverage.js` and Q41/Q45.
- `delete_old_db_files` (from `hhm_rpp`, every `:00`/`:30`) deletes `log.saved_files` rows older than
  48 h.
- `fse_dispatch` `odd-jobs/archive-partitions.sql` detaches log partitions six months back into
  `archive_log`. Monthly partitions are added by `add-pg-table-partitions.sql`: check that next month's
  exists.

## Where the Philips CT work is (for reference, not to redo)

`PLAN-PHILIPS-CT-INSIGHTS.md` (§9 = the CT parser, deployed 2026-11-25 as `ac64c5c`). Evidence:
`~/philips_ct_evidence/` (README is the index). A local PostgreSQL 14 rehearsal harness:
`~/philips_ct_evidence/pct1b/rehearsal/`; the cluster data is in a session scratch folder that may be
gone.

## Open items elsewhere (don't take these on unless asked)

- PCT-1b monitoring (1b.6): 5 clean days until 2026-11-30. The user asks "check PCT-1b".
- The CT network ticket (CT plan §8.1). That's the user's.
