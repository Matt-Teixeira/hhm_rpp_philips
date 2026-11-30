# Review handoff: Philips CV-1 schema and CV-2 extract (design review)

Please review the **design** in `PLAN-PHILIPS-CV-INSIGHTS.md` **§8** (repo `hhm_rpp_philips`, branch
`DEV`, commit `e021b72`; `git show e021b72`). Nothing is built yet: no migration, no extract code, no
grant. Write findings to `REVIEW-CV12-DESIGN-CODEX.md`, as **P1 / P2 / P3**, each with a concrete
failure (input or sequence of events → wrong count, lost fact, broken GE stage, or exposed PHI).
One round is planned. Please say which findings must change the design before the build, and which
can be settled in the build.

Q25–Q31 (§8.8) were AGREED by the owner on 2026-11-30. Challenge them if a finding shows one is
wrong; the reasoning is in §8.8.

## What to read

| Where | What |
|---|---|
| `PLAN-PHILIPS-CV-INSIGHTS.md` §8 | **the design under review** (8.1 constraints, 8.2 migration 010, 8.3 C1-Philips, 8.4 extract, 8.5 checks, 8.6 PHI, 8.7 order, 8.8 Q25–Q31) |
| same file §2, §3 (Q1–Q11), §1.3 (I1–I4) | the agreed design and the data issues it answers |
| `PLAN-PHILIPS-CV-INSIGHTS-CODES.md` §1, §10, §11 | the 17 v1 metrics, the classifier checks, Q12–Q24 |
| `jobs/Philips/CV/eventlog.js`, `decode.js`, `parse/parsers.js` | how rows reach `log.philips_cv_eventlog` today (one `INSERT` per export folder) |
| `~/hep3/hhm_rpp_ge/migrations/009_mri_schema.sql`, `007_cv_schema.sql` | the GE schema pattern 010 copies |
| `~/hep3/hhm_rpp_ge/insight/cv/load.js`, `insight/mri/load.js`, `insight/load.js` | the GE extract: watermark, batches, late-commit re-read (`reread_late`, `LATE_WINDOW_S`) |
| `~/hep3/hhm_rpp_ge/insight/verify_facts.js`, `insight/derive/verify.js`, `insight/findings/verify.js` | the GE CT verifiers that count catalog rows by exclusion (C1-Philips) |
| `~/hep3/hhm_rpp_ge/insight/cv/stage.js:144–145`, `insight/mri/stage.js:155–156` | the GE stages' fingerprints of the non-own catalog (Q26) |
| `~/hep3/hhm_rpp_ge/migrations/lib/sqlscan.js`, `lib/catalog.js` | the runner's scope (Q25) |
| `~/philips_cv_evidence/out/60_cv12_design_facts.tsv`, `out/61_segment_shape.tsv` (SQL in `sql/60`, `sql/61`) | the measurements in §8.1: schema state, source columns and partitions, writer privileges, time order inside exports |
| `~/philips_cv_evidence/cv2a/` (`mapping.js`, `mask.js`, README) | the agreed classifier that becomes `rules.js` |

## Rules for this review

- **Read-only.** No connection to the prod database, Redis or any device; don't read `.env`. The
  evidence files above hold everything measured. If a finding needs a number that isn't there,
  write the query you would run and why; the owner's session runs it.
- **PHI:** `~/philips_cv_evidence/src/` and `out/db_*.json` hold raw device data with PHI. Don't
  open them or copy from them. Don't quote memo text, patient / exam / series IDs or names; mask
  IPs, hosts and serials in anything you write.
- Partitions in `log.*` (the monthly ones and their archive detach) belong to another team. Report
  an effect on this design as a fact; don't propose partition work.

## Already established (§8.1)

- Prod `insight.schema_migrations` = 1–9; CV takes 010.
- GE CT's three verifiers count catalog rows by exclusion of `cv.` / `mri.`; GE CV and MRI select
  their own prefix; GE CV and MRI stages abort on a non-own catalog change during their run.
- `insight_writer` lacks `SELECT` on `log.philips_cv_eventlog` and
  `public.logfile_event_history_metadata`.
- November exports: 268 groups, 3.92 M rows; device time goes up 58 times inside a group: 52 by
  ≤ 1 h, 6 by > 1 day, none between; 78% of rows share their second with the row before.
- About 6.2 M facts May–Nov over the 17 metrics (codes plan §1 counts).

## Judgement calls (please challenge)

1. **Identity without memo, with normalised text (Q30).** `event_hash` = sha256 of (system, host
   date and time, error type, code, normalised category, `norm(description)`, module, source, line,
   subsystem number, thread). Can two different real events in **different** segments or exports
   share a hash and be under-counted? Can the **same** event get two hashes across the day-2
   boundary through a field other than memo and description, for example `subsystem_number` under
   the new tolerant `eventlog_2` pattern (I1), trimming, or `category` spelling? §8.5 measures the
   boundary; is that check enough?
2. **Segments at a > 1 h rise (Q27).** One month of evidence. What happens to real repeats when a
   segment is cut where it shouldn't be, or not cut where it should (a doubled export whose window
   is under 1 h, a device clock stepped back by more than 1 h mid-export)?
3. **Count = occurrences 1 … max over segments.** Is "max over every segment ever seen" right when
   exports overlap only partly (an event's copies split between the tail of one export and the
   head of the next)? Is it order-independent and idempotent as claimed, including for the 45-zip
   backfill (old-form rows, old capture times, new ids)?
4. **Whole-group batches and the late-commit re-read by group (§8.4).** Is "a group is never split"
   enough given ids are not contiguous within a group? Is the 2 h window on capture time safe for the
   backfill tool (old capture times, new ids)? Can the watermark skip a group for good?
5. **Catalog rows by migration, and C1-Philips first (Q26, §8.3).** Is there any other GE code path
   that counts or fingerprints shared catalog or `findings` rows and would break on `pcv.*`?
   Is the order (C1 deployed, then 010) enforced by anything other than the runbook, and should it be?
6. **No text column, no `attrs` (§8.6).** Is anything still able to carry PHI into `insight.*`:
   `dim` values (procedure allow-list, Q23), code labels (`mask.js` templates), `event_hash`
   (includes descriptions that hold exam IDs), `source_id` pointing back at a PHI row?
7. **Memo read only for codes 10000012 / 10000013 / 10000015 (Q31).** Are those three really free of
   patient data on every software version, and does any v1 metric need memo from another code?
8. **The facts key includes `host_local` (device wall clock, no zone).** DST fall-back repeats an
   hour; NULL time zones exist (I6). Any double count or collision?
9. **History start (Q28).** The archive job may detach 2026-05 before CV-2 runs. Does anything in
   the design (partitions from 2026-05, the skip counters, coverage) misbehave when the oldest
   attached month is later?
10. **The inventory software version (§8.4)** comes from another table with its own rows; its key
    and watermark are left to the build. Is that acceptable at design stage?

## Out of scope

CV-3 derive (daily, coverage days, clock), CV-4 findings, CV-5 stage, CV-6 viewer and `api` views:
only where §8 makes a choice they must live with (for example the `exports` table as the coverage
source). Day-2 ingest itself (reviewed in `REVIEW-CV1B-CODEX.md`).
