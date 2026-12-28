# Philips CV Insights — plan

**Current state (2026-11-25):** **CV-0 (decide) is DONE: AGREED 2026-11-25.** You accepted the
recommendation in every §3 question (Q1–Q11) as written. Evidence was read-only, and there has been
no code, no commit, and no write to prod, Redis, `/home/prod` or the collector folders. Evidence:
`~/philips_cv_evidence/` (README is the index).

**Done (2026-12-28): Philips CV insights are complete** (§12.12). The stage and findings run on prod (§10.14, §12.9). The viewer with findings is built and reviewed, and you OK'd the page (§12.10–§12.12, `reports` `d0a0df5`). Left, and not code: the field-service questions (§5, the note after Q86).

**In one paragraph:** the parser stores what it reads faithfully. On every sampled file, row counts
and every field match an independent reader, with two small exceptions (I1, I2). The real losses
are upstream of the parse:
- **I3:** 158 daily exports in 2026 never reached the DB, which leaves 35 gaps (146 system-days) in
  the last 120 days. 129 of those zips are intact on disk.
- **I4:** duplicates arrive by design. LOD re-copies daily rows, consecutive exports overlap, and a
  device sometimes exports the same window twice.

The content is far richer than GE CV. It is readable English with codes. It logs normal use (exams,
fluoro, exposures, runs) and tube and generator identity, not only errors. **It also holds some
PHI** (dates of birth and patient IDs typed at the console). Recommendation: fix ingest first
(CV-1b) while the mapping is drafted read-only (CV-2a), then the GE pipeline as usual.

Method, as for GE CT/CV/MRI and Philips CT:
- read-only evidence → design and questions → phases with exit criteria;
- independent-SQL verification, rehearse → apply → verify;
- a Codex review per step, closed once the findings converge;
- a commit only when you say so.

---

## 1. What the data supports (verified against prod, read-only, 2026-11-25)

### 1.1 Coverage: 20 of 76 systems send data

| Group | Systems | Why |
|---|---|---|
| **Active** (rows ≤ 7 days old) | **20** | polled and reachable |
| Polled, stale (last rows 8–120 days ago) | 8 | polled; last export between 2026-08 and 2026-11 |
| Polled, no rows in 120 days | 11 | unreachable. Only SME00467 and SME02548 log an error (`max-retries exceeded`, every run). The others drop out silently: `list_new_phil_cv_files` returns `null` with no error |
| **Not polled** (`systems.process_log = false`) | 37 | the collector skips them. 6 of them had rows until about 2026-08-03 (SME01397, SME11530, SME11925, SME11927, SME13488, SME13529), so someone switched them off then |

- All 76 have `run_group = 1` and both files configured (`EventLog`, `lod_EventLog`). 75 use
  regex `eventlog`, and SME14784 uses `eventlog_2`.
- 15 configured systems have no folder on disk at all.
- The collector polls 39 systems (`process_log = true`). In a 24 h window only 21 got as far as
  listing their daily folders.
- `log.philips_cv_eventlog` starts on 2026-05-01: older partitions are archived. It holds 42.4 M
  rows.

### 1.2 The source: `EventLog.txe`, a daily export

- **How it arrives:**
  1. The cath system writes `SaveDevData/daily_YYYY_MM_DD/Event.zip` itself, once a day around 07:00
     local time.
  2. The collector (`phil_cv_21.sh` / `_22.sh`: FTP or SFTP) fetches that zip into
     `files/<SME>/daily_…/`.
  3. `parse_event_zip.sh` unzips it to `EventLog.txe` + `EventLogSystem.txe`.
- **Format:**
  - The file is ISO-8859-1 text with CRLF line ends.
  - Fields are separated by byte `0xE1` (`á`). Node reads the file as UTF-8, so `0xE1` becomes `�`,
    which is why the parser regexes split on `�`.
  - The newest event comes first. Timestamps have one-second resolution.
- **Two record shapes:**
  - **Full** (14 fields, ~98%): `category, date, time, error_type, num_1, Technical Event ID,
    Description, Channel Identification, Module, Source File, Line Number, Memo, SubsystemNumber,
    ThreadName`. Some software versions write 12 fields (no Subsystem/Thread). `eventlog_2` systems
    write 13 (no Channel).
  - **Short** (6–11 fields): Windows-style events (`sshd`, `Service Control Manager`, McAfee), with
    the text in `message`.
- **Each daily file covers the time since the previous export**, not one calendar day. Consecutive
  files overlap by about 75–340 records (0.1–2%). After a quiet weekend one file covers 3–5 days.
- **`lod_EventLog.txe`** is "log on demand": a separate folder that someone triggers on the device.
  The collector mirrors it and renames the newest export into the system root. It changes rarely:
  11 systems in 120 days, 1–6 times each.
- `EventLogSystem.txe` (the Windows system log) and `Event.zip` (the same two files) aren't parsed.
  They don't need to be.

### 1.3 Ingest integrity (checked first, as asked)

**Method.** An independent Python reader (`scripts/db_vs_file.py`) reads the raw bytes, decodes
them as Latin-1, splits on `0xE1` and parses fields by label. It doesn't reuse the parser's regex.
Its output was compared row by row and field by field with the DB rows of the same capture, in `id`
order. Files checked: 4 `eventlog` files (SME01393 daily, SME18533 daily, SME20610 daily,
SME01394 lod) and 1 `eventlog_2` file (SME14784), **152,141 DB rows in total**.

**What is right:**
- Row counts equal the file record counts on every capture checked (12 captures, 5 systems,
  `out/06_per_capture.tsv`).
- On the `eventlog` files, every field of every row equals the reference, apart from I2. That covers
  147,297 rows.
- Host times convert correctly (07:01 EST → 12:01Z).
- The repeated lines inside a file (~10%) are **real events**, not copies. For example, the UI fires
  `Command: Minimize` several times within one second. They must be kept.

**What is wrong:**

| # | Finding | Size | Where it's fixed |
|---|---|---|---|
| **I1** | **`eventlog_2` drops records.** It has no "message" branch, so short records fail. It requires digits in `SubsystemNumber`, but Image Detector (embedded) events write a binary byte there (`SubsystemNumber: \x05`). Three more were a `0x83` byte in `Memo`, read as a second separator (an I2 case; first described here as "a stray empty field", corrected 2026-11-25) | 72 of 4,916 records (1.5%) on SME14784, the only `eventlog_2` system. 57 of them are Image Detector events | parser |
| **I2** | **Non-UTF-8 bytes become `�`.** Besides the separator, the files contain `0xA0` (non-breaking space), `0x83`, and accented letters. In `message` that only garbles text. Inside `Memo` it **cuts the memo and loses `subsystem_number` and `thread_name`**. Inside `Description` it would push the whole record into the message branch (not seen in the samples) | 18,341 rows in 30 days hold `�` (0.4%); structural loss on 2 rows in the SME18533 sample | parser |
| **I3** | **Exports that never reach the DB.** When one collector run fetches two or more daily folders and stops before its unzip loop, only the newest folder is unzipped later. The next run re-checks only `last_aquired_dir`. Example: SME00445 `daily_2026_11_11`, fetched at 12:42 on 11-12 in the same run as 11_12; that run logged 25 grabs, 0 unzips and no error. The parser then moves its Redis pointer (`<SME>.last_parsed_phil_cv_daily`) past folders that have no `EventLog.txe` and never comes back | **158** such folders in 2026 (129 with an intact zip, 32 empty, 1 truncated). **35 gaps, 146 system-days** in the last 120 days. **45 zips since 2026-05-01 hold 589,064 records that can be recovered** | collector + parser (+ backfill, Q4) |
| **I4** | **Duplicates by design.** (a) **LOD re-copies daily rows**: 2,167 of 2,168 SME01394 lod records are also in its daily files, and the whole lod file is re-parsed whenever its size changes (104,937 lod rows in 120 days). (b) **Boundary overlap**: ~75–340 records per export are stored twice. (c) **Double exports by the device**: SME20610's 11-03 zip holds the same 10-09 → 11-03 window twice (222,399 + 222,440 records). 16 captures re-cover more than a day of the previous one, 12 of them on SME14784 | a few % overall; up to 2× on single days | insight extract (Q5) |
| I5 | **No natural key.** The table's only key is `(id, capture_datetime)`. Nothing in the DB stops a re-ingest | — | insight extract (Q5) |
| I6 | **Time zones.** 10 systems have a NULL site time zone (SME20233, SME20596, SME20597, SME20600, SME20601, SME20603, SME20604, SME20610, SME20612, SME21636). `generateDateTime` then assumes `America/New_York`, so `host_datetime` may be off by 1–3 h. `host_date` / `host_time` (the wall clock) are unaffected | 10 systems, 2 of them active | none in code (Q8) |

Not a CV defect, but due soon: the newest partition is `log.philips_cv_eventlog_2026_11`. **The
`2026_12` partition doesn't exist yet.** `fse_dispatch` `add-pg-table-partitions.sql` creates
"current date + 1 month". Check it exists before 2026-12-01 00:00 UTC.

### 1.4 Content (30 days, daily exports only, 24 systems, 4.43 M rows)

| `error_type` | Rows | Codes |
|---|---|---|
| Information | 4,298,574 (97%) | 453 |
| Warning | 103,053 (2.3%) | 100 |
| Error | 29,560 (0.7%) | 162 |

- **679 technical event IDs.** Descriptions are readable English: nothing is encoded, unlike GE's
  `errortext`. 77% of rows have a `Memo` with tagged detail (`[FREE_TEXT]`, `[STATE]`,
  `[SEVERITY]`, `[FUSION_COMMAND]`, `[TEST_REPORT]`).
- **Category names have two spellings across software versions** (`Patient & Beam pos.` /
  `Patient and Beam pos.`, `Archiving & Networking` / `Archiving and Networking`). They need a
  normalising map.
- **What the log can support** (codes in `out/14_top_codes.tsv`, `out/15_exam_meta.tsv`):

| Area | Signal (code) | Systems |
|---|---|---|
| **Use** | `Command: StartFluoroscopy` (510999921); `X-Ray duration Exposure: n` (510020541); `Last run kV/mA/ms` (510610018); `Application name / Procedure name` (510020540) | 23–24 |
| **Runs** | `Run Data` (10000004): EndReason, RunLength, NumberOfPulses, Focus | 14 |
| **Exams** | `Utilization: Select acquisition examination` (540000098); `Close examination` (540000006); Auto MPPS / Exam Close / Exam Complete | 17–23 |
| **Tube and generator identity** | `Adaptation Data` (10000013: TubeSerialNumber, GeneratorSerialNumber); `Installation Configuration` (TubeType); `Tube yield`; `Applied tube protection` | 14 |
| **Generator / power faults** | MIU phase fault (10130204); mains undervoltage (10130103); ADU undervoltage (10134204); grid leakage (10112142); generator exception | 1–8 each |
| **"X-ray not possible"** | 510032770, Error: 1,027 rows, **23 systems, 312 system-days** | 23 |
| **Detector** | temperature in 0.1 °C (50001060), a numeric series; FD POST / startup | 17–23 |
| **Mechanics** | `Collision detected [axis=…]` (63001127); collimator wedge failure (40000023) | 1–12 |
| **Connectivity** | DICOM association (680000010: 53 k warnings, 1.5 k errors); archiving configuration (570000019); remote-support server not connected (830020114); `PSA died` (830020004) | 9–24 |
| **IP-PC health** | image / OS disk errors (70000119/141); POST failures (70000003/145) | 4–6 |
| **Inventory** | software version, power-on hours (already extracted to `public.logfile_event_history_metadata` by `extract_memo_data.js`) | 20 |
| Probably noise | `license checking failed` (730020000: 9,402 errors, 13 systems); UI commands (`Lowerpriority`, `StartViewing`, brake) | — |

- **Power-on hours are per disk** (70000004 `SMART Data <disk>`); `extract_memo_data.js` stores
  them as one series. That is most likely why SME00782's max is 48,764 while its most common value
  is 1,156 (CV-2a, codes Q19). Which disk stands for the system is a field-service question (§5).

### 1.5 PHI in the log

- `Command: Set<Field>` UI commands (code 540019921, category Patient Administration) log the value
  typed at the console in `Memo`. In 30 days that was: `SetPatientDateOfBirth` 13 rows,
  `SetPatientID` 13, `SetOperatorName` 13, `SetPatientHeight` / `Weight` 6 each, and
  `SetPatientType` 26. Most come from one system. Counts only, in `out/17_phi_counts.tsv`; no values
  were printed or stored outside `src/`.
- `ExaminationID` and `PatientID` also appear in `[STATE]` memos. PatientID looks encoded (24+
  base64-like characters); ExaminationID is often a timestamp (`E2026…`).
- This is already in `log.philips_cv_eventlog`, in the `log.saved_files` gzips (48 h), on disk, and
  in `~/philips_cv_evidence/src/`. The insight layer must never copy it (Q6).

### 1.6 Prod constraints for any change

- **Alert processor:** 9,138 enabled `alert.models` rows match on `description` (59 systems). It
  reads rows with `capture_datetime > now() − 30 min`. A parser change must keep `description`
  byte-faithful and keep live rows inside that window. **A backfill must not land inside it**: if
  it did, old events would raise new alerts.
- Old Philips jobs in `hhm_rpp` still hold their own copies of these files (unused since the
  2026-11-19 cutover). Prod runs `PHILIPS_CV` from `/home/prod/hhm_rpp_philips` at `:18` / `:48`.
  The Redis keys `<SME>.last_parsed_phil_cv_daily` and `<SME>.lod_EventLog.txe` are shared with it.
- The parser also feeds `alert.offline_hhm_conn` (newest `host_datetime`), `log.lod_reference`,
  `public.logfile_event_history_metadata`, and `log.saved_files`.

---

## 2. Proposed design

1. **The same pipeline as GE and Philips CT:** facts (extract) → daily (derive) → findings
   (rules, replayed with `state.js`) → `api.*` views → viewer. Each step is a pure core with tests,
   independent-SQL verification and a Codex review.
2. **Where the code lives: option C, as Philips CT §4.2 agreed.**
   - Schema in `hhm_rpp_ge`: one migration through the one runner, the scanner allowlist for
     `api.philips_cv_*`, and C1-Philips (positive selection in the GE verifiers).
   - Runtime in `hhm_rpp_philips/insight/philips_cv/`, with vendored, checksum-pinned `db.js` and
     `stage_wrapper.js`.
   - **CV goes first:** Philips CT is blocked on data, so CV builds the shared Philips plumbing that
     CT will reuse.
3. **Names:** metrics `pcv.*`, findings `pcv_*`, `findings.source = 'philips_cv'`, tables
   `insight.philips_cv_facts` / `_daily`, views `api.philips_cv_*`, kill switch
   `INSIGHT_PHILIPS_CV_ENABLED` (off by default), and a stage at the end of `PHILIPS_CV` (no new cron
   line).
4. **Facts are deduped on content, because the source has no sequence number:**
   - **Event identity** = `(system_id, host_date, host_time, sha1 of the raw record bytes)`.
   - **Occurrences** = the event's count within one export *segment*. A segment is a stretch where
     time runs newest-first without a reset, so a doubled export (I4c) splits into two segments.
     Real same-second repeats count; copies across exports, LOD and segments don't.
   - LOD rows are not used for facts.
   - Days come from the device wall clock (`host_date`).
5. **Coverage per system-day.** An export window (from its first to its last event) marks the days
   it covers. A day no export covers is shown as **no data**, never as a quiet day. This is CT's
   `coverage.js` idea, and it matters because of I3.
6. **Classification:** a reviewed code mapping (`technical_event_id` + normalised category),
   with labels taken from the readable `Description`. It is cut at about 97% of rows, and the tail
   is counted as `pcv.event` / `pcv.error` with the code as `dim`. Every code is in a rule or on the
   reviewed ignore list, the same coverage rule as GE.
7. **No PHI in `insight.*`:** no `Memo` text from Patient Administration, no ExaminationID and no
   PatientID. Exams are counted, never identified.
8. **Findings v1** (candidates, tuned by replay in CV-4):
   - an error storm against the system's own baseline;
   - recurring "X-ray not possible";
   - generator power faults (mains undervoltage, MIU phase fault, ADU undervoltage);
   - detector temperature out of its normal band;
   - DICOM / archiving failures over several days;
   - the remote-support link down for several days;
   - IP-PC disk / POST failures;
   - recurring collisions;
   - **tube or generator serial changed** (an informational event).
9. **Viewer:** a "Philips CV Insights — Internal" page in `sme_reports/philips_cv/`, on the shared
   `insights/` core. Its panels: use, errors by code, generator / tube, detector, connectivity, a
   coverage timeline.

---

## 3. Questions — AGREED 2026-11-25

You accepted every recommendation below as written on 2026-11-25. Each answer is marked
**AGREED**; the reasoning is kept as it was.

1. **Order: ingest first, or build on what's there?**
   **AGREED (recommended): ingest first (CV-1b), with the code mapping (CV-2a) drafted read-only in
   parallel.** I3 leaves whole days missing on the busiest systems (SME00446 lost 10 exports since
   May), and counts built on that would be wrong without anyone noticing. The mapping needs only the
   history, so nothing waits.

2. **Parser fix scope (CV-1b, this repo).**
   **AGREED (recommended): one change, like PCT-1b, with the simplest design that closes I1–I3:**
   - decode the file as Latin-1 and split on byte `0xE1`. That fixes I2 and keeps `Description`
     byte-faithful for the alert models;
   - a tolerant `eventlog_2` pattern: a message branch, and a `SubsystemNumber` that may hold
     anything (I1);
   - the daily pointer must never advance past a folder that has no `EventLog.txe`. Wait for it, or
     log a warning after 2 days and move on;
   - mask the value of `Set(Patient|Operator|Physician|Accession)*` commands in `Memo` before insert
     (Q6).

   This changes what new rows hold in `log.*`: real characters instead of `�`, and masked PHI.
   Before deploy, check that none of the 9,138 alert models matches on `�`. Not chosen: reusing
   PCT-1b's spool and transaction machinery. CV has no byte-offset tail to protect, so it would only
   add review surface.

3. **Collector fix (a separate session in `hhm_data_acquisition`, like PCT-C).**
   **AGREED (recommended): yes, small:**
   - each run unzips **every** daily folder that has an `Event.zip` but no `EventLog.txe`, not only
     `last_aquired_dir`;
   - unzip to a temporary name and `mv` it into place, so the parser never sees a half-written
     file;
   - log an error when a polled system can't be listed. Today that failure is silent: 18 systems in
     a 24 h window, and the only 2 errors logged come from a separate grab step.

   It ships with or before the parser fix.

4. **Backfill the missing exports?**
   **AGREED (recommended): yes, but only the 45 intact zips since 2026-05-01** (589,064 records,
   14 systems). Run them through the fixed parser, with `capture_datetime` set to the folder's
   fetch time (its mtime), never `now()`. That way the rows land in the right partitions and stay
   outside the alert processor's 30-minute window. You run it after a `DRY_RUN` rehearsal. The 84
   older zips predate the live partitions, so leave them. This writes to `log.*`, which is why it's
   your call. GE CV-1b did the same, at a smaller size (D6).

5. **Duplicates (I4): fix in `log.*`, or dedupe in the insight layer?**
   **AGREED (recommended): leave `log.*` as it is and dedupe in the extract (§2 item 4).** LOD rows exist so
   that an on-demand pull reaches alerts quickly. Changing their meaning in `log.*` touches the
   alert processor and `log.lod_reference`, for no gain to insights.

6. **PHI.**
   **AGREED (recommended):**
   - the insight layer never stores memo text, patient or exam IDs (§2 item 7);
   - mask new rows at parse time (Q2);
   - ~~raise the existing rows with whoever owns data privacy~~ **Decided by you, 2026-11-25:
     nothing is deleted.** Existing rows in `log.philips_cv_eventlog`, `archive_log` and the files on
     disk stay as they are. **Rule: no report, page, alert or export may show that data.** In
     practice: reports read only `api.*` views (never `log.*`), and nothing that reaches a reader
     carries `Memo` text, patient or exam IDs, or operator/physician names. Checked on 2026-11-25:
     `sme_reports` reads only `api.*`, `public.*`, `config.*` and `alert.models`; alert emails
     carry the system, the time and the alert name, no log text; the 3 CV alert phrases are hardware
     events. Not checked here: the avanteconnected.com system page (not in this workspace);
   - delete `~/philips_cv_evidence/src/` once the CV-1b fixtures are masked.

7. **Where the code lives, and the migration number.**
   **AGREED (recommended): option C, as CT (§2 item 2). The migration takes the next free number when CV-1
   starts.** That is 010 if CT is still blocked, and CT then takes 011. CV builds C1-Philips and the
   vendored helpers, and CT reuses them.

8. **Time.**
   **AGREED (recommended): device wall clock (`host_date`, `host_time`) for days and keys, as CT Q8.** List
   the 10 NULL time zones (I6) for whoever owns `public.sites`; don't fix them in code.

9. **Metric scope v1.**
   **AGREED (recommended):**
   - **v1 (the data shows it clearly):** errors and warnings by code; "X-ray not possible"; fluoro
     starts; exposures; runs (on the 14 systems that log `Run Data`); procedure / application mix;
     generator / power faults; detector temperature; collisions; connectivity (DICOM, archiving,
     remote link); IP-PC disk / POST; inventory (software version, tube type, tube and generator
     serial).
   - **Behind field-service confirmation (§5):** exams per day (which marker); beam-on time
     (`RunLength` units); power-on hours.
   - **Not attempted:** anything patient-level, and dose.

10. **Coverage: build for the 20 live systems now?**
    **AGREED (recommended): yes, like GE CV.** Each system joins when its exports arrive, with no code
    change. Restoring collection stays outside this plan. The §1.1 table is the starting list for
    its owner: 37 not polled (6 switched off around 2026-08-03), 11 polled but unreachable, and 8
    stale.

11. **History.**
    **AGREED (recommended): facts from 2026-05-01** (the start of the table), after the Q4 backfill, with
    uncovered days marked "no data" (§2 item 5). No backfill from `archive_log`.

---

## 4. Proposed phases

| Phase | What | Exit criteria |
|---|---|---|
| **CV-0 Decide** ✅ AGREED 2026-11-25 | this plan; your answers to §3 | answers recorded as AGREED |
| **CV-1b Ingest integrity** (this repo, plus a collector session) | Q2 parser fix; Q3 collector fix; Q4 backfill; tests on masked fixtures (`SME00001…`, lower-case `philips_cv/` folders) | on every sampled export, DB = the independent reader (rows and fields, both regex models, including `0xA0` / `\x05` records); no folder skipped (a folder without `.txe` holds the pointer); `DRY_RUN` rehearsal; Codex review closed; you deploy; 5 clean days; backfill DB = zip records |
| **CV-2a Mapping** ✅ AGREED 2026-11-25 (read-only, parallel to CV-1b) | `PLAN-PHILIPS-CV-INSIGHTS-CODES.md`: every code with label, category, rule or ignore. Mapping drafted in `PLAN-PHILIPS-CV-INSIGHTS-CODES.md` (2026-11-25): 889 codes, 17 v1 metrics, questions Q12–Q24, AGREED 2026-11-25 | mapping agreed |
| **CV-1 Schema** (`hhm_rpp_ge`) | C1-Philips; allowlist `api.philips_cv_*`; migration (Q7); `insight_writer` grant on `log.philips_cv_eventlog` (you run it) | tests; local rehearsal; review closed; you apply |
| **CV-2 Extract** | `insight/philips_cv/` rules + extract with content dedupe + backfill from 2026-05-01 | dry run = independent SQL per system × metric; every code covered; review closed |
| **CV-3 Derive** | daily (wall-clock days), coverage, capabilities, inventory, code labels | verifiers equal independent SQL; review closed |
| **CV-4 Findings** | replay history, propose rules with evidence, agree, build | replay drift 0; stored = recomputed; review closed |
| **CV-5 Stage** | stage after `PHILIPS_CV`, `INSIGHT_PHILIPS_CV_ENABLED`, `INSIGHT_*` lines in the prod `.env` (you add them) | 5 clean days; ingest unchanged with the switch off and on; replay = incremental |
| **CV-6 Viewer** | "Philips CV Insights — Internal" | as GE CT §16.4 |

**Checkpoints for your go-ahead:** ~~the §3 answers~~ (AGREED 2026-11-25); before the collector change; before the parser
change; before the backfill; before each migration; before each deploy; before every commit or
push, in any repo.

---

## 5. Field-service questions (non-blocking; collected for later, as for GE)

- Which line marks one exam: `Utilization: Select acquisition examination`, `Close examination`,
  or `Auto MPPS Complete`?
- What unit is `Run Data` `RunLength`, and why do only 14 systems log `Run Data`? (Software 8.2.x?)
- What triggers "X-ray not possible" (510032770) on 23 systems? Which causes need service?
- Power-on hours are per disk (SMART data of each IP-PC / host disk; CV-2a). Which disk's hours
  stand for the system?
- Is `license checking failed` (730020000) harmless noise?
- Is `PSA died` (108,680 warnings on 23 systems) / "Not connected to the Remote Support Server" a
  real, known remote-support outage?
- What unit is `X-Ray duration Exposure`?
- What units do the `X-Segment Statistics` counters use (UpTime and the times look like seconds;
  load units, filament wear, Energy)? Is a rising `ArcingCounter` a service trigger?
- What does `Device programming failure: X-ray Generator` (510610010) mean? 2 systems logged
  219,452 errors.
- What normal range does the detector temperature (0.1 °C units, e.g. 289) have?
- Why does SME14784 sometimes create a `daily_*` folder without writing its `Event.zip` (30 times
  in 2026, §7.10)?

---

## 6. Evidence

`~/philips_cv_evidence/README.md` maps each section above to its script and output. The scripts are
read-only: `q.js` refuses a non-read-only session, and prod files were only listed, tested or
copied.

---

## 7. CV-1b: ingest integrity (planned 2026-11-25, read-only so far)

Scope as agreed in Q2–Q4: the parser fix (this repo), the collector fix (a separate session in
`hhm_data_acquisition`), and the backfill of the 45 zips. **Nothing is built yet.** The build
starts on your go-ahead (§7.7).

### 7.1 What the CV-1b evidence added

- **The root cause of I3 is the tunnel-reset path.** `jobs/tunnel_reset/philips/philips_cv.js`
  fetches daily zips and moves the `last_phil_cv_daily` key forward, but **never unzips**. The next
  regular run unzips only `last_aquired_dir`, the newest folder. So when one tunnel reset fetches
  two or more folders, all but the newest stay zipped, and the parser then moves past them.
  Example: SME00445 on 11-12, tunnel reset at 12:40 fetched `daily_2026_11_11` and `_12`; at 13:00
  only `_12` was unzipped.
- **Regular collector runs can't overlap the parser.** 671 runs in 14 days started at :00/:30 and
  took 42 s (max 50 s), long before :18/:48 (`out/33_collector_timing.tsv`). The atomic unzip (Q3)
  is still worth doing, as cheap insurance.
- **The alert models can't be affected by the decode change.** All 9,138 are `contains` on
  `description`, with 3 ASCII phrases: `Grid smallest focus is defect`, `Gigalink lock dropped`,
  `Geometry movements partly available`. "Gigalink" is an Image Detector event, and those are the
  events `eventlog_2` drops today (I1). So **the fix restores those alerts on SME14784.**
- **PHI, exactly** (120 days, counts only, `out/32_set_values.tsv`). These commands log the typed
  value after `Execute()`:

  | Command | Rows with a value | Systems |
  |---|---|---|
  | `SetPatientDateOfBirth` / `SetPatientID` / `SetGender` | 146 / 140 / 141 | 31 / 31 / 27 |
  | `SetPatientType` / `Height` / `Weight` | 164 / 100 / 102 | 18 / 12 / 11 |
  | `SetStudyID` / `SetExaminationID` | 140 / 140 | 19 / 1 |
  | `SetOperatorName` / `SetAttendingPhysician` | 146 / 150 | 10 / 33 |
  | `SetLongReportText` (free text) | 10 | 2 |
  | `SetPatientName` | **0** (never carries a value) | 33 |

  `SetProcedure`, `SetAcquisitionProcedure` and `SetRunLocalizedProcedureName` carry procedure
  names. They aren't identifying, and the procedure mix needs them.
- **No empty or tiny `EventLog.txe`** in any 2026 daily folder, so a "don't move past a missing
  file" rule can't stall on empty files.
- **Prototype** (`~/philips_cv_evidence/cv1b/proto.js`, evidence only), compared with the
  independent reader:

  | File | Lines | Unparsed now → new | Rows that change | Masked |
  |---|---|---|---|---|
  | SME01393 daily, SME20610 daily, SME01394 lod | 118,735 | 0 → 0 | **0** | 0 |
  | SME18533 daily / lod | 28,562 / 3,956 | 0 → 0 | 2 / 2 (the `0xA0` memos, now whole) | 0 / 1 |
  | SME14784 daily (`eventlog_2`) | 4,916 | **72 → 0** | all fields equal the reference | 45 |

  Apart from the masked memo values, every field of every row equals the reference.

### 7.2 The parser change (this repo)

| File | Change |
|---|---|
| `jobs/Philips/CV/decode.js` (new, pure) | `decode_line(latin1_text)`: replaces `á` (byte `0xE1`) with `�`, so **the existing regexes and stored separators stay exactly as today**, and every other byte keeps its real character (I2). `mask_phi(line)`: replaces the value after `Execute()` with `<masked>` for the 12 commands in §7.1 (any `SetPatient*`, plus `SetGender`, `SetStudyID`, `SetExaminationID`, `SetOperatorName`, `SetAttendingPhysician`, `SetLongReportText`). It runs on the line **before** matching, so the DB, the metadata extract and the run-log notes (`first_row`, `NO MATCH FOUND`) never see the value. Empty values are left alone. `plan_folders(listing, pointer, has_txe, folder_age_h)`: the pointer rule below, as a pure function |
| `parse/parsers.js` | `eventlog_2` gets the same shape as `eventlog`: a `message` branch, an optional tail, and `SubsystemNumber: (\d+)?` followed by any text (the `\x05` case). The three "stray field" records were a `0x83` byte in `Memo`, which the Latin-1 decode already fixes. `eventlog` is unchanged |
| `jobs/Philips/CV/eventlog.js` | Streams with `encoding: 'latin1'` (still line by line, which matters for the 258 MB exports) through `decode_line` and `mask_phi`. **Pointer rule:** folders are parsed in order. At a folder without `EventLog.txe`, the run stops for that system and the pointer stays put, unless the folder is more than 48 h old (folder mtime): then it logs a warning `no EventLog.txe after 48 h, skipped` and moves on. A DB error also stops the run for that system, so no later folder moves the pointer past a failed one. A file with 0 records is logged and moved past |
| `jobs/Philips/CV/lod_eventlog.js` | the same decode and mask; nothing else (Q5) |
| `jobs/Philips/CV/__tests__/` (new) | `node --test`, with masked hand-built fixtures (`SME00001…`, no IPs, serials or names) for: `0xE1` / `0xA0` / `0x83` / `\x05`; the `eventlog_2` shapes (`\x05`, empty `SubsystemNumber`, `0x83` in `Memo`, short records); each masked command (including a value that holds `�` or has no `[UI_DEVICE_NAME]` after it), an empty value, and a procedure name left alone; `plan_folders` (missing folder < 48 h blocks, > 48 h skips, an error blocks, a new system starts at its newest folder) |

- **Latin-1, not Windows-1252.** Latin-1 is lossless and needs no ICU. It only renders bytes
  `0x80`–`0x9F` differently (3 bytes in the samples).
- **What new `log.*` rows look like:** the same as today, except that real characters replace `�`
  inside text, `eventlog_2` rows that were dropped now arrive, and the 12 commands' values read
  `<masked>`.
- **Not changed:** lod handling, duplicates (Q5), `saved_files` (48 h retention; it keeps the raw
  file), the offline upsert, and the metadata extract.

### 7.3 The collector change (separate session, `hhm_data_acquisition`, as agreed in Q3)

1. **Sweep:** at the end of each regular CV run, unzip **every** `daily_*` folder that has an
   `Event.zip` and no `EventLog.txe`. This covers the tunnel-reset path with no change to it. It
   also unzips the 129 old zips once. That's harmless: they sit before the parser's pointer, so
   they are only read by the explicit backfill (§7.4).
2. **Atomic unzip:** `parse_event_zip.sh` extracts to a temporary folder, then `mv`s
   `EventLog.txe` into place last. **The temporary folder must be outside the daily folder** (for
   example `files/<SME>/.unzip_tmp/`). The parser's 48 h skip measures the daily folder's mtime, and
   a temp folder inside it would refresh that mtime on every failed retry, so the skip would never
   fire (found while writing the CV-1b review handoff).
3. ~~**Visible failures:** log an error when `list_new_phil_cv_files` returns `null`.~~ **Dropped
   (2026-11-25, §7.10): my claim was wrong.** Listing failures are logged as warnings and queued for
   the tunnel reset and the connection status (`exec_list_dirs`). My 24 h query had filtered on text
   that those entries don't contain.
4. ~~**Check on the devices**~~ **Answered from the run logs (C4, §7.10): nothing to re-fetch.**

### 7.4 The backfill (Q4)

- **A one-off tool,** `tooling/cv_backfill.js`. Its input is the list of 45 folders
  (`out/23_recoverable_zips.tsv`, since 2026-05-01). For each folder it parses `EventLog.txe` with
  the §7.2 code and inserts the rows with **`capture_datetime` = the folder's mtime** (its fetch
  time).
- **No Redis, `saved_files`, offline upsert or metadata writes.**
- **Idempotent:** it refuses a folder when rows with that `(system_id, capture_datetime)` already
  exist.
- Every timestamp is days old, so no row lands in the alert processor's 30-minute window. All of
  them fall in existing partitions (2026-05 … 2026-11).
- **`DRY_RUN` first:** the recorded INSERT rows per folder must equal the independent reader's
  record count. Then you run it on prod.

### 7.5 Build order and checkpoints

1. The pure layer (`decode.js`, the `eventlog_2` regex) and its tests.
2. Wire it into `eventlog.js` and `lod_eventlog.js`.
3. **Oracle:** the new parse of every file in `~/philips_cv_evidence/src/` equals the independent
   reader (rows and fields), apart from masked values. Then a local `DRY_RUN` rehearsal:
   `DEV_ENV=prod DRY_RUN=1 ONLY_SME=SME01393,SME14784,SME18533 npm run philips_cv`, with the
   recorded INSERTs checked against the reader.
4. The backfill tool and its `DRY_RUN` rehearsal.
5. Codex review (`REVIEW-CV1B-HANDOFF.md` → `REVIEW-CV1B-CODEX.md`), closed once findings converge.
6. Commit (your OK), the collector session (§7.3), then deploy: **collector first** (it closes most
   of I3 on its own), the parser a day later, then the backfill.
7. Exit (§4): 5 clean days. That means no new gap in `sql/08_gaps.sql`, no `NO MATCH FOUND`, no
   errors, every new folder parsed within one run of being unzipped, and the 45 backfilled gaps
   closed.

### 7.6 Questions for CV-1b — AGREED 2026-11-25 (the recommendation in each)

- **C1. Deploy order. AGREED (recommended): collector first, then the parser a day later.** The sweep alone
  stops new I3 losses. The parser's pointer rule is a second line of defence, and shipping them
  apart keeps each change easy to read in the logs.
- **C2. The mask list. AGREED (recommended): the 12 commands in §7.1** (corrected from "14" on 2026-11-25: the list was always these 12). That is Q6's pattern plus
  `SetStudyID`, `SetExaminationID`, `SetGender`, `SetAttendingPhysician` and `SetLongReportText`,
  which the data shows carry identifying values. Procedure names are kept.
- **C3. How long a missing `EventLog.txe` blocks the pointer. AGREED (recommended): 48 h, then skip with a
  warning.** Once the sweep is in place, a `.txe` appears within 30 minutes of its zip, so 48 h only
  catches real failures. Anything skipped stays recoverable with the backfill tool.
- **C4. The 33 folders that can't be recovered. AGREED (recommended): the collector session checks
  whether the devices still hold them, and re-fetches only if they do.** No new code if they're
  gone; the gaps stay marked "no data" (§2 item 5).

### 7.7 Your go-ahead

Agree C1–C4, and I build steps 1–4 on `DEV` (uncommitted), then bring you the oracle, the rehearsal
results and the review handoff.

### 7.8 Build status: steps 1–4 done (2026-11-25, on `DEV`)

| File | What |
|---|---|
| `jobs/Philips/CV/decode.js` (new) | `decode_line`, `mask_phi`, `prepare_line`, `parse_line`, `read_lines` (streams as Latin-1) |
| `jobs/Philips/CV/folders.js` (new) | `folder_key`, `folders_to_parse`, `folder_action` (`WAIT_HOURS` = 48) |
| `jobs/Philips/CV/eventlog.js` | the decode and mask; the folder rules; stop on error; a file with no records moves on; `isLast` by position |
| `jobs/Philips/CV/lod_eventlog.js` | the decode and mask only |
| `parse/parsers.js` | `eventlog_2` as §7.2 (`eventlog` unchanged) |
| `tooling/cv_backfill.js` (new) | the §7.4 tool: `DRY_RUN`, `--apply`, `--root` for rehearsals |
| `util/dry_run.js` | the recorded-SQL file is named after `basename(argv[2])`, so a tool given a file path can record. Job names give the same file names as before |
| `jobs/Philips/CV/__tests__/` (new) | `decode.test.js` (9), `folders.test.js` (6), `eventlog_loop.test.js` (5: the real `eventlog.js` on temp folders, with the DB, Redis and logger stubbed) |

**Evidence** (`~/philips_cv_evidence/cv1b/`, README there):

| Check | Result |
|---|---|
| `node --test jobs/` | 10 of 10 files pass (3 CV, 7 CT) |
| Do the tests catch the old bugs? | the loop tests run against the **old** `eventlog.js`: 4 of 5 fail (wait, skip, stop on error, date order and saving). The fifth, a new system, is unchanged by design |
| Oracle: the repo's line pipeline on all 16 copied files vs the independent reader (strict) | **771,620 rows**, 0 dropped, 0 unparsed. The only differences: `�` as the separator inside `message` (as stored today) and the masked values (45 on SME14784, 1 on SME18533) (`02_oracle.txt`, `03_oracle_strict.txt`) |
| `DRY_RUN` of `PHILIPS_CV` (`DEV_ENV=prod DRY_RUN=1 ONLY_SME=SME01393,SME14784,SME18533`) | 79,768 recorded rows = the files' record counts, and equal to the oracle **field by field** (0 differences; `technical_event_id` is compared as a number, since the job sends `'060009920'`). No NULL `host_datetime` (`05_dry_run_vs_oracle.txt`) |
| PHI in the recorded SQL (41 MB, run-log notes included) | 106 PHI-command occurrences: 46 masked, 60 empty, **0 unmasked** |
| Backfill `DRY_RUN`, the real list of 45 folders | all 45 refused: "no EventLog.txe". That's correct until the collector sweep ships (`06_backfill_dry_45.txt`) |
| Backfill `DRY_RUN`, a scratch root (`unzip -p` from the prod zips, `cp -p`) | 3 missing exports: **29,449 rows** = the reader = the oracle (0 field differences), `capture_datetime` = the zip's export time, `lod` NULL; 1.5–2.2% already in the window (the normal boundary overlap). The control, SME01393 11-18 (already loaded), was refused: 22,751 rows already in its window (`07`–`09`) |

**Changes from §7.2–§7.4 made during the build** (for the review):
1. **No stray-field clause in `eventlog_2`.** The three "stray field" records were a `0x83` byte in
   `Memo`, which the Latin-1 decode already fixes. I1 in §1.3 is corrected.
2. **Backfill `capture_datetime` = the `Event.zip` mtime, not the folder mtime.** Unzipping
   `EventLog.txe` into a folder moves the folder's mtime to "now", which could put rows in the alert
   window. `lftp` keeps the zip's mtime, the device's export time. The tool also refuses any capture
   less than 24 h old.
3. **A skipped folder moves the pointer to itself,** so it isn't warned about every 30 minutes. A
   file with no records also moves on, with a warning. (No empty file exists today: §7.1.)
4. **Folders are compared by their date digits.** A pointer folder that no longer exists used to
   make the job re-read all history; now it reads only later folders.
5. **The mask list is 12 commands, not 14** (C2; the count was wrong, the list was not).
6. **The 2026-05 partition:** the archive job detaches "today − 6 months", so `2026_05` is likely
   detached before the backfill runs. The 14 May folders (of 45) would then fail cleanly: one
   transaction per folder, reported as refused. They stay in `archive_log`'s range, and that's
   acceptable under Q11.

**Next:** Codex review (`REVIEW-CV1B-HANDOFF.md` → `REVIEW-CV1B-CODEX.md`), then the collector
session (§7.3), then deploy in the C1 order: collector, parser a day later, backfill.

### 7.9 Codex review CV1B (2026-11-25): P1, P2 and P3, all fixed

The review (`REVIEW-CV1B-CODEX.md`, of `fb3d510`) found one P1, one P2 and one P3. All three
reproduced, and all three are fixed. Each fix has the review's own counterexample as a test, and
every new test **fails on `fb3d510`** (mutation check).

| Finding | Fix | Test |
|---|---|---|
| **P1-A** A tag inside a typed value ended the mask early (the lazy match stopped at the first ` [UI_DEVICE_NAME]`) | `mask_phi` finds the value's end from the record's **structure**: everything from `Execute()` to the record's last `�SubsystemNumber:` field (or the end of the record) becomes `<masked>`. Ambiguity over-masks, never under-masks. The "Confirmed command … Execute()" form is covered too | `decode.test.js` 10, 11 |
| **P1-B** A CR / LF / CRLF inside a value split the record before masking; the rest reached the DB or the `NO MATCH FOUND` note | `read_lines` joins a physical line that doesn't start like a record (`<category>�YYYY-MM-DD�HH:MM:SS�`) to the previous record with one space, then masks. This works for CRLF and LF files alike. **`NO MATCH FOUND` notes no longer carry raw text**: only `record_head` (category, date, time) and the length. They are capped at 20 per file plus one total (a rejected file is now retried every run, so the cap matters). The `datetime object null` notes drop the raw line too | `decode.test.js` 12, 13; `eventlog_loop.test.js` 6, 8; `lod_loop.test.js` 1: the synthetic value appears in no INSERT and no serialized log note |
| **P2** A file whose every record was rejected moved the pointer (the "no records" branch) | A non-blank file with 0 matched records logs an error `All N records rejected: stop, the pointer stays` and stops. Only a blank file moves on. LOD: an all-rejected (or blank) file is not acknowledged, and its Redis size isn't updated (explicit now; before, it relied on an empty-INSERT error) | `eventlog_loop.test.js` 7 (two runs: rejected → pointer stays; file replaced → loaded); `lod_loop.test.js` 2 |
| **P3** Overlapping backfills, or the live job, could both pass the duplicate guards | The guards and the INSERT run in **one transaction after `pg_advisory_xact_lock(hashtext('philips_cv_backfill'))`**, so a second run waits and then sees "already loaded". **The tool refuses any folder not strictly before the system's live pointer** (Redis `GET`), so the live job can never load the same folder. With no pointer it refuses on `--apply` | `folders.test.js` 7 (`before_pointer`). **The lock and transaction path can't run under `DRY_RUN`, so it has not run yet.** First `--apply`: one folder, then check |

**Re-verified after the fixes** (`~/philips_cv_evidence/cv1b/10`–`14`):
- `node --test jobs/`: 11 of 11 files pass.
- Oracle on all 16 real files: identical to §7.8 (771,620 rows; only separator rendering in
  `message` and the 46 masked values differ). No real file has a CR or LF inside a field, so the
  joining changes no real row.
- `DRY_RUN` of `PHILIPS_CV` (3 systems): 79,768 rows, equal to the oracle field by field. PHI scan
  with the structural rule: 108 occurrences, 46 masked, 62 empty, **0 unmasked**.
- Backfill `DRY_RUN`: the 45 real folders are refused (no `.txe` yet); the scratch rehearsal loads
  the same 29,449 rows; the control is refused.

**Review CLOSED 2026-11-25 (your decision):** no finding is open. The fixes answer each finding with the review's own
counterexample, and a further round would only confirm them (feedback: no confirmation-only rounds).

### 7.10 Collector session (2026-11-25, `hhm_data_acquisition` `DEV` commit `43888d9`)

**What the session found** (`~/philips_cv_evidence/sql/40`–`41`, `out/40`–`41`):
- **The tunnel-reset job runs at :10 and :40** (≤ 7 min); regular runs at :00 and :30 (≤ 50 s). They
  never overlap, so the sweep needs no "is this download finished?" rule. A half-downloaded zip
  would just fail to unzip and be retried next run.
- **C4, the 33 unrecoverable folders: nothing to re-fetch.** 30 are on SME14784, spread over every
  month through November, so this is recurring, not history. For SME14784 `daily_2026_11_17` the
  device answered `550 Event.zip: The system cannot find the file` on **158 tries over 6 days**
  (1,458 such answers from July to November). The device created the daily folder and never wrote
  its zip. That's a question for field service (§5). The other three are one each on SME21636,
  SME11713 and SME13529 (the truncated zip; not polled).
- **§7.3 item 3 dropped** (see there).
- **A side bug, not changed:** the tunnel-reset path hard-codes `phil_cv_21_lod.sh` (FTP), even for
  the 12 SFTP (`phil_cv_22`) systems.

**The change (two items):**

| File | Change |
|---|---|
| `read/sh/Philips/parse_event_zip.sh` | **Atomic.** Extracts into `files/<SME>/.unzip_tmp.<daily>.<pid>`, **outside** the daily folder, then `mv`s the files in, `EventLog.txe` last. Any failure (damaged zip, no `EventLog.txe` in the zip, `unzip` dying mid-write) publishes nothing, leaves the daily folder's mtime unchanged (which the parser's 48 h rule relies on), and removes the temp folder. Guards against a missing folder, an empty argument, or a folder without `Event.zip`. The old "newest `Event.zip` under `$1`" `find` is gone: each folder holds one zip |
| `util/tools/phil_cv_unzip_sweep.js` (new) | `folders_to_unzip` (pure) and `scan_system_folder`: every `daily_*` folder with `Event.zip` and no `EventLog.txe`, oldest first |
| `jobs/hhm/philips/philips_cv.js` | At the end of each regular run, the sweep unzips every pending folder, **whoever fetched it**. This replaces the unzip of only `last_aquired_dir` and of this run's folders. The re-fetch of a zip missing from `last_aquired_dir` is unchanged |
| `read/__tests__/parse_event_zip.test.js`, `util/tools/__tests__/phil_cv_unzip_sweep.test.js` (new) | 10 jest tests: byte-identical output to the pre-change script (pinned to `aa68ceb`); rename (new inode); the three failure cases keep the mtime and leave no temp; argument guards; sweep selection; `run_phil_cv` sweeping two tunnel-reset folders while the device is unreachable |

**Verified:**
- `npx jest read/__tests__ util/tools/__tests__`: 61 of 61 pass (PCT-C's 51 + 10).
- Against the pre-change code, 7 of the 10 fail. The 3 that pass are by design: sweep selection
  (new code), scan (new code), and the truncated zip, which the old script also refused, though in
  place.
- On copies of 4 real zips: `EventLog.txe` is byte-identical to `unzip -p`, with the same files and
  no temp left (`cv1b/15_collector_unzip_real.txt`).

**What the first deployed run does** (**superseded by §7.13: this count was wrong**): it unzips the **123** pending old zips on polled systems once
(41 MB compressed, 868 MB uncompressed; 1.1 TB free). They are all behind the parser's pointers, so
the live parser ignores them; the backfill reads them. Only 1 of the 45 backfill folders is on a
system that isn't polled (SME11925). It needs a one-off unzip with the same script (§7.11).

**Next:** Codex review (`hhm_data_acquisition/REVIEW-CV1B-COLLECTOR-HANDOFF.md`; committed before it, at your request),
then deploy (C1: collector first, parser a day later, then the backfill).

### 7.11 Deploy runbook (C1 order; you run each step, I check each one read-only)

| Step | Where | What | My check afterwards |
|---|---|---|---|
| **Day 1: collector** | your machine, then the server | **before you pull: I run the sweep's own selection read-only on the prod disk and report the count and size (§7.13).** Then promote `hhm_data_acquisition` `DEV` → `STAGING` → `PROD`; then `sudo -u prod git -C /home/prod/hhm_data_acquisition pull` | after the next :00/:30 run: the pending folders inside the 30-day window (6 on 2026-11-25) have `EventLog.txe`, and the 2,551 older ones are untouched; no `.unzip_tmp.*` left; no new unzip errors; regular-run time still under the next :10 |
| **Day 2: parser** | the server | if it's December: `log.philips_cv_eventlog_2026_12` exists. Promote `hhm_rpp_philips` `DEV` → `STAGING` → `PROD`; then `sudo -u prod git -C /home/prod/hhm_rpp_philips pull`. No `.env` or cron change | after the next :18/:48 run: rows per system as before; no `NO MATCH FOUND`; no errors; the pointers move. Then 5 clean days (§7.5 step 7) |
| **Backfill** (after day 2) | the server, in `/home/prod/hhm_rpp_philips` | 1. unzip every listed folder that has no `EventLog.txe` yet (the sweep only covers folders fetched in the last 30 days, §7.13; 39 of the 45 today): `sudo -u prod /home/prod/hhm_data_acquisition/read/sh/Philips/parse_event_zip.sh /home/prod/hhm_data_acquisition/files/<SME>/<folder>` per folder (I give the exact list). 2. `sudo -u prod env DRY_RUN=1 node tooling/cv_backfill.js <list.tsv>` (I prepare the list then, from the live pointers). 3. `--apply` on **one** folder (the lock-and-transaction path has never run, §7.9). 4. `--apply` on the rest | **before 3 (§7.12):** each folder's window from the `DRY_RUN` output overlaps both neighbouring loaded exports (a cut historic zip would leave a gap; such a folder is held back). After 3 and 4: rows = the reader's record count per folder; the gaps in `sql/08_gaps.sql` closed; nothing in the alert window. The 2026-05 folders are refused if that partition is detached by then (§7.8 item 6) |

### 7.12 Codex review CV1B-COLLECTOR (2026-11-25): two P2 and one P3, all fixed

The review (`hhm_data_acquisition/REVIEW-CV1B-COLLECTOR-CODEX.md`, of `43888d9`) found 0 P1, 2 P2
and 1 P3. All three reproduced, and all three are fixed. Each
finding has a test, and every one of those tests **fails on `43888d9`**.

**New evidence:** the entry names of all **9,940** `Event.zip` files on disk since mid-2025
(`~/philips_cv_evidence/out/42_zip_entries.txt`): 9,690 hold `EventLog.txe` + `EventLogSystem.txe`;
163 add `EventLogSecurity.txe`; 82 hold `EventLog.txe` only; 5 are unreadable. No folders, no dot
files, nothing else.

| Finding | Fix | Tests |
|---|---|---|
| **P2-1** A failed publish could refresh the daily folder's mtime on every retry. The companion was moved in before `EventLog.txe`, and a nested `Trace/` could fail forever, so the parser's 48 h skip never fired | `parse_event_zip.sh` publishes an **allowlist** (the evidence above): `EventLog.txe` **first**, then `EventLogSystem.txe` / `EventLogSecurity.txe` if present. If the primary `mv` fails, the daily folder is untouched. Once the primary is in, the sweep never selects the folder again, so a companion failing afterwards is only reported on stderr (exit 0). Nothing else in the zip is published | `parse_event_zip.test.js`: a failed primary `mv`, twice, leaves the mtime unchanged both times; a failed companion still publishes the primary and the sweep skips the folder; a zip with `Trace/` next to an existing non-empty `Trace/` |
| **P2-2** A cut transfer could leave a valid-looking zip prefix at `Event.zip`, which was unzipped and never repaired | `phil_cv_21.sh` / `phil_cv_22.sh` download into `files/<SME>/.incoming.<daily>.<pid>` (next to the daily folder) and `mv` the zip in **only after `lftp` succeeds and the file is non-empty**. A failed transfer leaves nothing at `Event.zip`, doesn't touch the daily folder, and is fetched again later. The `lftp` commands, the exit status and stderr on failure are unchanged, so the wrapper classifies outcomes as before. **Historic zips** (fetched by the old scripts) aren't vouched for by this: they reach the DB only through the backfill, and §7.11 now checks that each one's window overlaps both neighbouring exports before `--apply` | `phil_cv_grab.test.js` (stub `lftp`, both scripts): finished; **a cut transfer whose bytes are a valid zip → nothing published, mtime unchanged, and the next complete transfer is published, swept and unzipped with the new content**; 550; `lftp` exit 0 with an empty or missing file |
| **P3** Dot entries were dropped silently | Covered by the allowlist (the policy is now explicit and tested) | the allowlist test (`.export-info`, `other.bin` not published) |

**Re-verified:** `npx jest read/__tests__ util/tools/__tests__`: **74 of 74** (PCT-C 51 + 23). On
the 4 real zips, `EventLog.txe` is byte-identical to `unzip -p`. A real 3-file zip publishes all
three files, identical to `unzip -p`, with no temp left.

**Review CLOSED 2026-11-25 (your decision):** no finding is open, and each fix is shown on the review's own counterexample.

### 7.13 Day 1 stopped before its first run: the sweep would have unzipped 2,557 old zips (2026-11-25)

**What happened:**
1. You pulled `1c71e97` on prod at 15:34:45 UTC.
2. My pre-run baseline then found **2,557** pending zips on the 39 polled systems, not the 123 I had
   predicted. I had counted 2026 folders only, but the sweep has no date limit. That is 797 MB
   compressed and **13.4 GB uncompressed**: 2,436 from 2024–2025 (data no parser or backfill reads)
   and **21 unreadable**, which the sweep would retry and log every run, about 1,000 errors a day.
3. **You rolled prod back** to `aa68ceb` at about 15:38, before the 16:00 run. I checked from the
   refs: prod is on `aa68ceb`; no temp folders. **No run executed the new code**, so nothing was
   unzipped.
4. The remote `PROD` branch stayed at `1c71e97` (no force push) until the fix was promoted:
   `60e91aa` is now on `DEV`, `STAGING` and `PROD` (fast-forwards), so a prod pull takes the windowed
   sweep.

**Fix (`hhm_data_acquisition`, `util/tools/phil_cv_unzip_sweep.js`):** the sweep takes only folders
whose **daily folder mtime** (the local fetch time) is within **30 days**. It does not use the date in
the folder's name: a system back after weeks offline has old-named folders fetched today, and those
must still be unzipped. **The pre-pull check (§7.11 day 1), run with the module itself on the prod
disk at about 15:50 UTC:** it selects **6** pending zips, **18 MB** uncompressed, 0 unreadable
(SME00445 ×2, SME00446 ×2, SME02531, SME11677; `~/philips_cv_evidence/out/51_sweep_selection_prepull.json`).
All 6 are on the backfill list. A shell estimate with whole-day ages had said 8; the two SME18532
folders are just over 30 days old. The other
backfill folders are unzipped explicitly in the backfill step (§7.11, step 1).

**Tests:** 75 of 75 (the window: a 400-day and a 31-day folder out, exactly 30 days in, an old name
fetched today in; the scan skips an old pending folder; the runner never touches a 2025 folder). The
window and scan tests fail on `1c71e97`.

**Lesson:** size a first run on the real disk with the code's own selection rule, before the pull,
not after. That check is now in the day-1 row of §7.11.

### 7.14 Day 1 done: the collector on prod (2026-11-25)

You pulled `60e91aa` at about 15:43 UTC. All 5 changed files on prod are byte-identical to `DEV`. I
checked read-only (`~/philips_cv_evidence/out/52`–`55`):

| Check | Result |
|---|---|
| Before the run: the **deployed** module's own selection on the prod disk | 6 folders: SME00445 `daily_2026_10_27`, `daily_2026_11_11`; SME00446 `daily_2026_11_11`, `daily_2026_11_19`; SME02531 `daily_2026_11_23`; SME11677 `daily_2026_11_02` |
| The 16:00 run (`4bdc443f`) | 16:00:08 → 16:00:51 (**43 s**; the last 4 days in the same slot: 41–44 s) |
| Unzips | 6 calls, 6 published (`EventLog.txe` + `EventLogSystem.txe`, at 16:00:31), **0 unzip errors** |
| Older pending zips | 2,557 → **2,551**: nothing outside the window was touched |
| Temp / staging folders left | **0** |
| Run-log warnings / errors | **41** (39 listing warnings + 2 unreachable systems, SME00467 and SME02548), against 43 every day before. The 2 fewer are the old code's "cannot find Event.zip" unzip error on those 2 unreachable systems, which the sweep doesn't produce |
| The 16:18 `PHILIPS_CV` parser run (still the old parser) | 46 warnings, 0 errors, 0 inserts, as every run today. No rows arrived for the 4 systems since 16:00: the 6 folders sit behind its pointers. They are for the backfill (§7.11) |

**Before day 2 (2026-11-26):** I check that every collector run since 16:00 was like this one, and
that any folder fetched since then got its `EventLog.txe` within one run. Then the parser:
promote `hhm_rpp_philips` and pull (§7.11).

### 7.15 Day 2 done: the parser on prod (2026-11-30)

Before the pull I checked (read-only, `~/philips_cv_evidence/out/56`–`57`): every collector run since
2026-11-25 16:00 was like the first (236 of 236 slots; 0 unzip errors; the same 2 unreachable systems;
listing warnings 17–39, all from the known 39 systems); the 30 folders fetched since all had
`EventLog.txe` within 20 min; 2,551 old pending zips untouched; 0 temp folders. It was not yet
December, so the §7.11 partition precondition did not apply.

You promoted `bda000d` (`DEV` → `STAGING` → `PROD`) and pulled at **14:03:15 UTC**. Prod's
`eventlog.js` is byte-identical to the commit. Checks (`out/58`, `59`, `62`, `63`):

| Run | Result |
|---|---|
| 14:18 | 0 errors, 0 `NO MATCH FOUND`, 0 inserts (no `.txe` published since 13:47). 46 warnings: the usual 38 lod "File not found" + **8 one-time skips** ("No EventLog.txe after 48 h"): all 2024–2025 folders (2 empty, 6 with old zips), none on the backfill list. The old code warned on them every run; the pointer now moves past them |
| 14:48, 15:18 | 0 errors, 38 warnings (lod only), 0 inserts: the skips did not repeat |
| 15:48 | **First insert: 4,341 rows = the 4,341 lines of that `EventLog.txe`**; pointer `daily_2026_11_23` → `daily_2026_11_30`; 0 `NO MATCH FOUND`; 0 `U+FFFD` in description or memo. **One ERROR, pre-existing (below)** |

- **Not a change from before:** the old code also took only folders after the pointer. In the 48 h
  before the pull no (system, folder) was inserted in more than one run.
- **Run-log note:** each insert logs "Successful Insert" twice (`CALL` and `DETAILS`); count rows, not
  entries.
- **Known, pre-existing ERROR (decided 2026-11-30: it does not count against the 5 clean days):**
  `extract` "Cannot generate an INSERT from an empty array". `extract_memo_data.js` (unchanged since
  its first version) throws when a file has memos but none holds `COMMERCIAL_VERSION:` or
  `Power-On Hours:`. One system's weekly export always does that: the same error on 11-03, 11-09 and
  11-23 under the old code. It runs after the rows are stored and the pointer moved, so nothing is
  lost. **Fix later:** a one-line guard (`if (!data.length) return;`), with the next deploy.
  **Built 2026-12-02:** the guard, plus `processing/date_processing/phil_cv/__tests__/extract_memo_data.test.js`
  (no match → no insert, no ERROR; matches → one insert; insert failure still ERROR). Removing the guard
  reproduces the prod error in the test. Ships with PROD-STEPS step 5 (Philips promote/pull after the gate).
- **From 2026-12-01 00:00 UTC:** insert errors from the missing December partition are expected (not
  ours; for you to pass to the odd-jobs owner). Each is an ERROR, the system stops and its pointer
  stays, so nothing is lost. They are reported as partition errors, and the 5 clean days count from
  when the partition exists.

### 7.16 Backfill prepared (2026-11-30, read-only)

You decided on 2026-11-30 to run the backfill this week: it is part of the 5-clean-days exit (§7.5
step 7), not after it. Checked read-only (`~/philips_cv_evidence/sql/66` → `out/66_backfill_prep.tsv`,
disk → `out/66_backfill_disk.tsv`):

| Check | Result |
|---|---|
| The 45 folders (`cv1b/backfill_list_45.tsv`, unchanged) on the prod disk | all present; every `Event.zip` tests intact; capture (zip mtime) 2026-05-01 … 2026-11-23: 14 in May, 31 later |
| `EventLog.txe` | 6 have it (the day-1 sweep), **39 need step 1** (`cv1b/backfill_unzip_39.tsv`) |
| Already loaded (rows at the folder's capture second) | 0 of 45 |
| Live job past the folder (a newer daily load for that system) | 45 of 45 (2 systems last loaded in August, still after their folder) |
| Records | 589,064 (as §1.3) |

Lists: `cv1b/backfill_list_45_20261130.tsv` (steps 2 and 4), `cv1b/backfill_first.tsv` (step 3:
SME00446 `daily_2026_11_11`, 1,720 records, unzipped by the deployed sweep, a November capture).
`DRY_RUN` writes the would-be INSERTs to `dry_run_output/` in the prod checkout (gitignored; the same
content as the zips beside it); I read only its stdout summary.

**Steps 1–2 done (you, 2026-11-30 ~19:05 UTC):** 39 unzipped, 0 failed, 45 of 45 have `EventLog.txe`,
no temp left. `DRY_RUN` (`cv1b/16_backfill_dry_45_prod.txt`): records = the reader's count on **45 of
45**; **41 accepted, 361,011 rows**; 4 refused by the coverage guard (> 10% of the file's records
already in its window): SME20596 `daily_2026_08_05` (222,223 of 222,717 already in: in effect already
loaded, not a gap), and three small partial overlaps: SME00445 `daily_2026_08_17` (418 of 1,134),
`daily_2026_10_27` (326 of 3,022), SME11724 `daily_20260925` (385 of 1,180). **§7.12 check
passed** (`sql/67` → `out/67_backfill_neighbours.tsv`): every accepted folder reaches the export
before it and the one after it (0.0 h on both sides; the first May folder of 2 systems has no earlier
export). Step 3: `cv1b/backfill_first.tsv`; step 4: `cv1b/backfill_list_rest_40.tsv` (359,291 rows).

**Steps 3–4 done (you, 2026-11-30):** step 3 inserted 1,720 rows (ids contiguous, 0 null datetimes,
0 `U+FFFD`, nothing in the alert window; `out/68`). Step 4 inserted 358,065 rows in 39 folders and
refused SME01227 `daily_2026_05_11`: its window starts 26 s before the end of `daily_2026_05_08`,
loaded earlier in the same run, which lifted its covered rows from 82 (DRY_RUN) to 159, over the 10%
guard. **Loaded: 40 folders, 359,785 rows = what the tool reported, 0 mismatches** (`sql/69` →
`out/69_backfill_after.tsv`). **Gaps left since 2026-05-01 (> 1 h between consecutive exports): 30.**
Four of them are exactly the four held-back folders' windows (SME00445 08-14→08-17, 72 h, and
10-26→10-27, 24 h; SME01227 05-08→05-11, 72 h; SME11724 09-24→09-25, 18 h): the coverage guard
refused folders that **do** close real gaps (their covered rows are edge overlap with neighbours). The
other 26 have no intact zip (the 45 were every intact zip since 2026-05; §7.10 C4). SME20596
`daily_2026_08_05` is not a gap.

**The 4 held-back folders loaded (you, 2026-11-30):** `ddbea88` adds `--allow-covered <list>` (up to
50% already covered, for listed folders only; tests in `tooling/__tests__/cv_backfill_guard.test.js`).
Promoted `DEV` → `STAGING` → `PROD` and pulled on prod (tooling and docs only; the live parser files
byte-identical to `bda000d`). `DRY_RUN` and `--apply` with `cv1b/backfill_allow_covered_4.tsv`:
6,562 rows, 0 refused; in the DB each folder = its records, ids contiguous, 0 null datetimes, 0
`U+FFFD` (`sql/70` → `out/70`). **Gaps left since 2026-05-01: 26, none of them recoverable**
(`out/71_backfill_final_gaps.tsv`). **Backfill DONE: 44 folders, 366,347 rows**; SME20596
`daily_2026_08_05` not loaded (already in, 99.8%).

---

## 8. CV-1 schema and CV-2 extract: design (drafted 2026-11-30, read-only; for review)

**Status:** Q25–Q31 AGREED 2026-11-30 (§8.8); Codex round 1 answered and Q32–Q35 AGREED (§8.9); Codex round 2 answered, Q36–Q38 AGREED, body revised to match, **review closed** after the measurement (§8.10). A design for Codex to review while CV-1b runs its 5 clean days (you chose to plan in
parallel, 2026-11-30). **The gate (changed by you, 2026-11-30):** build, tests, local rehearsals
and reviews go ahead now; nothing of CV-1 or CV-2 reaches prod (no pull, migration, grant or `.env`
line) before day 2's 5 clean days and the backfill (§7.11, §7.16). C1-Philips (GE CT verifiers only)
may go to prod earlier, once its review closes. Target: CV-1 and CV-2 live early in the week of
2026-12-07. Evidence: `~/philips_cv_evidence/sql/60`, `61` →
`out/60_cv12_design_facts.tsv`, `out/61_segment_shape.tsv` (read-only, counts only). It builds on
§2 (design), §3 Q1–Q11, the codes plan (Q12–Q24) and the GE pipeline as built (`hhm_rpp_ge`
migrations 007 and 009, `insight/cv/`, `insight/mri/`).

### 8.1 What the design has to respect (measured 2026-11-30)

| Fact | Consequence |
|---|---|
| `insight.schema_migrations` on prod: 1–9 (009 = GE MRI, 2026-11-18) | CV takes **010** (Q7: CT is still blocked; CT takes 011) |
| GE CT's three verifiers count shared catalog rows **by exclusion**: `insight/verify_facts.js` and `insight/derive/verify.js` (`metric_key NOT LIKE 'cv.%' AND NOT LIKE 'mri.%'`), `insight/findings/verify.js` (`left(finding_key,3) <> 'cv_' AND left(…,4) <> 'mri_'`) | the first `pcv.*` catalog row fails the GE CT stage's verify gate. **C1-Philips** (§8.3) must be live on prod first |
| GE CV and MRI select their **own** prefix (`LIKE 'cv.%'`, `left(…,3) = 'cv_'`, `'mri.'`, `'mri_'`) | `pcv.` / `pcv_` never match them. `left('pcv.x',3) = 'pcv'`, not `'cv.'` |
| GE CV and MRI **rehearsals** fingerprint the non-own part of `metric_catalog` and `finding_catalog` (`CT_SQL` in `insight/cv/stage.js`, `insight/mri/stage.js`), inside one `REPEATABLE READ` transaction; **live stages don't** (corrected in round 1, §8.9) | a `pcv.*` catalog write can't abort a live GE run. Catalog rows by migration is an **ownership choice** (Q26: one writer, reviewed version changes), not a safety need |
| The runner's scope is `insight.*` + `api.ge_c[tv]_*` (`migrations/lib/sqlscan.js`, `catalog.js`); MRI (009) left its `api` views to its viewer phase | CV-1 can be **tables only**, with no runner change (Q25) |
| `insight_writer` can read `public.systems`, `public.sites`, `insight.*`; **not** `log.philips_cv_eventlog`, **not** `public.logfile_event_history_metadata` | two grants you run, as GE C2 (the runner refuses grants on `log.*` / `public.*`) |
| Source `log.philips_cv_eventlog`: ~41 M rows, monthly partitions by `capture_datetime` (2026-05 … 2026-11), primary key `(id, capture_datetime)`, indexes on `(system_id, capture_datetime)`, `(system_id, host_datetime)`, `capture_datetime` | an id watermark over the primary key, as GE. **No December partition yet** (not ours) |
| The archive job (`fse_dispatch` odd-jobs `archive-partitions.sql`, run by hand by its owner) detaches **the month 6 months before the day it runs**. 2026-05 is still attached today | history in `insight` starts at the oldest month still attached when CV-2 runs (Q28). Facts survive a later detach |
| One export per `(system_id, capture_datetime)` group, `lod` false. November: 268 groups, 3.92 M rows, median 7,073, max 444,839 (`out/61`) | the extract works a whole group at a time |
| In id order (= file order) device time runs newest-first in **227 of 268** groups. It goes **up** 58 times: 52 by ≤ 1 h (31 by ≤ 1 s), 6 by > 1 day, **none between** (`out/61`) | a rise is where the newest-first order breaks. **Its size says nothing about its cause** (round 1, P2-3): whether the stretch after it is a copy is decided by content (Q33, §8.4) |
| 3.06 M of 3.92 M rows (78%) have the same second as the row before | "same second" is normal; identity needs the content (§8.4) |
| The day-2 parser changes what new rows hold: real characters instead of `�` (I2), masked `Set*` memos (Q6), records `eventlog_2` used to drop (I1) | exports straddling the day-2 boundary must still dedupe: identity uses only fields both parsers set the same (Q32; I2 also lost `subsystem_number` and `thread_name` in old rows) |
| CV-2a counts (May–Nov, deduped): about **6.2 M facts** over the 17 v1 metrics, ~0.9 M a month (a Warning in a named metric gives two facts: `pcv.warning` and, e.g., `pcv.connectivity`) | facts partitioned by month, as GE MRI |

### 8.2 CV-1: migration 010 (`hhm_rpp_ge`, new objects only)

| Object | What |
|---|---|
| `insight.philips_cv_facts` (+ id sequence, 2 indexes) | One row per **counted occurrence × metric × dim** (§8.4). Columns: `system_id`, `host_local` (device wall clock = `host_date + host_time`), `event_hash` (bytea, §8.4), `occurrence` (int ≥ 1), `metric_key` (FK `metric_catalog`), `dim`, `code_key` (text: the `technical_event_id`, or `os:<source>` for uncoded rows), `error_type` (`Error` / `Warning` / `Information` / NULL), `value_num`, `status` (its second's counting status: `exact` / `resolved` / `added` / `split` / `edge`, §8.4, Q36), `rule_version`, `source_id` + `source_capture_datetime` (a source row of the view it came from, no FK; internal only), `extracted_at`. **Unique key** `(system_id, host_local, event_hash, occurrence, metric_key, dim)`: one report emits 19 `pcv.tube_counter` dims and up to 2 `pcv.inventory` dims (round 1, P1-1). A system-day's facts are **rebuilt** when a new view of that day arrives (Q37), not only added to. `CHECK (metric_key LIKE 'pcv.%')`, `CHECK (occurrence >= 1)`. **Partitioned by month on `host_local`, 2026-05 … 2028-12, no default** (as MRI): a fact outside is skipped and counted. **No text column:** no description, no memo, no `attrs` (§8.6) |
| `insight.philips_cv_exports` | One row per export group read, key `(system_id, capture_datetime)`: `rows_read`, `max_id`, `stretches`, `days_touched`, `skipped` (jsonb counts: no time, before 2026-05-01, outside partitions, lod, frozen day), `rule_version`, `extracted_at`. Not partitioned (a few thousand rows a year). The reconciliation (§8.4) compares it with the source |
| `insight.philips_cv_export_spans` | **The coverage source** (§2 item 5; round 1, P2-6): one row per stretch, `(system_id, capture_datetime, stretch)` → `lo`, `hi` (device wall clock, clipped to device days ≥ 2026-05-01), `id_lo`, `id_hi`. CV-3 builds covered days from the **union of spans**, never from one window per group. The extract maps a source row to its stretch through `id_lo` / `id_hi` when it rebuilds a day (Q37) |
| `insight.philips_cv_days` | One row per `(system_id, local_day)` the extract has built: seconds per status (`n_exact`, `n_resolved`, `n_added`, `n_split`, `n_edge`), `views`, `frozen` (+ `frozen_touches`), `rule_version`, `rebuilt_at`. **The accuracy source** for CV-3 and the viewer (Q36) |
| `insight.philips_cv_daily` | As `ge_mri_daily`: `(system_id, local_day, metric_key, dim)` → `n` (> 0), `value_sum / min / max / last`, `first_at / last_at`; `pcv.%` CHECK. Built in CV-3; created here so CV-1 is one migration, as GE |
| `insight.philips_cv_codes` | As `ge_mri_codes`: `code_key` → normalised category (Q21), group, error type, **label: fail closed** (Q35): the reviewed label from the codes plan (built into `rules.js`), else `<group> code <n>`; **never text taken from the data**. `n`, `systems`, first / last seen, `rule_version` |
| `insight.metric_catalog` rows | **17 `pcv.*` rows** (codes plan §1: key, label, unit, category, value kind, `customer_visible` false, `rule_version` 1). In the migration, not upserted at run time (Q26, an ownership choice). **Category (Q39, AGREED 2026-11-30):** 001's CHECK allows only `utilization / tube / reliability / compliance / environment / inventory`, so the viewer group can't be the category; it lives in `philips_cv_codes.viewer_group`. As GE: runs, exposure runs, fluoro starts, procedures → `utilization`; error, warning, event, X-ray not possible, user faults, generator faults, collisions, connectivity, remote link, IP-PC → `reliability`; temperature → `environment` (gauge, °C, model-specific); tube counters → `tube` (counter, model-specific); inventory → `inventory` (text) |
| Grants | `insight_writer`: DML on the six tables, USAGE / SELECT on the sequence. **You run separately:** `GRANT SELECT ON log.philips_cv_eventlog, public.logfile_event_history_metadata TO insight_writer` |
| Not in 010 | `api.philips_cv_*` views and the runner scope (CV-6, Q25); `finding_catalog` rows (CV-4, by a later migration); a clock table (CV-3 decides, as GE) |

**Tests (no DB, `node --test migrations/test`):** 010 creates exactly its objects; the only rows it
writes are the 17 `pcv.*` catalog rows; no `log.*`, `public.*`, `alert.*`, GE CT / CV / MRI name;
`010.down` drops exactly what 010 created and deletes exactly those 17 rows; 001–009 checksums
unchanged. **Rehearsal:** a local PostgreSQL 14 throwaway DB with the real runner: 001–010 up,
`roundtrip`, in-scope diff `+N -0 ~0` (no existing object changed), the writer refused DDL, a
`cv.` key refused by the `pcv.%` CHECK, two dims under one occurrence both kept. **The runner refuses 010** unless the three GE CT verifiers in its own checkout export `PHILIPS_AWARE = true` (Q26, §8.3); tested both ways.

**Built 2026-11-30** (`hhm_rpp_ge`, uncommitted at writing): `migrations/010_philips_cv_schema.sql` / `.down.sql`
(42 objects: the six tables, 32 monthly facts partitions 2026-05 … 2028-12, sequence, 3 indexes; the 17
catalog rows; the grants), `migrations/lib/philips_gate.js` + the call in `run.js` (before any
expected-state check), `migrations/test/m010.test.js` (8 tests: exact objects, the 17 rows typed from the
codes plan, partitions, keys and statuses, no text column, grants, down, 001–009 checksums = **prod's
`insight.schema_migrations`** read 2026-11-30, the gate both ways); `m009.test.js`'s file list limited to
≤ 009. All 27 GE suites pass. **Rehearsal** (PG14 throwaway, the real runner, stubs from prod's column
metadata; `~/philips_cv_evidence/cv12/m010/`): 001–009 applied; **010 refused on a pre-C1 checkout**;
`roundtrip` +145 then down restored all 519 catalog objects; `up` dry run and `--apply` +145 -0 ~0, no
lock on protected objects; 25 of 25 behaviour checks as `insight_writer`; `down --to 9` left 0 `pcv.*`
rows, 0 relations. Noted: `insight_writer` has DML on `metric_catalog` since 003 (GE CV / MRI upsert
their rows), so "one writer" for `pcv.*` rows is by code, not by grant.

**Codex review 010 (2026-12-01, `REVIEW-010-PHILIPS-CV-CODEX.md` in this repo; commit `dfd5dea`): no P1,
P2 or P3; 47 of 47 tests passed. Closed in one round.** Nothing in 010 blocks the prod apply once the
gate is met (day 2's 5 clean days, the backfill, C1 on prod: all as §8.7). Two notes, not defects, carried
into CV-2 (§8.4, §8.5):
- **The gate attests the runner's own checkout**, not processes already running. Prod has one checkout
  (`/home/prod/hhm_rpp_ge`, C1 since `70b541f`, 2026-11-30); apply from it.
- **Text columns are not database allow-lists** (`code_key`, `dim`, `label`, `exports.skipped`). The
  extract must enforce them: reviewed or generic labels (Q35), typed dims (allow-listed procedure names,
  hashed serials), counts-only skip reports. CV-2's tests check each.
- `down` deletes rows in the shared `insight.metric_catalog`, so it can wait on GE catalog writers; the
  runner's 5 s lock timeout and single transaction make that a clean refusal, not a partial down.

### 8.3 C1-Philips (`hhm_rpp_ge`, before 010 is applied)

- **The change:** GE CT's three verifiers select CT catalog rows **positively**, from the CT rule
  registry's own keys, instead of excluding `cv.` / `mri.`. Each exports `PHILIPS_AWARE = true`
  (as `CV_AWARE`, `MRI_AWARE`). That covers `pcv.*` now and `pct.*` later (CT plan §4.2).
- **Tests:** each verifier passes with `pcv.*` and `pct.*` catalog and finding rows present, and
  still fails on a missing or changed CT row (the old tests, plus foreign rows).
- **Order, enforced (Q26; round 1):** C1-Philips is committed **before** 010 in `hhm_rpp_ge`, and
  `migrations/run.js` refuses to apply 010 unless the three verifiers in its own checkout export
  `PHILIPS_AWARE = true`. You apply 010 from `/home/prod/hhm_rpp_ge` after the pull that brings both,
  so the code that runs the GE CT stage is the code that was checked. I also check the prod checkout
  read-only before the apply. **Why:** 010 writes the `pcv.*` catalog rows, and the current CT
  verifiers would count them.
- **Built 2026-11-30** (`hhm_rpp_ge`, uncommitted at writing): `insight/ct_scope.js` holds CT's key
  **families** (a key's first segment: 18 metric, 9 finding), written out, not computed; the three
  verifiers select `split_part(key, sep, 1) = ANY(families)` and export `PHILIPS_AWARE`; CT findings'
  log-only "not in the registry" list is scoped the same way. Families, not exact keys, so a stale row
  inside a CT family still fails the checks. Tests: all 26 GE suites pass (counts unchanged;
  `ct_scope.test.js` 10, replacing `cv_scope.test.js`); 13 mutations killed; local PG14 with
  `standard_conforming_strings = off`. **On prod (read-only, `~/philips_cv_evidence/sql/72`): the old and
  new selectors pick the same rows** (0 differences; 39 of 71 metric rows, 13 of 29 finding rows).
- **Codex review C1-PHILIPS** (`REVIEW-C1-PHILIPS-CODEX.md`, of the working tree): **P1-1** HEAD was not
  C1 (it wasn't committed yet): a process point, answered by the commit. **P2-1 accepted, fixed:**
  families computed from the registries would drop a family when its last rule is retired
  (`inventory.product`, `air_calibration_overdue` are alone in theirs), hiding the stale row; the lists
  are now written out and a family leaves only by a reviewed edit after cleanup; a retirement test.
  Codex also corrected the handoff: GE CV / MRI **stage** fingerprints run only in rehearsal, in one
  `REPEATABLE READ` transaction. **Review closed** (findings converged; no confirmation round).

### 8.4 CV-2: the extract (`hhm_rpp_philips/insight/philips_cv/`)

**Event identity** (Q32, Q38; refines §2 item 4; round 1, P2-1 and P2-2; round 2, P2-1):
- `event_hash = sha256` of the normalised tuple `(system_id, host_date, host_time, error_type,
  num_1, technical_event_id, normCategory(category), norm(description), channel_id, module, source,
  line)`, plus `norm(message)` for uncoded rows;
- `norm` maps every character outside printable ASCII (including `�`) to `?`, collapses white
  space and trims;
- **out of the identity:** raw memo (masked `Set*` values after day 2, I2 bytes before), the typed
  memo output (Q38), and `subsystem_number` and `thread_name` (I2 lost both in old rows). Two events
  that differ only in those fields count as two occurrences of one identity;
- **memo reports (Q38; the 3 memo codes only):** each row carries its typed output (dim → value:
  counters with their unit hash, serial hashes, tube type). Within one `(system, second, identity)`,
  all outputs from all views are grouped into **reports**, fullest first (most dims, then a fixed
  canonical order): an output joins the first report it agrees with on every dim both hold, else it
  starts a new report. A report's facts are the union of its outputs, so the fuller copy wins (an old
  copy truncated by I2 is contained in the new one: one report, 19 facts). Different values for the
  same dim ⇒ two reports. Counting (below) uses `(identity, report)`;
- **to verify before it is relied on:** that `message` on uncoded rows, and every field in the tuple,
  is set the same by the old and the new parser (compatibility fixtures with the known I2 loss, §8.5).

**Stretches, views and counting** (Q36; replaces Q33's copy test and the across-group `max`; round 2,
P2-2, P2-3, P2-4):
- an export group is read in id order (= file order) and cut into **stretches** at every point where
  device time goes **up**. Each stretch runs newest-first;
- a **view** of a second `s` is one stretch, from any group, whose `[lo, hi]` contains `s`: **whole**
  if `lo < s < hi`, **edge** if `s` is its `lo` or `hi`. Its content is the multiset of identities it
  holds at `s`, possibly empty. **Every view is treated the same way, whatever group it came from**,
  so the count doesn't depend on how files were packaged into captures;
- **count** per identity at `s` = the larger of (the sum over the distinct **maximal** whole contents,
  maximal = not strictly contained in another whole content) and (the largest edge content); at a
  **`split`** second, the largest content of any view, whole or edge (Q36 "split ⇒ the max"; §8.12 P2-2).
  Nested whole views are one snapshot seen more or less completely (copies, a copy with delayed
  rows, an old-parser loss): the largest is taken. Whole views that are **not nested** (`{X,Y}` vs
  `{X,Z}`) are two real periods: they add. The count is a function of the **set** of views, so
  arrival order doesn't matter;
- **status** of `s`, stored on its facts and counted per day in `philips_cv_days`:

  | Status | When | The count is |
  |---|---|---|
  | `exact` | every whole view holds the same content | exact, within limit (a) |
  | `resolved` | whole views nested, not all equal | the largest; limit (a) |
  | `added` | two or more maximal whole views | their sum; limit (b) |
  | `split` | one group sees `s` in two or more stretches, one of them at an edge (round 2, P2-3: an out-of-order row), or an edge view holds what no whole view holds | a **lower bound** |
  | `edge` | no whole view | a **lower bound** (A+B / B+C gives 2, not 3) |

- **documented limits:** (a) a clock step whose revisited second holds content nested in (or equal
  to) the other visit is taken as one snapshot: real repeats counted once; (b) a copy in which the
  device **rewrote** a row looks like two periods: its shared rows count twice. Nothing in the source
  tells these apart; the status says which seconds they can affect. Measured on November (§8.10):
  **99.91% of seconds exact**;
- facts are `occurrence = 1 … count` per `(event_hash, metric, dim)`, reports in their order.

**Rebuild per system-day** (Q37; replaces "occurrences only grow"; round 2, P2-2):
- a batch's new (or re-read) groups **touch** the device days their spans cover (≥ 2026-05-01, inside
  the facts partitions). Each touched `(system_id, local_day)` is **rebuilt**: read every source row
  of that system-day whose group has an exports row (memo only for the 3 codes), map each row to its
  stretch through the spans' `id_lo` / `id_hi`, apply the rules above, then **diff** with the stored
  facts: delete what is no longer produced, insert what is new, leave equal rows (id, `extracted_at`)
  alone; update the `philips_cv_days` row. In the batch's transaction. A later, cleaner export can
  therefore **correct** an earlier result, and the 45-zip backfill is just more views;
- rows of a group not yet extracted are ignored until that group is; its batch rebuilds the day again;
- **frozen days:** a day is frozen once any group holding a view of it is in a capture month that is
  no longer attached (the extract reads the attached partitions from the catalog at start). A frozen
  day is never rebuilt, so a detach never lowers or changes its counts; a later touch is counted
  (`exports.skipped`, `days.frozen_touches`), never applied quietly. Expected near zero: exports reach
  back weeks, the detach six months (measured in the dry run);
- cost: November had **1.03 views per second** (710,101 views of 691,017 seconds; `out/65`), so a
  rebuild reads little more than the rows it adds. Rows read per row extracted is reported by the dry
  run.

**Classification:** `rules.js` = `cv2a/mapping.js` as agreed (Q12–Q24), first match wins. Rows that
give no fact (noise, trace, ignore list) still count toward spans and the code table. **Labels fail
closed (Q35):** reviewed labels only (§3/§4 of the codes plan), else `<group> code <n>`. Every `dim`
is checked against its metric's closed vocabulary or format (codes, `os:<source>` from the reviewed
source list, the procedure allow-list, `tube_serial=<10 hex>`, `tube_type=<v>` from a reviewed list,
version strings by pattern), not with the template `residual()`.

**What it reads (PHI minimisation, Q31):** the source `SELECT` returns `memo` **only** for codes
10000012, 10000013, 10000015 (tube type, serials, tube counters: no patient data, codes plan Q14,
Q18); for every other row the query returns NULL in its place, so Patient Administration memos
never reach the process. `description` is read (classification needs it) and never stored: only
codes, fixed dim words, allow-listed procedure names (Q23) and serial hashes leave the process.

**Batches and watermark** (round 1, P2-4): `insight.job_state` row `philips_cv_extract`,
`watermark_id`. Each batch takes whole export groups with rows above the watermark, `lod` false, up to
about 50k rows (a larger group goes alone). **The watermark only advances to (the lowest id of any
visible unread row) − 1**, so a group whose ids interleave with a larger one is never jumped over
(Query A: 0 interleaved of 3,010 today; not guaranteed). Spans, the exports row, the rebuilt days' facts
and `philips_cv_days` rows, and the watermark move in **one transaction**. A newer `rule_version`
goes through an explicit re-extract tool that rebuilds every unfrozen day, not the regular path (as
GE); frozen days keep the version they were built with.

**Late commits** (Q34; round 1, P2-5): capture age can't fence a commit, so:
- **the backfill tool's lock:** the extract holds `pg_advisory_lock(hashtext('philips_cv_backfill'))`
  while it reads and writes. A backfill transaction (which takes the same key) has either committed
  before the read or starts after it;
- **the live parser:** in CV-5 the stage runs at the end of `PHILIPS_CV`, after its own inserts, in the
  same process. A manual `--apply` can overlap a live run; the reconciliation catches that;
- **daily reconciliation:** per group on the attached months, the source's `(rows, max id)` against
  `philips_cv_exports`; any group missing or different is re-read, whatever its capture age. A
  re-read replaces that group's spans and rebuilds the days it touches (Q37), so it can also correct.

**Skipped, and counted in `skipped`:** rows with no `host_date` / `host_time`; device days before
2026-05-01 (Q11); days outside the partitions; `lod` rows (Q5).

**Inventory software version (Q19):** read from `public.logfile_event_history_metadata` (the second
grant), emitted as `pcv.inventory` `sw_version=<v>`. That table repeats observations (51,974 rows,
30,278 distinct `(system_id, host_datetime, value)`; `out/64`), so these facts take
`event_hash` = sha256 of `(system_id, host_datetime, value)`, `occurrence` 1, `host_local` =
`host_datetime` in the system's zone. Its own id cursor and the same late-commit rules; details in the
build.

**Files** (new): `rules.js`, `mask.js`, `identity.js` (pure: normalise, hash, memo reports),
`count.js` (pure: stretches, views, counts, statuses, occurrences), `extract.js` (pure: a system-day's
rows + spans → facts + day row; the fact diff), `load.js` (DB I/O), `verify.js`
(independent SQL, §8.5), `cli.js` (`--dry-run` default, `--apply`), `db.js` (vendored from
`hhm_rpp_ge`, byte-identical, checksum test). No stage hook and no `stage_wrapper.js` until CV-5.

**Where `--apply` runs:** `/home/prod/hhm_rpp_philips` as `prod`, with the `insight_writer` login.
That repo's prod `.env` has no `INSIGHT_*` lines (cutover README). You add `INSIGHT_PG_USER` /
`INSIGHT_PG_PW` at CV-2, not CV-5; nothing runs them until you call the CLI, and
`INSIGHT_PHILIPS_CV_ENABLED` stays absent (off) until CV-5 (Q29).

### 8.5 CV-2 checks and exit criteria

| Check | How | Pass |
|---|---|---|
| Unit tests (Node 16, `node --test`) | identity (non-ASCII, `�`, white space, memo / typed output / `subsystem_number` / `thread_name` ignored); **Codex's counterexamples, round 1:** a duplicated 30-min window counted once, a 2 h clock step back counted twice, A+B / B+C → `edge`, a subset vs a full export in both orders with dims and values asserted; **round 2:** a truncated old 10000015 copy and its full new copy in both orders → **19** facts (P2-1); a copied window plus one delayed row → X once, Y once, `resolved`, and a wrong earlier result corrected by a later clean export (P2-2); the five-row out-of-order input → X once, `split` (P2-3); `{X,Y}` / `{X,Z}` within one group and across two, both orders → X twice, `added` (P2-4); two reports with conflicting counter values → two reports; two files in one capture; every case **independent of arrival order and of capture packaging**; rebuild twice → identical rows, unchanged rows keep their id; a frozen day untouched and its touch counted; 19 tube-counter dims and 2 inventory dims all kept; watermark frontier with interleaved groups, a batch limit and a restart; memo NULL outside the 3 codes; labels and dims fail closed; rules = `mapping.js` on the CV-2a fixtures | all pass; each test fails under a matching mutation |
| Independent SQL | `verify.js`: per (system, metric, dim), the fact count computed **in SQL** from the source (its own normalisation, stretches by `lag()`, its own views and statuses; `~/philips_cv_evidence/sql/65` is its first form) with code lists **typed from the codes plan §1**, not generated from `rules.js`. It agrees with the extract's contract; the **synthetic tests above** are what show the contract counts real events (round 1: two implementations of one formula prove only the formula) | equal on every cell of a `--dry-run` over the November exports (read-only, prod) |
| Old and new parser | the compatibility fixtures (I2's lost fields), every system's adjacent old/new exports, and the 45 backfill folders against the live exports they overlap | 0 extra facts from overlaps |
| Accuracy | on all attached months: seconds and rows per status (November, §8.10: 0.09% of seconds not `exact`), frozen touches, rows read per row extracted | measured and reported before `--apply`; you decide if any is too high |
| PHI | no text column; every `dim` matches its closed vocabulary / format; every label is reviewed or generic | 0 exceptions |
| Rehearsal | local PG14: 001–010, the writer role, masked source rows (`mask.js` on description, memo NULL) plus **synthetic populated 3-code memos**; `--apply` twice | second run adds 0; watermark and exports consistent; a failure mid-batch leaves nothing |
| Prod | after 010 and the grants: `--dry-run`, then `--apply` on one system, then all | dry run = independent SQL; facts = dry run; then the regular path waits for CV-5 |

### 8.6 PHI (Q6), point by point

- No text column in any CV table; `attrs` is left out on purpose (GE MRI keeps one).
- `event_hash` is a hash of content that includes `description`, and some descriptions hold
  exam IDs (510020540). It is never in an `api` view, never in a report, and it is not a key
  anyone outside the extract uses.
- **Code labels fail closed** (Q35; round 1, P2-7: `mask.js` lets an alphabetic `PatientName = …`
  value through with 0 residual hits): reviewed labels only, else `<group> code <n>`. No text from
  the data is stored. Dims come from closed vocabularies and formats.
- Memo reaches the process only for the 3 codes, and only their typed fields leave it (Q31).
- Rehearsal data is masked before it reaches the local DB; exactness is checked on prod with
  read-only dry runs, never by copying rows out.

### 8.7 Order (each step after the previous one; you decide each)

1. Codex review of this design: round 1 → `REVIEW-CV12-DESIGN-CODEX.md` (answered §8.9); round 2 →
   `REVIEW-CV12-DESIGN-CODEX-2.md` (answered §8.10). **Closed 2026-11-30**; CV-2's code review
   checks the build against §8.4 and the tests in §8.5.
2. Build now (steps 3–5 up to "commit"); the gate (day 2's 5 clean days and the backfill, §7.11)
   applies to the prod steps only, except C1-Philips's pull.
3. C1-Philips in `hhm_rpp_ge`: build, tests, review, commit (before 010); you pull on prod (allowed
   before the gate); I check.
4. 010: build, tests, rehearsal, review, commit (**done: `dfd5dea`, review closed 2026-12-01, §8.2**);
   you apply (`status`, `up`, `roundtrip`, `up --apply`) after the gate (~2026-12-05 14:03 UTC); I check
   read-only. Then the two grants (you).
5. CV-2: build, tests, rehearsal, review, commit; `--dry-run` on prod (read-only) = independent
   SQL, and the accuracy numbers (§8.5) for you to accept; `INSIGHT_*` lines added by you; `--apply` one system, then all.
   **November dry run on prod (2026-12-02, 09d505e, run early from the local checkout as the read-only login;
   `~/philips_cv_evidence/out/82b_*`): PASS, ACCEPTED by you.** 0 diffs in 4,531 fact cells (509,966 facts)
   and 734 status cells; seconds exact 846,551 / resolved 381 / added 99 / split 120 / edge 53 = 0.077% not
   exact (§8.10 measured 0.09%); worst day 1 of 2 seconds; 1.025 rows read per row; 0 frozen touches;
   extract 2 min 44 s + SQL 6 min 15 s. The first attempt (`out/82_*`, 12-01) was killed at logout before
   its SQL finished: Node resets SIGHUP, so `nohup` doesn't protect it; long runs start with `setsid -f`.
   Jul–Oct (the other attached months, `sql/84`): one month per run, `scripts/dry85.sh` → `out/85_*`
   (2026-12-02 14:25–15:10 UTC): **all four PASS, 0 diffs** (fact cells 6,798 / 5,841 / 4,683 / 4,258; status
   cells 1,142 / 900 / 831 / 738); not exact 0.022% / 0.030% / 0.036% / 0.027%; rows read per row 1.027–1.049;
   0 frozen touches; worst day each month a 1-second day; slowest month July: extract 6 min + SQL 9 min.
   August: 2,477 rows before 2026-05-01 skipped by design (Q28) and one span of 93 days. **Jul–Oct ACCEPTED
   by you 2026-12-02.**
   **§8.5 "old and new parser", prod part (2026-12-02, read-only, `sql/87`–`89` → `out/87`–`89`):** old =
   id < 136,925,670 (first day-2 group, 11-30 15:48); new = day-2 live + the 44 backfill folders. On every
   system-day a new-parser export has rows, every pair of exports with rows in one device second compared on
   the extract's identity: new-live/old 3,993 pair-seconds (16,964 rows): 3,983 equal, 5 nested, 5 not
   nested; backfill/old 980: 959 / 13 / 8; baseline new/new 246: 241 / 2 / 3. The unmatched rows differ in
   code, description, channel, module, source and line (different events in one second, an export-boundary
   effect seen between two new-parser exports too), except **one uncoded backfill/old row that differs only
   in `message`**: the only possible parser-made duplicate, ≤ 1 fact in 5 months. **ACCEPTED as met by you 2026-12-02.** Unit-test
   part: the compatibility fixtures (§8.11). It does not explain November's 381 `resolved` seconds (only 18
   nested old/new pair-seconds).
   **November's 381 `resolved` seconds explained (2026-12-02, `sql/90`–`91`, generated from `VERIFY_SQL`'s own
   CTEs; reproduces 381 exactly):** **345 are the repeated 01:00 hour of 2026-11-01, when US daylight time
   ended** (9 systems): the device clock goes 01:59 → 01:00, so one export holds two stretches over that hour,
   and a second with rows in only one of them is a nested (empty) view → `resolved`, counted once = right.
   The other 36: 5 system-days, one hour each (clock steps). 378 of 381 are empty views (no count effect);
   3 are partial copies (≤ 3 rows possibly undercounted). All in old-parser exports. Why only November: the
   other months have no fall-back hour. **Known and accepted by design** (device wall clock is the time
   axis, so the fall-back day has 25 hours); recurs each first Sunday of November (next 2027-11-07); the
   spring change skips an hour and creates no overlap. No code change.

### 8.8 Questions (Q25–Q31) — AGREED 2026-11-30

You accepted the recommendation in every question on 2026-11-30. Each answer is marked
**AGREED**; the reasoning is kept.

- **Q25. `api.philips_cv_*` views now or with the viewer?** **AGREED (recommended):** **with the viewer (CV-6),
  as GE MRI.** CV-1 stays tables-only and needs no runner change; reports can't read anything CV
  until the views exist, which suits the PHI rule.
- **Q26. Metric catalog rows: by migration, or upserted by the extract (GE CV / MRI)?**
  **AGREED (recommended):** **by migration (010).** *(Reason corrected in round 1, §8.9: GE stages
  don't fingerprint the catalog live, only in rehearsal. Kept as an ownership choice: one writer,
  reviewed version changes; the runner now enforces C1 first.)* The extract
  checks the catalog equals its registry (keys and versions) and refuses otherwise. Cost: a rule
  version change needs a migration.
- **Q27. Segment threshold.** *(Superseded by Q33, §8.9: copies by content.)* **AGREED (recommended):** **a rise of more than 1 h starts a segment.** November
  shows rises of ≤ 1 h (52) or > 1 day (6), nothing between. Re-measured on all months in CV-2's
  dry run; a rise between 1 h and 1 day is reported, not guessed.
- **Q28. History start.** **AGREED (recommended):** **2026-05-01 if that partition is still attached when CV-2
  runs, else the oldest attached month; no `archive_log` read (Q11).** Earlier days show as no data.
  Not ours to change: the archive job's timing.
- **Q29. Credentials for `--apply`.** **AGREED (recommended):** **you add the `INSIGHT_*` lines to the Philips
  prod `.env` at CV-2**, with the kill switch absent. Not chosen: inline environment variables (they
  land in shell history).
- **Q30. Identity without memo, with normalised text.** *(Superseded by Q32, §8.9.)* **AGREED (recommended):** **yes** (§8.4). Without it,
  every export that straddles day 2 double-counts the overlap, and the 45-zip backfill (old-form
  rows) overlaps new-form rows the same way.
- **Q31. Memo read only for 3 codes.** **AGREED (recommended):** **yes** (§8.4): the source query returns NULL
  instead of memo for every other code, so Patient Administration text never reaches the extract.

### 8.9 Codex review CV12-DESIGN, round 1 (2026-11-30): one P1, seven P2 — answers and proposed changes

The review (`REVIEW-CV12-DESIGN-CODEX.md`, of `e021b72`) found **P1-1 and P2-1…P2-7, no P3**. I
checked each against the code and ran its two queries read-only (`~/philips_cv_evidence/sql/64` →
`out/64_review_queries.tsv`): **group id intervals overlapping: 0 of 3,010** (today's inserts are
sequential; nothing guarantees it); **metadata: 51,974 rows, 30,278 distinct
(system, `host_datetime`, value), 21,696 repeats**, key `(id, system_id)` only. **Codex is right
that §8.1's fingerprint claim is wrong:** the non-own catalog fingerprint (`insight/cv/stage.js`
`CT_SQL`) runs only in `rehearse_stage`, inside one `REPEATABLE READ` transaction; a live GE stage
never runs it.

| # | Finding | Answer | Change (✱ = changes an AGREED answer, needs your OK) |
|---|---|---|---|
| P1-1 | The facts key has no `dim`: one 10000015 report emits 19 `pcv.tube_counter` facts and one 10000013 report 2 `pcv.inventory` facts under the same key; `DO NOTHING` keeps one | **Accepted** | `dim` joins the unique key: `(system_id, host_local, event_hash, occurrence, metric_key, dim)`. Rehearsal with synthetic, populated 3-code inputs: every dim survives, a second pass inserts 0 |
| P2-1 | I2 (old UTF-8 path) also lost `subsystem_number` and `thread_name`, which §8.4 hashes: one event, two hashes across day 2 | **Accepted** (reproduced by Codex with the repo's regex) | ✱ Q30: identity uses only fields the parser sets the same before and after day 2 (Q32 below). `subsystem_number`, `thread_name` and raw memo are out. I1's recovered rows are new events, not copies |
| P2-2 | `max` per identity undercounts partial overlaps (A+B / B+C → 2, not 3); `message` (uncoded content) and `num_1` are missing from the identity; an occurrence number has no fixed payload, so the first payload wins | **Accepted.** In practice the loss is at export **edges**: an export's first and last second can be cut, its inner seconds are whole | ✱ Q32: identity adds `num_1`, `message` (uncoded rows) and, for the 3 memo codes only, a digest of the rule's typed output (counters, serial hashes, tube type). So different values = different identities, and the payload is fixed by the key. Counting contract: exact where some view holds the second whole; a **lower bound, flagged**, where the second is only ever at an edge |
| P2-3 | A time rise is not proof of a replay: a duplicated 30-min window isn't split (counts twice); a 2 h clock step back is split (real repeats count once) | **Accepted** | ✱ Q27 → Q33: replace the 1 h threshold with a **content test**. At every rise, the stretch that follows is a copy only if, for each second it shares with what the export already holds, its rows are a sub-multiset of the rows already there. Copy → max (once). Not a copy (clock step, out-of-order write) → its rows add. Both counterexamples become acceptance tests. Residual limit, documented: a clock step whose repeated seconds happen to hold identical content is taken as a copy |
| P2-4 | Whole groups alone don't make a safe id watermark (interleaved ids) | **Accepted, build** | the watermark advances only to `(lowest id of any visible unread row) − 1`; batch-limit and restart test with interleaved groups. Query A: 0 today |
| P2-5 | Capture age can't fence a late commit (an old-capture backfill committing after a newer insert) | **Accepted** | Q34: (a) the extract takes the backfill tool's advisory lock (`philips_cv_backfill`) while it reads, so a backfill transaction is either committed before the read or starts after it; (b) a **daily reconciliation** compares per-group source counts (`system_id, capture_datetime → rows, max id`) on the attached months with `philips_cv_exports` and re-reads any group missing or different, whatever its capture age. In CV-5 the stage runs after `PHILIPS_CV`'s own inserts, in the same process |
| P2-6 | One window per group invents coverage between two files in one capture (`eventlog.js` takes one capture time per run) | **Accepted** | coverage source = **spans**: one `(lo, hi)` per newest-first stretch, in `insight.philips_cv_export_spans`; clipped to the accepted history (device days ≥ 2026-05-01). CV-3 builds days from the union of spans |
| P2-7 | `mask.js` passes `PatientName = <alphabetic>` with 0 residual hits; labels from the data are open-ended | **Accepted** | Q35: **labels fail closed.** A code's label comes from the reviewed codes plan (§3/§4 tables, built into `rules.js`); a code not in it gets `<group> code <n>`, no text from the data. Dims are checked against each metric's closed vocabulary or format (codes, allow-listed procedures, `tube_serial=<10 hex>`, versions), not with the template `residual()` |
| Q5 / Q26 | C1 order rests on the runbook | **Accepted** | ✱ Q26 keeps "catalog by migration" as an ownership choice (one writer; version changes reviewed), with the corrected reason. **Enforced order:** C1 is committed before 010 in `hhm_rpp_ge`, and the runner refuses to apply 010 unless the three CT verifiers in its own checkout export `PHILIPS_AWARE = true`. You apply 010 from the prod checkout after the pull that brings both |
| Q9 | Capture months vs device dates | **Accepted** | two separate limits: device days ≥ 2026-05-01 (Q11), and capture months still attached (Q28); a detached month is "no data", never a quiet day |
| Q10 | Metadata key | **Accepted, build** | software-version facts dedupe on `(system_id, host_datetime, value)`, its own id cursor, the same late-commit rules |

**Questions — AGREED 2026-11-30** (you accepted the recommendation in Q32–Q35 and the corrected Q26):

- **Q32 (✱ replaces Q30). Identity and accuracy.** *(Memo digest superseded by Q38, accuracy
  contract refined by Q36, §8.10.)* Identity = `(system, host date and time,
  error type, num_1, code, normalised category, normalised description, channel, module, source,
  line)` + `normalised message` for uncoded rows + a digest of the rule's typed memo output for the
  3 memo codes. Count = exact where some view holds the second whole; otherwise a lower bound, and
  the day records how many seconds were edge-only. **Recommended: yes.** The build measures the
  edge-only share on all months before CV-2 is applied, and the viewer shows it. **AGREED 2026-11-30.**
- **Q33 (✱ replaces Q27). Copies inside one export by content, not by a time threshold.**
  *(Copy test superseded by Q36, §8.10: views compared by nesting, the same in and across groups.)*
  **Recommended: yes**, with both Codex counterexamples as tests. **AGREED 2026-11-30.**
- **Q34. Late commits:** the shared advisory lock with the backfill tool, and a daily reconciliation
  by group. **Recommended: yes. AGREED 2026-11-30.**
- **Q35. Labels fail closed** (reviewed labels only, generic otherwise), dims checked by closed
  vocabularies. **Recommended: yes. AGREED 2026-11-30.**
- **Q26 (✱ reason corrected):** keep catalog rows by migration, with the runner refusing 010 until
  C1 is in the same checkout. **Recommended: yes. AGREED 2026-11-30.**

**Round 2:** these change the counting rule (§8.4), so a second, narrow round on the revised §8.4–8.6
is worth it: not a confirmation round, a review of new design. Scope: Q32–Q35 and P1-1's key.

### 8.10 Codex review CV12-DESIGN, round 2 (2026-11-30): four P2 — answers, measurement, closed

The review (`REVIEW-CV12-DESIGN-CODEX-2.md`, of `965d2ec`) found **P2-1…P2-4, no P1 or P3**, each a
concrete counting failure of the round-1 rules. All four are right. They have one root: the rules
claimed **exact** counts in cases the source can't decide, and they treated a view differently
depending on which group it came from. Patching case by case wouldn't converge, so the rule itself
changed (Q36–Q38), and the review closes on a measurement instead of a third round.

| # | Finding | Answer | Change |
|---|---|---|---|
| P2-1 | The typed-memo digest in the identity splits an I2-truncated old 10000015 copy from its full new copy: **20 facts for 19 counters** | **Accepted** | Q38: the typed output leaves the identity; outputs are grouped into **reports** (agree on every shared dim ⇒ one report, the fuller wins; conflicting values ⇒ two). Test: both orders → 19 |
| P2-2 | A copy with one delayed row fails the all-or-nothing copy test, so **every** copied row counts twice; and since counts only grow, a later clean export can't correct it | **Accepted** | Q36: nested whole views are one snapshot (largest taken, `resolved`). Q37: a touched system-day is **rebuilt** from all its views, so a later export can correct. One rule, no "sub-multiset" vs "equal" wording left |
| P2-3 | An out-of-order row splits a second across two stretches of one group with no whole second shared: the fallback takes `max`, loses a real repeat, and neither accuracy flag sees it | **Accepted** | Q36: status **`split`** (lower bound) when one group sees a second in two stretches with one at an edge. The five-row input is an acceptance test |
| P2-4 | Within a group `{X,Y}` / `{X,Z}` adds; across groups it was always `max`: the count depended on capture packaging | **Accepted** | Q36: every view is treated the same, whatever its group; non-nested whole views **add** (`added`). Tested within and across groups, both orders |

**Statuses.** The rule A you agreed named four statuses; the build has five, because "ambiguous"
had two directions: `added` (a sum, which overcounts if a copy had a row rewritten: limit (b)) and
`split` / `edge` (lower bounds). Keeping them apart lets the viewer say which way a count may be off.

**Measurement** (read-only, counts only, never selects memo: `~/philips_cv_evidence/sql/65` →
`out/65_count_status.tsv`; 69 s). November device seconds, views from November capture groups, the
identity of §8.4 (rule C: no memo):

| Status | Seconds | Rows | Systems | System-days | One group / across groups |
|---|---:|---:|---:|---:|---|
| `exact` | 690,381 | 3,247,063 | 24 | 483 | 677,956 / 12,425 |
| `resolved` | 381 | 845 | 12 | 14 | 372 / 9 |
| `split` | 119 | 811 | 20 | 54 | 100 / 19 |
| `added` | 98 | 513 | 22 | 43 | 64 / 34 |
| `edge` | 38 | 217 | 24 | 38 | 37 / 1 |
| **All** | **691,017** | **3,249,449** | 24 | 483 | 710,101 views (1.03 per second) |

- **Not exact: 636 seconds of 691,017 (0.09%), 2,386 rows of 3.25 M (0.07%).** Lower bounds
  (`split` + `edge`): 157 seconds, 1,028 rows. Possible overcount (`added`): 98 seconds, 513 rows.
  Each status touches at most 54 of the 483 system-days. The worst single day's share wasn't
  measured; the dry run reports it per system-day.
- Day-2 boundary: so far one new-parser export (1,690 seconds); 2 of its seconds overlap an older
  export (1 `exact`, 1 `split`). Too few to judge; the old/new parser check in §8.5 stays.
- Limits of this number: November only; limit (a) can't be seen in content at all. CV-2's dry run
  re-measures on all attached months (§8.5 accuracy row).

**Closing the review.** Round 1 found 8, round 2 found 4, all in the counting rule. The rule now
makes no claim the source can't support, and the cases it can't decide are 0.09% of seconds,
recorded per second and per day. Further rounds of design text can't move that number. **Closed**;
the CV-2 code review checks the build against §8.4 and the §8.5 tests, including every
counterexample from both rounds.

**Questions — AGREED 2026-11-30** (you agreed A, B, C and "measure first"):

- **Q36 (✱ replaces Q33's copy test and the across-group `max`; refines Q32's accuracy contract).
  Rule A: every view of a second is treated the same way, whatever group it came from:** nested ⇒
  the largest; not nested ⇒ they add; edge-only or split ⇒ the max, as a lower bound. Every second's
  status stored; seconds per status per day. **AGREED.**
- **Q37 (✱ replaces "occurrences only grow"). Rule B: rebuild per touched system-day**, diffed
  against the stored facts, in the batch's transaction; a day freezes once a month holding one of its
  views is detached. **AGREED.**
- **Q38 (✱ replaces Q32's typed-memo digest). Rule C: memo payload is not identity**; outputs grouped
  into reports, the fuller wins, conflicting values are two reports. **AGREED.**

### 8.11 CV-2 built (2026-12-01, `insight/philips_cv/`)

**Files:** `rules.js` (`cv2a/mapping.js` lines 22–280 verbatim, plus registry, closed dims, fail-closed labels,
memo codes), `identity.js`, `count.js`, `extract.js` (pure), `load.js` (DB), `verify.js` (independent SQL),
`cli.js`; `labels_reviewed.js` and `verify_lists.js` generated from the codes plan by `tools/`;
`procedure_allow.js` and `mask.js` from `cv2a/`; `insight/db.js` vendored byte-identical (at `insight/`, not
`insight/philips_cv/`: it finds `.env` through `__dirname/..`). No stage hook, no `stage_wrapper.js`.

**Tests** (`node --test insight/philips_cv/test/`, Node 16, no DB): 51 tests, every §8.5 unit case (both
Codex rounds' counterexamples in both orders and both packagings; rebuild twice; correction by a later
export; frozen day; 19 + 2 dims; watermark frontier with interleaving, a batch limit and a restart; memo
NULL outside the 3 codes; labels and dims fail closed; classifier = `mapping.js` on all 261,857 CV-2a rows;
db.js checksum). **Mutations: 28 of 28 killed** (one equivalent mutant removed by simplifying `span_days`).

**Rehearsal** (local PG14, `~/philips_cv_evidence/cv12/cv2/README.md`): 001–010 with the real runner;
127,010 masked rows of 3 systems (memo never selected), 72 synthetic 3-code memos. Dry run = independent
SQL on 556 fact cells and 26 status cells, 0 differences. A failure in batch 2 leaves batch 1 only; resume;
verify PASS; a second `--apply` adds 0 (ids and `extracted_at` unchanged); a frozen day is untouched and its
touch counted; reconcile re-reads a changed group; every stored dim inside its closed vocabulary. Found and
fixed on the way: the verify SQL ran 10+ minutes on nested loops over CTEs (row estimates of 1); it now
runs with `SET LOCAL enable_nestloop = off` in its read-only transaction (23 s for the sample).

**Prod facts read for the build** (read-only, counts only, `~/philips_cv_evidence/sql/76`): no fractional
and no NULL host times in November; memo codes only on Information rows. **The 2026-05 and 2026-06 source
partitions are no longer attached** (oldest: 2026-07), so CV-2's history starts at July (Q28); the dry run
on prod measures what the first attached month misses.

**Decisions taken in the build — AGREED 2026-12-01 (you accepted A1–A8 as built):**

| # | Point in §8 | Default built |
|---|---|---|
| A1 | Who writes `philips_cv_codes`? (§8.2 "as `ge_mri_codes`", built by GE's derive) | CV-3, not CV-2. `label()` is built and tested now |
| A2 | Q38 would merge two outputs that share no dim (biplane units in one second) into one report: double counts | An output joins a report only if it shares ≥ 1 slot and conflicts on none; an empty output joins the first. For `pcv.inventory` the slot is the field (`tube_serial`), the value the whole dim |
| A3 | "tube_type from a reviewed list": no list exists (Q14 never read values) | `mapping.js`'s format check. **Read 2026-12-01 (approved; `~/philips_cv_evidence/sql/79` → `out/79`, tokens and counts only): one token on the attached months, `MRC`, 1,454 rows on 21 systems; 0 fail the format, 0 lack the field.** The format check stays; a new token shows as a new dim |
| A4 | Rows of one identity can differ in raw text (`�` vs the real character) | Classify the normalised text, so facts are a function of identity |
| A5 | Collision axis, `os:<source>` dims and uncoded `code_key` are text from the data | Closed lists (6 axes; the 46 sources of codes plan §5); else `other` / `os:other` |
| A6 | sw_version: no capture time for `source_capture_datetime`; late commits | Re-read the whole metadata table each run (52k rows), insert-only, dedupe on sha256(system, host_datetime, value); `host_local` = `host_datetime` in `sites.time_zone_id` (default `America/New_York`, the parser's); `source_capture_datetime` = `host_datetime`. No cursor |
| A7 | `philips_cv_days.views` undefined | Σ over seconds with rows of the views covering each (as `out/65`) |
| A8 | The re-extract tool for a new `rule_version` | Deferred until a version 2 exists |

Observed in the rehearsal, by design (for the review): one outlier time at the head of an export widens its
stretch's span, and the seconds it newly covers become `resolved` (counts stay right; Q36's statuses do
what they say).

### 8.12 Codex review CV-2 (2026-12-01, `REVIEW-CV2-CODEX.md`): three P2, fixed, closed

One round, on `b840920`. No P1, no P3. All three accepted and fixed; the review closes on the fixes (no
confirmation round).

| # | Finding | Answer | Fix |
|---|---|---|---|
| P2-1 | (a) `run_apply` read the attached months once per run: a detach between batches let a later batch rebuild a day from a source that no longer showed the month, deleting facts. (b) The stored `frozen` flag was never read: a re-attached month let a frozen day be rebuilt | **Accepted** | `process_batch` reads the bounds inside each batch transaction (detach-pending partitions excluded) and again after its last source read; if they differ, the batch fails and rolls back, and the next run freezes the day. odd-jobs runs a plain `DETACH`, which waits for the batch's read lock (checked on PG14: it timed out behind an open read). A day with `frozen` set is never rebuilt, whatever is attached now |
| P2-2 | Whole `{X,Y}`, whole `{X,Z}`, edge `{X,W}`: status `split` (a lower bound) but X summed to 2; JS and SQL shared the reading | **Accepted**: Q36's "split ⇒ the max" | At a `split` second, each element counts the largest content of any view (X=1). Same rule in `verify.js` (status CTEs moved ahead of the counts). §8.4 body updated |
| P2-3 | Dry-run accuracy summed every rebuild of a day, not the final days (the rehearsal: 24 rebuilds of 18 days) | **Accepted** | Accuracy from the final day rows; the per-rebuild sum is kept as the work counter `stats.seconds_rebuilt` |

Tests: 55 (4 new: mid-batch detach, re-attached frozen day, the mixed split, dry-run accuracy across batch
boundaries); each fails with its fix removed. Rehearsal (`~/philips_cv_evidence/cv12/cv2/02_dry_run.json`,
`rehearse2.sh` → `rehearse2.log`, local PG14, masked): dry run = independent SQL, 557 fact cells, 28 status
cells, 0 differences; accuracy over 18 final days (23,930 seconds, 3.37 % not exact) where the old sum gave
24,317 rebuilt seconds; a new group goes through one batch with the bounds read twice, verify PASS;
October re-attached, a fuller view of the frozen day 2026-10-30 leaves it untouched (touches 2); a further
`--apply` adds nothing.


---

## 9. CV-3 derive: design (drafted 2026-12-01; Q40–Q46 AGREED 2026-12-01: the recommendation in each)

**What CV-3 is** (§4): from the facts, build `insight.philips_cv_daily` and `insight.philips_cv_codes`
(both already created by 010, so **no migration**), plus read-only derived queries for coverage,
capabilities, inventory and accuracy. The precedent is GE MRI-3 (`hhm_rpp_ge` PLAN-MRI §8: built,
reviewed, on prod). Code in `insight/philips_cv/`; nothing in the `PHILIPS_CV` job loads it until CV-5.

### 9.1 What it builds

- **`philips_cv_daily`**: per system, device day, metric and dim: `n` = facts; for the valued metrics
  (`pcv.temperature`, `pcv.tube_counter`) `value_sum / min / max / last`; `first_at / last_at` = the
  first and last device time. Device day = `host_local::date` (010's CHECK). Rebuilt **per pending
  system-day** (§9.2): delete that day's rows, insert the GROUP BY, in one transaction per system.
- **`philips_cv_codes`**, rebuilt in full when owed: one row per `code_key` of the facts: `n`, `systems`,
  `first_seen / last_seen` (device time), `error_type` (the most common; ties by `COLLATE "C"`),
  `category` and `viewer_group` (Q43), `label` = `rules.js label()` (reviewed, or `<group> code <n>`:
  never text from the data, Q35), `label_reviewed`, `rule_version`.
- **Derived queries** (read-only SQL, no tables, as MRI Q-D2; CV-6 turns them into `api` views):
  - **coverage** per system-day: the union of the export spans that day (seconds covered, intervals),
    `no data` / `partial` / `full` (Q41), with the day's accuracy from `philips_cv_days` (seconds per
    status, frozen);
  - **capabilities** per system × metric: first / last day, days, n (from daily);
  - **inventory** per system: current tube type, tube and generator serial hashes, software version
    (and when each was first / last seen); the serial history, for CV-4's "serial changed" finding.
- **Commands:** `cli.js derive` (read-only rehearsal in a rolled-back transaction: counts + verify),
  `derive --apply [--full]` (DB name, then APPLY), `verify-derive` (read-only). Same advisory lock as the
  extract, so extract and derive never overlap.

### 9.2 Which days are rebuilt (Q40)

As GE (`hhm_rpp_ge/insight/pending.js`): the **extract records the pending work in the same transaction
as the facts**, in `insight.job_state` row `philips_cv_derive`: `{ pending: { system: [days] | "full" },
codes_pending: true }`. A day is pending when its rebuild inserted, updated or deleted a fact, or when
`run_meta` inserted a software-version fact on it. Derive clears each system in that system's
transaction; `codes_pending` is cleared only by a successful codes rebuild. A system with > 31 pending
days is rebuilt in full (same result). This is a small change to CV-2's `load.js` (`process_batch`,
`run_meta`), tested and in CV-3's review.

### 9.3 Checks (`verify_derive.js`, read-only)

| Check | Compares |
|---|---|
| A | daily = a plain GROUP BY over the facts, every column, both directions (multisets) |
| B | codes = SQL over the facts + the category map typed as a `VALUES` list; label = the reviewed label or exactly `<group> code <key>` |
| C | the leak check (as MRI E): every stored label in one of the two forms; every daily dim inside its closed vocabulary (`rules.js` `DIMS`, re-checked as SQL patterns) |
| D | each derived query = an independent JS computation from the facts / spans (multisets, as MRI P2-1) |
| E | pending: after `derive --apply`, a full rebuild changes nothing (fingerprints equal) |

Rehearsal on the CV-2 local cluster: `derive` twice (identical), pending path = `--full`, a new day /
new code / failed codes rebuild (owed, redone next run), verify PASS. Then, read-only on prod, B's SQL
vs JS once facts exist (after CV-2's first `--apply`).

### 9.4 Questions (recommendation first)

- **Q40 Pending days.** **Recommended:** the GE protocol above (extract writes pending in its batch
  transaction). Not chosen: derive diffing `philips_cv_days.rebuilt_at` against a time watermark: no
  CV-2 change, but it misses `run_meta`'s facts (no days row) and relies on clock order.
- **Q41 Coverage.** **Recommended:** a day's coverage = the union of its spans (`lo`–`hi`, device time;
  a stretch is continuous log, the gaps between files in one capture are not covered, §8.4 P2-6).
  `no data` = 0 s, `full` = the union covers 00:00:00–23:59:59, else `partial` with the seconds. A
  `no data` day is never shown as quiet (§2 item 5). Today's day is `partial` until it ends.
- **Q42 Derived queries, not tables.** **Recommended:** as MRI Q-D2 (small, always consistent, no
  migration). Revisit only if a query exceeds ~1 s on all history.
- **Q43 Category and group per code.** The facts hold `code_key`, not the category. **Recommended:** a
  generated map `code_categories.js` from CV-2a (`~/philips_cv_evidence/cv2a/out/11_classified.tsv`):
  891 codes, each with one normalised category (only 2 codes have a second one, a 1-row parse artifact
  each: the larger wins); group = `GROUP[category]`. Uncoded `os:<source>` keys: category = the source,
  group `os`. A code not in the map: category `other`, group `other`, label `other code <n>`; a later
  map update fills it. Not chosen: reading the category from the source at derive time (exact, but a
  scan of the source per codes rebuild, and nothing for detached months).
- **Q44 `value_last` and ties.** **Recommended:** the value of the latest fact by `host_local`, then
  `occurrence`, then `event_hash` (content only, no ids). For `pcv.tube_counter` that is the day's last
  reading (counters are cumulative); for `pcv.temperature` the last sample.
- **Q45 Device clock.** **Recommended:** no clock table in v1 (as MRI Q-D4, GE CV K1): days, coverage and
  inventory are device wall-clock, each within one system. The viewer labels times as device time.
- **Q46 How derive runs before CV-5.** **Recommended:** by hand after each extract `--apply`
  (`derive --apply`); CV-5's stage runs extract → derive in one job, with the same pending protocol.

**Files** (new): `derive.js` (daily + codes, the pending protocol), `derived_sql.js` (coverage,
capabilities, inventory), `code_categories.js` + `tools/build_code_categories.js` (from CV-2a),
`verify_derive.js`, `test/derive.test.js`; changed: `load.js` (pending), `cli.js` (3 commands).
**Review:** one Codex round on the build (design and code together, as MRI-3), after you answer Q40–Q46.

### 9.5 CV-3 built (2026-12-01)

**Files:** new `pending.js`, `derive.js`, `derived_sql.js`, `code_categories.js` (891 codes; one, `Mercury`,
1 row, is `other` as in CV-2a) + `tools/build_code_categories.js`, `verify_derive.js`, `test/derive.test.js`;
changed `load.js` (the extract records pending days: `store.record_pending` per system and batch; `run_meta`
per inserted day; `stats.days_pending`), `cli.js` (`derive`, `derive --apply [--full]`, `verify-derive`),
`test/helpers.js`. Codes `n` = counted events (distinct system, device time, identity, occurrence), since one
event can emit several facts. Codes of uncoded rows (`os:<source>`): category = the source, group `os`,
label `os code os:<source>`.

**Tests:** 65 (10 new): the pending merge and the extract recording it (an unchanged re-read records
nothing), codes (sums, error_type ties, map / os / unknown codes, labels), the leak check, coverage
(midnight, adjacent seconds, gap day, full day, accuracy joined), capabilities, inventory (biplane, a
replaced serial), multiset compare, the generated map (= regeneration from CV-2a), the CLI.

**Rehearsal** (local PG14 of §8.11/§8.12, masked; `~/philips_cv_evidence/cv12/cv3/rehearse3.sh` →
`rehearse3.log`): `derive` (rolled back) PASS: 3 systems, 2,333 daily rows, 204 codes (58 reviewed
labels), second pass identical, pending-days path identical, verify A–D 0 differences; `--apply` with
nothing pending does nothing; `--apply --full` then `verify-derive` PASS (D: coverage 23, capabilities 40,
inventory 12 rows); a new export → the extract records 2 pending days → derive rebuilds only those
(pending path = `--full`, both fingerprints); a new code gets `other` / `other code 999000001`; a forced
codes failure leaves the daily done and `codes_pending` true, the next run rebuilds the codes and clears it,
the run after does nothing; verify PASS throughout.

### 9.6 Codex review CV-3 (2026-12-01, `REVIEW-CV3-CODEX.md`): three P2, fixed, closed

One round, on `a4d9376`. No P1, no P3; the pending protocol, daily, labels and PHI routes confirmed. All three
accepted and fixed; the review closes on the fixes (no confirmation round).

| # | Finding | Answer | Fix |
|---|---|---|---|
| P2-1 | Codes `n` counted distinct (system, time, identity, occurrence), but the occurrence is numbered per (identity, metric, dim): two biplane 10000015 reports (disjoint dims, both occurrence 1) counted as one event | **Accepted** | An event = its **source row**: every fact of one counted event names the same source row and different events different rows (`count.js`). `n` = distinct (system, source capture, source id). For that to hold on stored rows, CV-2's diff now treats a changed source as an update (a later view can move an occurrence's source row; before, the stored row kept the old one). `verify_derive` B adds `shared_sources` (a source row behind two events) = 0 |
| P2-2 | Inventory `current` by last day: a same-day software upgrade left the old version current | **Accepted** | `sw_version`: the value(s) of the latest observation time; hardware fields keep the day rule (biplane serials) |
| P2-3 | Coverage marked a fully covered day `full` before it ended (Q41) | **Accepted**, without an as-of input or time zone | `full` also needs the device to have logged past the day (a span of the system reaching a later device time); else `partial`. Each system's last day is therefore always `partial` |

Tests: 69 (4 new: one report = 1 event, two units = 2, a copy changes nothing; a moved source is an update and
no two events share one; the same-day upgrade; a full day before / after the device logs past it); each fails
with its fix removed. Rehearsal (`~/philips_cv_evidence/cv12/cv3/rehearse4.sh` → `rehearse4.log`, local PG14,
masked): a new export with a non-nested view of a stored second moves the stored occurrence's source
(`~1` update), 3 events = 3 sources, 0 shared sources in all facts; CV-2 verify PASS; derive, verify-derive
(A–D, `shared_sources` 0) and the rolled-back rehearsal PASS; 10000015: 22 events for 418 facts (19 each);
every system's last day `partial`.

---

## 10. CV-5: the stage — design (drafted 2026-12-02; Q47–Q58 AGREED 2026-12-02: the recommendation in each)

**What CV-5 is** (§4): a stage at the end of the `PHILIPS_CV` job that keeps the facts, daily and codes current:
**extract → derive** in one run, with §9's pending protocol (Q46), behind `INSIGHT_PHILIPS_CV_ENABLED` (off by
default). It does not replace the first manual applies: the CV-1b gate, then `PROD-STEPS-010-CV2.md` steps 3, 5,
7–12, come first and stay as they are. The stage only ever continues from the state they leave.

Precedent (read only): `hhm_rpp_ge` PLAN-MRI §11 (MRI-5: the stage, hook, rehearsal and watch), §12 (MRI-5b: the
shared `insight/stage_wrapper.js`), `insight/stage_wrapper.js`, `insight/mri/index.js` + `stage.js`, and the GE
`index.js` hook blocks. A first draft of this section (by Codex, same day) was checked against the code and prod.
Where it added protocol, the measurements in §10.1 showed simpler answers, so this version replaces it (the
differences are listed at the end of §10.1).

### 10.1 Evidence (code reads; prod reads through `q.js` only, 2026-12-02)

| What | Found | Consequence |
|---|---|---|
| Root `index.js` | the `PHILIPS_CV` system loop is awaited system by system; then `dbInsertLogEvents` → `writeLogEvents` → `process.exit()` | one hook after the loop, before the log flush (as GE). The stage sees every row this run committed |
| Writers of `log.philips_cv_eventlog` | the CV parser (one INSERT per folder, systems one after another) and the backfill tool (holds `philips_cv_backfill` while it inserts) | a commit **below** the watermark needs two writers inserting at once: the backfill tool (fenced by its lock) or two overlapping `PHILIPS_CV` processes (runs take 2.4–32.8 s, `out/74_watch_20261202b.txt`) |
| `load.run_apply` | takes both locks (`with_locks`), preflight, then the body; already has `max_batches` | split out a lock-free `extract_step(conn, …)` (as GE MRI); `run_apply` keeps its behaviour |
| `derive.derive_step` | already lock-free; records `extract_watermark` in its stats; leaves `philips_cv_derive.watermark_id` at 0 | the stage calls it as is (one small change in Q52) |
| Reconciliation scan (`load.js ALL_GROUPS_SQL`, prod) | **26.7 s, 1.44 M buffers (~11 GB) read from disk**, 25.2 M source rows, 2,021 groups, July–Dec (`sql/95` → `out/95`) | daily, not every 30 min (Q51) |
| Source indexes | `(system_id, capture_datetime)`, `(id, capture_datetime)` pkey, `capture_datetime` | the per-run listing (`id > W`) and the group reads are index lookups |
| Extract speed | November dry run: 4.18 M rows in 164 s (~25 k rows/s), 510 k facts; largest group 444,839 rows (§8.1) | a 50 k batch ≈ 2 s; the largest export alone ≈ 18 s |
| Facts on prod after steps 7–12 | ≈ 2.5–3 M (five months at ~0.5 M a month) | the codes rebuild (scan of all facts, whenever codes are owed) is the one per-run cost that grows. I measure it after runbook step 11 (Q53) |
| `util/gzip_file.js` | `insert_buffer` doesn't await its `log.saved_files` insert. The Philips `index.js` calls `process.exit()`, so a save still pending could be cut off | measured: **31 of 32 exports since day 2 have their saved file; the 1 without is SME14784 11-30 15:48, the run of the known `extract` ERROR**, whose `break` skips the save (fixed by `c2b90ed`). **0 lost to the missing await** (`sql/93`, `sql/94`). A stage only adds time before the exit, so it can only let more saves finish (Q57) |
| `util/dry_run.js` | read-only Postgres comes from `PGOPTIONS`; `insight/db.js` passes its own `options`, which override it | under `DRY_RUN` the stage's pool would **not** be read-only, so the stage must not run (Q48) |
| Logging | `addLogEvent` stores `note` and, for ERROR, `err.stack` (message + stack). It never stores a PG error's `detail`, `where` or `query`. The stage's own messages carry ids, counts and lengths only (`rules.js` prints a dim's length, not the dim). No stage statement casts source text | no logger adapter is needed. A test guards it (Q54) |
| `insight.job_state` | keyed by `job_name`, no CHECK on names; `insight_writer` already inserts rows (`record_pending`); 010 doesn't touch it | a `philips_cv_reconcile` row needs no migration |

**Changed from the first draft, and why:**
- **Q60 gone as a prerequisite:** 0 lost saves (above). The same call as GE MRI-5 (§11.9): the missing await was
  noted and fixed later as its own ingest change.
- **Reconciliation date in its own row**, not a field that every extract write (manual applies included) would
  have to carry over.
- **No slot admission and no event-loop yielding:** the wrapper bounds the stage at ~5.2 min and the next slot
  is 30 min away. An overlapping stage skips on the lock, and the ingest never takes insight locks.
- **No allow-list logger adapter** (Logging row above). One PHI test instead.
- **Derive stores the watermark it derived through.** With that one line, GE's "watermarks equal" check means
  the same thing here.
- **New: a promotion hazard** (Q58). CV-5 commits must not reach `DEV` before your step-5 promotion.

### 10.2 Hook, switch, isolation (Q48)

In root `index.js`, after the system loop and before `await dbInsertLogEvents(pgp, run_log)`, the GE block
verbatim:

```js
if (shell_value[0] === "PHILIPS_CV") {
  try {
    const { run_philips_cv_insight } = require("./insight/philips_cv");
    await run_philips_cv_insight(run_log, addLogEvent);
  } catch (error) {
    try { await addLogEvent(E, run_log, "run_philips_cv_insight", cat, null, error); } catch (_) { /* the log flush must still run */ }
  }
}
```

- `insight/philips_cv/index.js` is the thin caller (as `insight/mri/index.js`). It has no top-level `require`.
  It returns at once unless `INSIGHT_PHILIPS_CV_ENABLED === "true"` **and** `util/dry_run.js isDryRun()` is false.
  Off: no wrapper, no `db.js`, no connection, no event.
- On: the vendored wrapper (Q49), its own `insight_writer` pool (`INSIGHT_PG_USER` / `INSIGHT_PG_PW`, already
  added at runbook step 7). It never falls back to the ingest login, and it never rejects.
- Nothing in the ingest moves: query, loop, parsers, Redis, saves, offline updates, log flush, exit. Every ingest
  commit is done before the hook. The stage writes only `insight.philips_cv_*` and its `job_state` rows.
  `PHILIPS_CT` and every other branch never enter the block.

### 10.3 Wrapper (Q49)

Vendor `hhm_rpp_ge/insight/stage_wrapper.js` **byte-identical** to `insight/stage_wrapper.js`, pinned like
`insight/db.js`: a test checks SHA-256 `148e8487d9a0477c69a7a985a1d0954c7d607c180b19750a6dbb42b51c56d5e1` (GE
`1a659ef`, unchanged through `dfd5dea`, which is on prod). No runtime import from the GE repo; an upstream change
is a deliberate, reviewed re-vendor. Philips CT reuses it later under its own switch (§2 item 2).

The wrapper takes one lock (`LOCK_KEY = insight_philips_cv`). `stage.run_stage` takes the second,
`philips_cv_backfill`, with `pg_try_advisory_lock` on the same connection, before any read. If it is busy:
no work, and `{ ok: false, failed: "backfill_lock" }`, which the wrapper logs as a WARN summary. The stage
releases it in `finally`, and a lost connection releases both locks. The stage calls the lock-free cores, never
`run_apply` / `run_derive` (advisory locks are re-entrant, so the counts would stack). The lock order is the
same as the CLI's `with_locks`.

### 10.4 One run (Q50–Q52)

`stage_preflight`: the apply preflight (limited writer, schema ≥ 10, both grants, `pcv.*` catalog = registry),
plus an existing `philips_cv_extract` row. Without that row: WARN and skip. **The stage never bootstraps
history**; that is runbook steps 8–10. Pending days or an `error` status left by an interrupted run are normal
recovery work, not a reason to skip.

`run_stage(conn)`, each step only if the one before succeeded:

1. **reconcile** (only when due, Q51): `reconcile_plan` over the attached months. If groups differ, re-read
   **at most one batch** of them through the existing override path, which gets the `max_batches` it lacks
   today. The `philips_cv_reconcile` row is marked done for the UTC date only when no difference is left. Else
   it stays due, and the next run scans again.
2. **extract**: `extract_step` with `max_batches = 1`: whole export groups, ~50 k rows, a larger group alone
   (§8.4). Then the software-version facts (`run_meta`, every run, as now). One small fix while factoring:
   when every listed group above the watermark is already accounted for, the watermark moves to the top id
   (today it waits for the next new group). Returns `behind_groups` / `behind_rows`: candidates not taken.
3. **derive**: `derive_step` as is: every pending system (> 31 days → full), then codes if owed. It runs on a
   run with no new export too, so a failed earlier derive is paid.
4. **state**: read both watermarks and the pending state.

**Q52, completion as GE:** on success, `derive_step` also sets `philips_cv_derive.watermark_id` to the extract
watermark it read under the locks. That is one line in `write_last_run`, and `record_pending` never touches it.
`watermarks_equal` = extract = derive **and** pending empty **and** codes not owed. The wrapper logs INFO when
`ok && watermarks_equal`, else WARN, unchanged. `behind_*` is reported separately: equal watermarks mean
"derived through this extract", not "caught up with the source".

Transactions are as built: one per batch (facts, exports, spans, days, watermark, pending), one for `run_meta`,
one per derived system, one for codes. A deadline or failure rolls back only the open transaction; what was
owed stays owed.

### 10.5 Late commits: the daily reconciliation (Q51)

Q34 (AGREED) asked for a daily reconciliation, whatever the capture age. The measured scan (26.7 s, ~11 GB) makes
"daily" the right frequency: affordable once a day, wasteful every 30 minutes. A late commit below the
watermark needs two concurrent writers (§10.1), so it is rare, and it is caught within a day.

- **Due** unless the row's **last** run (stage or manual) is `ok`, completed on today's UTC date and left nothing
  (Codex CV-5 P2-2: a later failed or partial run makes it due again). In practice this is the 00:18 run. A run lost in that slot (as on 12-01, no log partition) just moves it to the next slot.
- **Row:** `job_name = 'philips_cv_reconcile'`, `last_run_status` / `last_run_finished_at`, and stats
  `{ groups, differ, repaired, left }`. It is written only by the stage and by `cli.js reconcile --apply`.
  The manual tool marks the day done too when it leaves 0.
- A difference is WARN with counts. The repair goes through the same batch path (re-read, rebuild touched days,
  pending), so derive pays it in the same run.

### 10.6 Time inside the :18 / :48 slot (Q53)

| Bound | Value (vendored wrapper, unchanged) |
|---|---|
| connect / statement / client backstop | 10 s / 120 s / 135 s |
| lock wait | 5 s (`db.js`); both advisory locks are try-locks |
| whole stage | 300 s after connecting, then the connection is killed (open transaction rolls back) |

| Run kind | Expected (to be measured in the rehearsal) |
|---|---|
| no new export (most runs) | listing + `run_meta` (52 k metadata rows) + nothing to derive: a few seconds |
| one export (4–20 k rows) | + ~1 s extract + 1–3 days of daily + **codes rebuild over all facts** (≈ 3 M, the unknown) |
| largest export (445 k rows) | ≈ 18 s extract alone |
| the daily reconciliation run | + 26.7 s scan (cold) |

**Targets:** stage ≤ 120 s on every run kind, and derive WARN > 30 s (as MRI Q3). Right after runbook step 11,
the first `derive --apply` on prod, I time `CODES_ROWS_SQL` read-only (`q.js`, EXPLAIN ANALYZE), before CV-5 is
enabled. If it is already near 30 s, a
cheaper codes rebuild becomes a reviewed change before enabling. A repeated deadline is a blocker, never a reason
to raise the limits.

The worst case is ~33 s ingest + ~310 s stage ≈ 6 min against a 30-min slot. If a run ever overlaps the next,
the next stage skips on the lock (INFO), and the ingest is unaffected: it never takes insight locks. The
watermark stays safe, because ids the stage can't yet see are higher than every id it has read.
The run log is written after the stage, so its `inserted_at` moves later by the stage's time. The inserts
themselves, which the alert processor reads at :24 / :54, are committed before the hook.

### 10.7 Logging and PHI (Q54)

The same `run_log` and flush as the ingest, in `util.app_run_logs`: `func = run_philips_cv_insight`, one event
per step and a summary (the wrapper's), in `verbose_log`; WARN / ERROR also in `warn_error_logs`. Off: no event.

| Step | Fields |
|---|---|
| reconcile | due, groups, differ, repaired, left, ms |
| extract | from / to watermark, groups, rows, batches, facts inserted / updated / deleted / kept, days rebuilt, days pending, frozen touches, skipped (by kind), seconds by status, meta inserted, behind_groups / rows, ms |
| derive | systems, days, full, daily deleted / inserted, codes, pending after, ms |
| summary | ok, failed, ms, watermarks, watermarks_equal (the wrapper's) |

WARN: behind > 0 after a run, reconcile difference, frozen touch, derive > 30 s, preflight skip, backfill-lock
skip. ERROR: a failed step or the deadline. A primary-lock skip is INFO (the wrapper's).

**PHI** (Q6, Q31, §8.6): every field above is a count, system id, watermark, metric key or closed-vocabulary dim.
Error messages are the stage's own (no values) or PostgreSQL's message text, never `detail` / `query` (§10.1).
**Corrected by Codex CV-5 P2-1:** connection errors put the DB host / IP in the *message*
(`getaddrinfo ENOTFOUND <host>`, `connect ECONNREFUSED <ip>:<port>`), so every stage event, `stats.error`,
rehearsal record and CLI failure goes through `safe_error.js` (§10.13).
A test feeds the hook a failing stage whose PG-style error has synthetic patient, exam and series ids, a name,
memo text, an IP and a serial in `detail`, `where`, `query` and the fact arrays. None of them may appear in the
run log or in `job_state`. The existing ingest events hold `first_row` / `last_row` (unchanged, not ours to
alter). So the monitor selects only the stage's fields in SQL and never prints a whole log.

### 10.8 Proof and rehearsal (Q55)

**Ingest unchanged, switch off and on, DB-free** (as MRI-5 `hook_compare.sh`): run the current `index.js` and the
hooked one with stubbed DB, Redis, files, clock, uuid and exit, on the same synthetic `PHILIPS_CV` input. The
cases: switch unset, `false`, `TRUE`, `1`, `true` + `DRY_RUN=1`, then `true` with success, each lock busy,
preflight skip, step failure, deadline, failed require and a throwing logger. Every ingest call, its arguments
and their order must be identical. With the switch on, the only difference allowed is the stage's events.
Off loads only `insight/philips_cv/index.js`. `PHILIPS_CT` is identical in every case.

**Replay = incremental** (§4), for this scope:
- **extract:** the stored facts, built one batch per run, must equal the independent from-scratch SQL
  (`verify`). That is how the accepted dry runs were checked, now on the incremental state. Locally (PG14,
  masked): one-batch stage runs to completion, an interrupted run then resumed, and one unbounded `--apply` from
  zero must give identical facts / spans / days fingerprints (surrogate ids and timestamps excluded).
- **derive:** after each rehearsed run, "pending rebuild = full rebuild" (fingerprints, as MRI), and
  `verify-derive` E.
- **findings** replay is CV-4's, not claimed here.

**`cli.js stage --rehearse`** (you run it on prod, as MRI-5): both locks, then **one REPEATABLE READ
transaction, always rolled back**:
1. stage runs until caught up (one batch each; at most 20, reported);
2. one run with the reconciliation forced due;
3. one run with no new rows.

On the uncommitted state it then checks: `verify` for the systems the runs touched (all-history verify is too
long for one transaction, runbook step 10); `verify-derive`; pending = full; every non-Philips row of the catalogs,
findings and `job_state` unchanged (same snapshot). After the ROLLBACK, both watermarks and the reconcile row
must be unchanged and both locks free. It stops at the first failed run and lists the runs not run (the MRI-5 / MRI-5b review lessons).
Sequence values consumed by rolled-back inserts are not counted as changes.

**On prod, ingest off and on:** after the pull with the switch absent, the next runs must match the CV-1b
baseline (`sql/74` categories: runs per slot, WARN / ERROR kinds, rows inserted = file lines, one saved file per
export by `sql/93`). Then the same checks across the five days with the switch on.

### 10.9 CV-5's own five clean days, monitor, rollback (Q56)

They start at the first scheduled enabled run after the stage has caught up, with its UTC time recorded: 120 h,
the 240 :18 / :48 slots. Every slot is reported, and every missing or duplicate one explained.

| Check | Clean |
|---|---|
| stage | every slot has a summary; `ok` and `watermarks_equal` on each; no deadline; lock / preflight skips only when explained (a manual CLI session) |
| freshness | `behind_groups` back to 0 by the next run; a reconcile `ok` on every UTC date; any difference repaired and explained |
| ingest | `sql/74` counts and categories as the off baseline; one saved file per export |
| time | stage ms by run kind; no overlap of the next slot; no stage session left |
| end | `verify` per system PASS (runbook step 10's loop), `verify-derive` PASS, 0 unsafe fields in stage events |

A failure, an unexplained gap or an ingest change restarts the five days after the fix. **Monitor:** a read-only
SQL file run through `q.js`. It selects the stage events' fields (by `func`) and the `job_state` rows for the
window and app, never whole logs, and it is reported as a table.

**Rollback:** remove `INSIGHT_PHILIPS_CV_ENABLED` from the prod `.env` (or set anything other than `true`). The
next cron run is off: no restart and no migration. Facts, watermarks and pending stay as they are, and the manual
CLI (`--apply`, `derive --apply`) can carry on under the same locks.

### 10.10 Order (Q58)

1. ~~Your answers to Q47–Q58~~ **AGREED 2026-12-02** (the recommendation in each).
2. **Build, local branch `cv5`, not pushed:** vendored wrapper + checksum test; `extract_step` split (manual
   behaviour unchanged, its tests still green); `stage.js` (reconcile / extract / derive / state, summaries,
   warnings, `stage --rehearse`); `index.js` caller; the derive watermark line; the root hook; tests (stage,
   wrapper scenarios, PHI, hook isolation), `node --test insight/philips_cv/test/` and `node --test processing/
   jobs/`; mutations of hook position, switch, `DRY_RUN`, lock order, pending clearing; local PG14 rehearsal +
   the replay comparison; the DB-free hook harness.
3. **One Codex round** (`REVIEW-CV5-HANDOFF.md`, stage + hook together); close once findings converge.
4. **Promotion hazard:** your step-5 promotion pushes `origin/DEV` as it is. So CV-5 commits (I ask before
   each) are pushed to `DEV` only **after** step 5 is done, or step 5 would ship the hook along with CV-2/CV-3.
5. **After the gate and steps 3, 5, 7–12 are done and checked,** a numbered runbook: you promote / pull with the
   switch absent → I confirm the off runs (`q.js`) → you run `stage --rehearse` (not at :18 / :48) → you accept
   the timings → you add `INSIGHT_PHILIPS_CV_ENABLED=true` → the five days → close-out against §10.9.
   `sudo -iu prod` is its own step.

### 10.11 Questions (Q47–Q58) — AGREED 2026-12-02 (you accepted the recommendation in each)

- **Q47 Scope and phase order.** **Recommended:** CV-5 = extract → derive, built now and enabled after the first
  manual applies. That moves it before CV-4 in §4. CV-4's findings join the stage later with their own design,
  review and watch (as MRI's findings step). CV-5's "replay = incremental" is then the extract / derive proof of
  §10.8.
- **Q48 Hook and switch.** **Recommended:** the GE block in root `index.js`, `PHILIPS_CV` only, after the loop
  and before the log flush. On only for exactly `INSIGHT_PHILIPS_CV_ENABLED=true`, and never under `DRY_RUN` (the
  stage's pool would not be read-only, §10.1).
- **Q49 Wrapper.** **Recommended:** vendor GE `stage_wrapper.js` byte-identical with a checksum test (as `db.js`).
  The second lock goes in Philips' `run_stage`, so the wrapper needs no fork.
- **Q50 Per-run work.** **Recommended:** one extract batch (~50 k rows of whole groups, a larger group alone), the
  software-version facts, then all owed derive / codes. On the reconciliation run, one repair batch first. No
  bootstrap.
- **Q51 Reconciliation.** **Recommended:** full scan once per UTC date (26.7 s measured), recorded in its own
  `philips_cv_reconcile` row and done only when no difference is left. Not chosen: every run (~11 GB read every
  30 min); a recent-capture window (it would break Q34's "whatever its capture age").
- **Q52 Completion.** **Recommended:** derive stores the extract watermark it derived through, so the wrapper's
  `watermarks_equal` (plus pending empty, codes paid) means what it means for GE. `behind_*` is reported
  separately.
- **Q53 Time.** **Recommended:** the wrapper's bounds unchanged. Target ≤ 120 s per run, derive WARN > 30 s. The
  codes query is timed after runbook step 11, before enabling. A repeated deadline is a blocker. No slot admission
  and no event-loop yielding (§10.6).
- **Q54 Logs and PHI.** **Recommended:** the same `run_log`, step events + summary with the fields of §10.7, and
  one PHI test (synthetic identifiers in PG error `detail` / `query` never reach the run log or `job_state`). No
  logger adapter.
- **Q55 Proof and rehearsal.** **Recommended:** the DB-free hook harness (off and on); local replay = incremental;
  `stage --rehearse` on prod, run by you, rolled back, verifying the touched systems; the off / on ingest checks
  on prod.
- **Q56 Watch and rollback.** **Recommended:** five days / 240 slots, the §10.9 checks; rollback = remove the
  switch line.
- **Q57 The un-awaited save.** **Recommended:** not a CV-5 prerequisite: 0 saves lost since day 2, and a stage can
  only let more finish (as GE MRI-5, §11.9). Porting GE's reviewed fix (`e970c1b`, PLAN-MRI §13) is a separate
  ingest change, if you want it, planned on its own after the CV-1b gate.
- **Q58 Order.** **Recommended:** §10.10, with CV-5 kept off `DEV` until your step-5 promotion is done. You keep
  every promotion, pull, rehearsal and switch change.

**Gate reminder (not CV-5):** when you say "check the gate" (on or after 2026-12-05 14:03 UTC):
`node ~/philips_cv_evidence/scripts/q.js ~/philips_cv_evidence/sql/74_day2_watch.sql --timeout 900000` (~6+ min),
with the five days reported as a table.

### 10.12 CV-5 built (2026-12-02, local branch `cv5`, not pushed; awaiting the Codex review)

**Files:** new `insight/stage_wrapper.js` (GE's, byte-identical, SHA-256 pinned in a test), `insight/philips_cv/index.js`
(the caller: switch, `DRY_RUN`), `insight/philips_cv/stage.js` (run_stage, summaries, warnings, `rehearse_stage`),
`test/stage.test.js`; changed `load.js` (`extract_step` split out of `run_apply`, which keeps its behaviour;
`plan_batches` reports what it leaves; `final_watermark`: no candidate → the top listed id; `reconcile_step` /
`run_reconcile` and the `philips_cv_reconcile` row), `derive.js` (derive's `watermark_id` = the extract watermark on
success, Q52), `cli.js` (`stage --rehearse`; `reconcile --apply` = `run_reconcile`, all systems), root `index.js`
(the GE-shaped hook, `PHILIPS_CV` only, before the log flush), README.

**Tests** (`node --test insight/philips_cv/test/`, Node 16, no DB): 96 (27 new in `stage.test.js`: checksum, isolation,
switch values, `DRY_RUN`, off in a fresh process loads nothing, the wrapper paths (lock, preflight, failed step,
deadline, never rejects), run_stage (lock order, reconcile due / force / off, failure stops, `locked`), Q52's
predicate, the extract core's failure record, reconcile done / partial / failure, derive's watermark, PHI through the
real Philips logger, the rehearsal (catch-up, failures incl. an aborted transaction, not caught up, verify fail,
others changed), the root hook's place); `node --test processing/ jobs/` 12 files PASS. **Mutations: 12 of 14
killed**; one equivalent (removed by simplifying `final_watermark`); "pending never cleared" (CV-3's SQL text) is
killed by the PG rehearsal below, where `watermarks_equal` needs pending empty.

**Local PG14 rehearsal** (`~/philips_cv_evidence/cv12/cv5/rehearse5.sh` → `rehearse5.log`, a copy `ir_cv5` of the
CV-2/CV-3 masked cluster; the real caller → wrapper → stage via `stage_run.js`):

| Check | Result |
|---|---|
| replay = incremental | from zero: one unbounded `--apply` + `derive --apply` vs `--apply --batches 1` + one-batch stage runs with run 2 killed at a 150 ms deadline: **identical** fingerprints of facts (incl. source), spans, exports, days, daily, codes (22,170 facts) |
| deadline | ERROR, connection killed, rolled back; the next run resumed; 0 sessions, 0 advisory locks left |
| no new rows | ~170 ms; nothing changes; INFO; watermarks equal |
| late commits below the watermark | a row into an extracted group + a whole group, ids below it: invisible to the regular path; the next UTC date's reconciliation: differ 2, repaired 2, left 0; verify and verify-derive PASS |
| locks from other sessions | `insight_philips_cv` held → INFO skip; `philips_cv_backfill` held → WARN summary `backfill_lock` |
| `stage --rehearse` | PASS with a new 300-row group (catch-up, forced reconcile, no rows; pending = full; verify-derive; verify of the touched system; others unchanged); data and job state unchanged after; the live stage then took the group |
| `reconcile --apply` | records `done_on` |
| `DRY_RUN=1` + switch on | `{ skipped: "dry_run" }`, no event, no connection |

**Hook harness** (DB-free, `~/philips_cv_evidence/cv12/cv5/hook/hook_compare.sh` → `hook_compare.log`; DEV's `index.js`
vs the hooked one): switch unset / `false` / `TRUE` / `1`, and on + `DRY_RUN`: the only difference is the caller's
`require` (only `insight/philips_cv/index.js` loads); every ingest call, event, the order and `process.exit()`
identical. On: the stage runs after 3/3 systems, before `dbInsertLogEvents`; only its event is added. A throwing
stage, a failed require, a throwing logger: the flush and exit still happen; no handle left, no unhandled rejection.
`PHILIPS_CT`: identical in every case.

**Next:** one Codex round (`REVIEW-CV5-HANDOFF.md`): done, §10.13.

### 10.13 Codex review CV-5 (2026-12-02, `REVIEW-CV5-CODEX.md`): three P2, fixed, closed

One round, on `5c010d9`. No P1, no P3. The reviewer confirmed the wrapper checksum, the lock order and cleanup,
pending recovery, the derive watermark, the extract split / frontier (one-system, override, no-candidate,
interleaved) and the hook harness. All three findings accepted and fixed; the review closes on the fixes (no
confirmation round). One test can't spawn a child in their sandbox (EPERM); it passes here and directly.

| # | Finding | Answer | Fix |
|---|---|---|---|
| P2-1 | Connection errors carry the DB host / IP in their **message**, which the logger stores (`err.stack`); §10.7 assumed only `detail` / `query` could | **Accepted** ✱ (Q54 said "no logger adapter": this adds a small mask, not an allow-list; **change AGREED 2026-12-02**) | `insight/philips_cv/safe_error.js` (no dependency): masks the configured `PG_HOST` / `REDIS_IP`, IPv4 / IPv6 (+ port), the name after a DNS error code, certificate host / altname lists. The caller passes the wrapper a masking `addLogEvent` (err rebuilt from the masked message, code and frames; string notes masked); `stats.error` (extract, reconcile, derive), the rehearsal record and CLI failures use the masked message. The vendored wrapper stays byte-identical |
| P2-2 | A failed (or partial) manual `reconcile --apply` after a same-day success left `done_on` = today: no retry until the next date | **Accepted** (a partial *successful* run had the same hole) | Due unless the last run is `ok` **and** `done_on` = today **and** `left` = 0 |
| P2-3 | The rehearsal could PASS while its forced reconciliation left repairs (another system, not verified) | **Accepted**, the simpler fix | `checks.reconcile_left` reported and required to be 0 for PASS (`INCOMPLETE` line); the live stage keeps one repair batch |

Tests: 99 (3 new: realistic DNS / socket / TLS errors through the real logger, job_state, records and CLI,
plus the mask keeping codes, clock times and PG messages; same-day success → failed manual repair → the next stage
run reconciles; two systems with one repair batch → rehearsal FAIL); each fix removed fails its test (6 of 6
mutants killed). Local PG14 rehearsal (`rehearse5.log`) and hook harness (`hook_compare.log`) re-run: unchanged
results (replay = incremental identical; late commits repaired; locks; rehearsal PASS; off / on differences as
before; `PHILIPS_CT` identical).

**Next:** commit the fixes on `cv5` (I ask); `cv5` reaches `DEV` only after your step-5 promotion (Q58); then the
prod rehearsal / enablement runbook (§10.10 step 5), after the gate and steps 3, 5, 7–12.

### 10.14 CV-5 closed (2026-12-22): five clean days met, verify PASS

Window: first enabled run 2026-12-11 13:48 UTC to 2026-12-22 ~12:30 (about 11 days, well past the 120 h).
Watch: `~/philips_cv_evidence/out/96_cv5_on_20261222.txt`. Verify: `out/97_cv5_closeout_verify_20261222.txt`
(25 systems) and `…_20261222b.txt` (13 systems + verify-derive). Verify ran read-only from the dev machine on
the same code as prod (`b12f28c`, no diff under `insight/`, `processing/`, `jobs/`), each session asserting
`default_transaction_read_only=on`.

| Check (§10.9) | Result |
|---|---|
| slots | 525 / 525 with one run; none missing, none duplicate |
| stage | a summary on every run, clean every run (`ok`, `watermarks_equal`); 0 stage errors; no deadline, lock or preflight skips |
| reconcile | ok on every UTC date, differ 0, left 0 |
| ingest | 0 ingest errors; ~37 WARN per run, as the off baseline (LOD warnings) |
| time | stage median 1.4 s (no new export), 11.0 s (with exports), 35.2 s (reconciliation run); max run 49.9 s; no overlap; 0 stage sessions / advisory locks left |
| end state | extract = derive watermark 140223146, pending 0, codes not owed |
| verify | 38 / 38 systems PASS; `verify-derive` PASS, exit 0 |

Two checks needed an explanation:
- **`behind_groups` back to 0 by the next run:** 9 runs on busy middays left export groups for later (max 5),
  because each run takes at most one batch (Q50). Twice (12-15 12:48 → 13:18; 12-21 12:48 → 13:18) it took two
  runs instead of one; every backlog was gone within the hour and the watermarks were equal on every run.
  This is the design working, not a fault, and restarting the five days would not change it. **Accepted; the
  criterion now reads "back to 0 within the hour".**
- **One saved file per export:** the watch counts 16 / 98. `log.saved_files` keeps about 48 h for every source
  (oldest row 2026-12-20 14:48 at the check); every export inside that window (24 / 24) has its row, and none
  outside it does. Retention, not a loss.

CV-5 is done. The stage stays on. Rollback stays as §10.9.

---

## 11. CV-6: the viewer — design (drafted 2026-12-11; Q59–Q67 AGREED 2026-12-11: the recommendation in each)

**What CV-6 is** (§2 item 9, §4): an internal page, "Philips CV Insights — Internal", in `sme_reports`, built
like GE CV-6 (`hhm_rpp_ge` PLAN-CV §13, on prod since 2026-11-18, commit `20fbb9b` in the reports repo). It
needs the `api.philips_cv_*` views that Q25 left to this phase. That means one migration in `hhm_rpp_ge`, unlike
GE CV-6, which needed none. Nothing here changes what the `PHILIPS_CV` job or its stage writes.

### 11.1 Evidence (read-only, prod, 2026-12-11; data as of the extract watermark 2026-12-07 14:45 UTC)

Read through `q.js`. Scripts and outputs are in the session scratchpad `cv6/` (`m0`–`m6`, `t_*`). They print
counts, keys and timings only.

**The fleet:**

| Group | Systems |
|---|---|
| Philips CV/IR in inventory (`public.systems`) | 161 |
| Configured (`config.log` `EventLog.txe` + `config.acquisition`) | 76 |
| Polled (`process_log = true`) | 38 |
| With facts | 38 (7 of them no longer polled; 7 polled systems have no facts) |
| Last device day within 7 days of the newest data day | 21 (17 older; 24 within 30 days) |

Every system with facts is in one of these groups, so the page can show the full gap from inventory to reporting.

**Size:**
- `philips_cv_daily` holds 315,515 rows over 38 systems, 2026-05-01 → 2026-12-07; the largest system has 17,646.
- Two metrics dominate:
  - `pcv.event`: 228,211 rows over 381 codes;
  - `pcv.tube_counter`: 23,313 rows over 456 dims, on 21 systems.
- Every other metric has ≤ 13,137 rows and ≤ 246 dims (`pcv.error`).

**Codes:** 757 codes, 272 of them with a reviewed label. The rest are fail-closed `<group> code <n>` (Q35).
Labels are ≤ 70 characters, 23.5 k characters in all. 12 viewer groups, plus `os` and `other`.

**Coverage** (`COVERAGE_SQL`, all history), with the share of seconds counted `exact`:

| State | System-days | Systems |
|---|---|---|
| full | 4,254 | 38 |
| partial | 108 | 38 |
| no_data | 105 | 5 |

Not exact: 27,353 of 5.56 M counted seconds (0.49%; July's 92-day overlap is most of it, §8.7).

**Inventory** (systems / distinct values):
- `sw_version`: 37 / 37;
- `tube_type`: 21 / 21;
- `tube_serial`: 21 / 23, at most 2 per system (biplane);
- `generator_serial`: 10 / 11.

**Speed:** each of the three derived queries over all systems takes ≈ 0.3 s, round trip included. That is under
Q42's 1 s, so they can become plain views.

**Page size (estimate, not built):**
- dense per-day series for 38 systems × ~220 days × ~80 series (metrics, viewer groups, top codes): ~2–3 MB;
- codes: ~0.1 MB.
- Under the 10 MB limit; GE CV's page is under 1 MB for 2 systems.

**What the data means for the page:**
- **Most rows are Information** (97%, §1.4). A quiet Philips day still has thousands of rows. So, unlike GE CV,
  a day with no facts is not the signal: coverage is (a `no_data` day is never drawn as zero).
- **Exports are daily.** "Last data" is normally yesterday's device day.
- **Times are the device wall clock** (Q45). There is no clock table.

### 11.2 Design (proposed)

1. **Migration 011 in `hhm_rpp_ge`** (Q60). New objects only:
   - `api.philips_cv_daily_v`;
   - `api.philips_cv_codes_v`;
   - `api.philips_cv_capabilities_v`;
   - `api.philips_cv_coverage_v`;
   - `api.philips_cv_inventory_v`.

   The last three are `derived_sql.js`'s queries as views. A test proves each view equals its query.

   The runner's scope widens from `api.ge_c[tv]_*` to also accept `api.philips_cv_*`: `sqlscan.js` (the
   write-scope check, lines ~154–191) and `catalog.js` `inScope`.

   Not in 011:
   - no `findings_v` until CV-4 (Q59);
   - no summary view: the builder aggregates, avoiding GE CV's 0.8 s correlated summary.

   The page reads as `avantehs_admin` in a read-only REPEATABLE READ session, as GE CV, so 011 has no grant.
2. **`sme_reports/philips_cv/`**: `cli.js`, `data.js`, `model.js`, `render.js`, `philips_cv.client.js`,
   `verify.js`, `tools/build_fixture.js`, `test/`; `dev/check_philips_cv.js`;
   `npm run report:philips-cv` writes `out/Avante-Philips-CV-Insights-Internal-<date>.html`.
   - It is built on the shared `insights/` module (`page.js`, `client_core.js`, `verify_core.js`; GE CV-6 Q1)
     with **no change** to `insights/`, `ct/` or `cv/`. If a shared helper must change, GE CT and GE CV are
     proven unchanged, as GE CV-6 Q1 did.
   - Not emailed, not scheduled. "Internal" appears in the title, the header and the file name.
3. **Reads:**
   - the five views;
   - identity and the fleet groups from `public.systems` / `sites` / `customers` and `config.acquisition` /
     `config.log`, as GE CV.

   Never `insight.*` or `log.*`. Every query has an ORDER BY.
4. **Fleet view.**
   - **Groups** (Q63): reporting, not reporting, polled without data, and the footer lists.
   - **Columns:**
     - system, model, site / customer;
     - last device day, and that day's coverage;
     - runs per covered day (30 d);
     - errors per covered day (30 d);
     - X-ray not possible (30 d);
     - generator faults (30 d);
     - remote link down (30 d);
     - not-exact share (all history);
     - clock.
   - Plain sums from daily, divided by **covered** days, never calendar days.
   - Ordered by errors per covered day, until findings exist.
5. **System view.** A panel shows only when its capability exists.
   - **Coverage strip** under every timeline: full / partial (hatched) / no data (grey, "no export covers
     this day").
   - **Use:** runs, exposure runs, fluoro starts per day, and the procedure mix (the allow-listed names, Q23).
   - **Errors and warnings:** per day, stacked by viewer group; a top-10 + other code table per period, with the
     full list behind a toggle. Information events (`pcv.event`) are shown by viewer group only (Q64).
   - **X-ray not possible and user messages.**
   - **Generator:** faults by kind, and tube counters (Q66).
   - **Detector:** temperature, detector and ambient, as the daily min / max with no band (normal band: §5,
     field service).
   - **Mechanics:** collisions by axis. They are everyday use, not faults.
   - **Connectivity and remote link:** counts, not rates.
   - **IP-PC.**
   - **Inventory:** tube type, software version (with history), and tube / generator change days (Q61).
   - **Accuracy:** the seconds per status, with the note "split / edge counts are lower bounds" (Q36).
6. **Period** 30 d / 90 d / 6 mo / all, default 90 d (GE). **Peaks clipped** with a full-scale toggle (GE CV Q8).
7. **The clock** is K1's wording and lower bound (GE CV §13.2 item 8): "Times and days are the device's own
   clock." A system whose newest device time is after the snapshot shows "clock ahead by at least N min".
8. **Internal only.** All 17 `pcv.*` catalog rows are `customer_visible = false` (010). A customer version is
   out of scope (Q62).

### 11.3 PHI: why nothing private can reach the page

- **The views read only `insight.philips_cv_*`** (and `metric_catalog`), which have **no text column from the
  data**:
  - labels are reviewed or `<group> code <n>` (Q35);
  - dims come from closed vocabularies (`verify_derive` check C);
  - procedure names are on the reviewed allow-list (Q23).
- **011's tests assert, from the parsed SQL:**
  - every view references only `insight.philips_cv_*` and `insight.metric_catalog`, never `log.*` or `public.*`;
  - none selects `event_hash`, `source_id` or `source_capture_datetime`.
- **Serial hashes don't leave `insight`** (Q61).
- **`dev/check_philips_cv.js` scans the built page** for IP, host, path, e-mail, AE-title and serial / hash-shaped
  tokens, and for any text field other than labels, names and the allow-listed procedures.

### 11.4 Questions — AGREED 2026-12-11 (the recommendation in each)

- **Q59. Viewer before CV-4 findings?** **Recommended:** yes. Show metrics, coverage, accuracy and inventory now,
  without a findings panel or column. CV-4 later adds `api.philips_cv_findings_v` (its own migration) and the
  panel, as GE CT added 008.
  - Not chosen: wait for CV-4. Findings need replay and tuning, so no page for weeks, although the data is live.
- **Q60. Migration number and scope.** **Recommended:** `011`, the next free number. No plan claims 011:
  - GE MRI's viewer views aren't designed;
  - Philips CT has no insight schema yet.

  It contains the five views plus the runner scope change in the same commit, tested and rehearsed as 010.
  - Not chosen: `sme_reports` reading `insight.*` directly. That breaks the "reports read only `api.*`" contract
    (§3 Q6), and the PHI argument above.
- **Q61. Tube / generator serials.** **Recommended:**
  - `inventory_v` gives each serial a per-system ordinal (`tube 1`, `tube 2`, by first seen) with its first and
    last day, never the hash;
  - `tube_counter` dims show a unit ordinal (`unit 1`, by first seen). It is numbered separately from `tube <n>`:
    the X-ray unit and the tube serial are different fields, and the page never pairs them (§11.7, review P3-6);
  - the page shows "tube changed on <day>".
  - Not chosen: passing the 10-hex hash through. It is a stable identifier of a physical serial, and the "mask
    serials in anything written" rule applies to reports.
- **Q62. Customer visibility.** **Recommended:** internal only, all `customer_visible = false`, as GE CV.
- **Q63. Fleet groups.**
  - **Recommended groups:**
    - *Reporting:* data in the last 7 device days, counted from the snapshot's UTC day (21 today).
    - *Not reporting:* has data, but none in 7 days (17). Shows "as of" its last day.
    - *Polled, no data* (7): listed, with "polled, no export reached the DB since 2026-05-01".
  - **Footer:** two collapsed lists:
    - configured but not polled (38);
    - Philips CV/IR in inventory but not configured (85).
  - Not chosen: the reporting window counted from the newest data day. The snapshot is what the reader sees.
- **Q64. Information events.** **Recommended:** `pcv.event` per day by viewer group, plus the period's top 10
  codes in a table. There are no per-code series for the 381-code tail, which keeps the page at a few MB.
  - Not chosen: per-code series for every code, roughly 228 k day-cells for `pcv.event` alone.
- **Q65. Accuracy display.** **Recommended:**
  - a per-system tile, "x % of counted seconds not exact (lower bounds: split / edge)";
  - the coverage strip marks days with any non-exact second;
  - counts are not adjusted.
  - Not chosen: hiding the accuracy. The 92-day overlap month (Jul, 1.67%) would read as exact.
- **Q66. Tube counters.** **Recommended:** a table per unit × counter, with the latest value and the increase
  over the period, behind a toggle, and no chart. What the counters mean is a field-service question (§5).
  - Not chosen: charting 456 dims.
- **Q67. Review set.** **Recommended:** you review the fleet view and three systems: the busiest, a biplane, and
  the one with the most `no_data` days. The fixture covers the same three.

### 11.5 Exit criteria (as GE CV §13.4)

- **011:**
  - tests: exact objects; scope accepts `api.philips_cv_*` and still refuses `api.foo`; the views equal the
    derived queries; the §11.3 assertions; 001–010 checksums unchanged;
  - local PG14 rehearsal with `roundtrip`;
  - Codex review closed;
  - you apply it between :25 and :40.
- **`dev/check_philips_cv.js`** (no DB; fixture taken from prod) passes everything GE's `check_cv.js` checks:
  - the build is deterministic, also with inputs reversed;
  - 0 page errors;
  - nothing scrolls sideways at 390 px;
  - "Internal" in the title, header and file name;
  - capability hiding;
  - markup stays text;
  - `--as-of`;
  - interaction.

  It also runs the §11.3 token scan.
- **A real build:** ≤ 10 MB; the dashboard and the slowest system × period in ≤ 2 s on the DEV VM.
- **`philips_cv/verify.js`** (read-only, one snapshot) finds 0 differences against independent SQL:
  - every fleet column, group and list;
  - every series and period total;
  - the code tables;
  - coverage and accuracy;
  - inventory ordinals;
  - the clock bound.

  A mutation probe plants one error per kind, and every one is caught.
- **GE CT and GE CV pages unchanged** (`ct/test`, `cv/test`, and their `dev/check_*` pass).
- **Your review**, with feedback recorded here.

### 11.6 Order and checkpoints

1. You answer Q59–Q67.
2. Build 011: tests, rehearsal, Codex review, then you apply it.
3. `data.js` / `model.js` / fixture.
4. `verify.js` on prod.
5. `render.js` / client / `check_philips_cv.js`.
6. A real build, then Codex reviews (data-model, page).
7. Your review.

Commits and pushes to DEV / dev: I do them (your permission, 2026-12-22), after a privacy scan.

011 is independent of the CV-5 five clean days: new views only, no table or stage change. It can be applied
during them.

### 11.7 011 built (2026-12-11, `hhm_rpp_ge`, uncommitted at writing; figures before the review fixes, §11.8)

- **Files:** `migrations/011_philips_cv_viewer_views{,.down}.sql`; scope `api.philips_cv_*` in `lib/sqlscan.js`
  (write targets and qualified calls), `lib/catalog.js` `inScope`, `run.js` messages; `test/m011.test.js`
  (7 tests). Suites: m008 2, m009 7, m010 8, m011 7, sqlscan 20, all pass. Mutations: 11/11 killed (serial or
  unit hash passing through, inventory rows in daily_v, a raw dim column, reading facts or `log.*`, the full-day
  rule, scope off or too wide in either file).
- **Views as built:** as §11.2, plus `inventory_v.ordinal`. `daily_v` leaves out `pcv.inventory`, so serials are
  only in `inventory_v`, as ordinals. Tube-counter units are numbered on their own (`unit <n>`, by first seen),
  not matched to `tube <n>`: the X-ray unit hash and the tube serial hash are different fields, and nothing
  links them.
- **Prod, read-only, view bodies run as queries (`~/philips_cv_evidence/cv6/` and the session scratchpad
  `m011/`):** capabilities, coverage and inventory (non-value columns, and the tube_type / sw_version values)
  equal `derived_sql.js` with 0 differences; `daily_v` equals the table without inventory, with tube dims
  rewritten (24,054 rows, 24 units, all `unit <n>/<Counter>`); 0 hex values in any view. Each view 0.25–0.6 s
  over all systems, ~0.3 s for one system.
- **Local PG14 rehearsal** (`~/philips_cv_evidence/cv6/m011/rehearse.sh`, `rehearse.log`): up to 10, masked rows,
  `roundtrip` (catalog identical), `up --apply` (+5, protected unchanged), views on the rows as intended
  (ordinals, NULL for an unknown field, no_data / partial / full), `insight_writer` refused (no grant), `down`,
  re-`up`. PASS.
- **Prod steps:** `~/philips_cv_evidence/PROD-STEPS-011.md`.

### 11.8 Review of 011 (2026-12-11; an independent Claude reviewer, given the code and the requirements only): closed

No P1. All findings accepted and fixed (uncommitted at writing):
- **P2-1, the tests didn't prove "view = derived query":** six SQL mutations left the suite green. The test now
  pins each view's whole body, as checked on prod; any edit must be re-checked there and re-pinned. Mutations:
  16/16 killed (the reviewer's six included).
- **P3-2, pushdown:** coverage_v read the spans through a shared CTE, so a `system_id` filter couldn't reach the
  index. It now reads the table directly in both places. daily_v's unit CTE still aggregates every system when
  the page filters with `= ANY(...)`: about 24 k rows today, accepted.
- **P3-3, fail closed:** a tube-counter dim that isn't `<10 hex>/<Counter>` now gives a NULL dim, and
  inventory_v reads only its four fields. Before, a malformed dim would have passed the hash through. The writer's
  `check_fact` prevents both today.
- **P3-4, P3-5:** the view comments say coverage_v's `local_day` is a date, and that ordinals are per snapshot.
- **P3-6:** the Q61 text no longer says units share the tubes' numbers.
- **P3-7, pre-apply (read-only, prod):** there is no existing `api.philips_cv_*` relation or function, and
  `pg_default_acl` is empty.

**After the fixes:** prod equality was re-run, with 0 differences on every check, and the local rehearsal passed
(`rehearse2.log`; the unknown field is now left out). Suites pass: m008 2, m009 7, m010 8, m011 8, sqlscan 20.

### 11.9 011 on prod; the first real build (2026-12-11)

- **011 applied by you** (`hhm_rpp_ge` `60db682`, promoted to staging and prod). Read-only check: schema version
  11 (`git_commit` 60db682), the five views, 0 hex values in any dim or value, 0 NULL tube dims.
- **Page:** `reports` `1e27f6d`, built from the real views, without the inline switch:
  `sme_reports/out/Avante-Philips-CV-Insights-Internal-2026-12-11.html`, 1.83 MB (load 3.9 s, build 1.3 s).
  Scanned: no hash, e-mail or IP (the three address-shaped strings are software versions).
- **`verify.js`** on the real views: 0 differences in 4,951 comparisons; `--probe` caught 20 of 20 planted errors.
- **Q67 review: page OK (you, 2026-12-22)**, on the rebuild of 2026-12-22 (`sme_reports/out/Avante-Philips-CV-Insights-Internal-2026-12-22.html`; verify 0 / 4,956, probe 20 / 20). Was left: your review (Q67: the fleet view, then the busiest system, a biplane, and the one with the most no-data
  days). `PHILIPS_CV_INLINE_VIEWS` is dev-only and now unused; remove it in the next page change.

---

## 12. CV-4: findings — design (drafted 2026-12-11; Q68–Q86 AGREED 2026-12-22: the recommendation in each)

**What CV-4 is** (§2 item 8, §4): rules that turn `insight.philips_cv_daily` into open / resolved findings in the shared
`insight.findings` (`source = 'philips_cv'`, keys `pcv_*`), replayed over the history first, then kept current by the
stage. Precedent (read only): `hhm_rpp_ge` PLAN-CV §10 (GE CV-4), PLAN-MRI §9 (MRI-4), PLAN-CT §14, and the code in
`insight/findings/` (`state.js`, the fold) and `insight/cv/findings/`, `insight/mri/findings/`. **Q68–Q86 AGREED 2026-12-22** (you accepted the recommendation in each).
Nothing was built, committed or written; every number below comes from read-only queries.

**Evidence:** `~/philips_cv_evidence/cv4/` (README is the index: `sql/` → `out/`, the replay in `js/`). Read through
`q.js` only, insight tables and `api.philips_cv_*` views only (no `log.*`), device days bounded to 2026-05-01 …
2026-12-31, data through the extract watermark of 2026-12-11 15:18 UTC. **System ids are masked in this section and in
the evidence:** `S01` … `S38` = the 38 systems of `api.philips_cv_coverage_v` in `system_id` order (the `sys` CTE in
`cv4/sql/01` maps them back); sites `T01` … the same way (`sql/07`). No serial or unit hash was read.

**Method (as GE CV §10 / MRI §9):** the daily cells of every candidate series, per system; each candidate rule replayed
day by day with GE CT's own fold (`hhm_rpp_ge/insight/findings/state.js` `step`, required read-only): open on a trip,
severity never falls, resolve after 14 evaluated days without a trip, one open finding per key. Evaluated days = the
system's **covered** device days (`coverage_v` `full` or `partial`); a `no_data` day is not evaluated, so it never
counts toward a resolve (§2 item 5). Baseline = the median over the data days in D−28..D−1, ≥ 7 needed. 7 d = D−6..D.

### 12.1 Evidence (read-only, prod, 2026-12-11)

**The history is short.** May and June captures were detached before CV-2 ran (§8.1, `out/80`), so 37 of 38 systems
start between 2026-06-22 and 07-23; one (S16) has covered days from 05-01. In all: **4,506 covered system-days =
148.2 system-months**; 24 systems reporting (a covered day on or after 12-04). Identity facts (tube type, serials, tube
counters) start 2026-06-22 (`out/03`).

| Candidate | What the series show (`out/10`–`25`) | Reading |
|---|---|---|
| **Error storm** (`pcv.error`) | 38 systems; errors on 3,152 of 4,506 covered days; median of the systems' medians 9 a day. With GE's test (≥ 300 and ≥ 10× baseline) on **all** errors: 37 storm days on 12 systems, **29 of them one code, 620000008** (DICOM DUL violation, 295–6,372 a day). On the **residual** (below): 9 days on 4 systems at 300, 21 days at 100 | 620000008 bursts hit several systems of one site on the same day (15 days with ≥ 3 systems; sites T01, T07, T02; `storm_days.js all`). That is the signature of something on the network probing DICOM ports, not of a device fault. The residual storms are single-subsystem bursts: Xper module errors (650000049), generator programming / validation failures, fatal software exceptions, SIB GENCAN errors, detector configuration errors |
| **Standing error codes** | Three single codes run for weeks at a level the baseline absorbs: S35 510610010 (device programming failure: X-ray generator) ~1,000 a day in June–July, then stops; **S12 70000151** (image processing malfunction, missing images on a display) ~250 a day every month since June; S08 650000049 in July–August (`out/24`) | A storm rule with a baseline can't see a storm that was already running when the history starts |
| **Warning storm** (`pcv.warning`, minus connectivity, remote link, collisions) | At ≥ 1,000 and ≥ 10× baseline: 6 days on 2 systems: **S08** collimator wedge failed (40000023, 1,518 and 1,738 a day, 10-26 and 11-06) and gcLog cleanup errors (11-04); **S23** drive error: user undervoltage (63001046, 1,527–3,862 a day, 07-14 → 07-23). At ≥ 300: 16 days on 6 systems, adding site-wide COM / DICOM warnings on 07-21/22 (the DUL days) and S27's statistical parameter errors (`out/21`) | Real mechanics events appear as warnings, not errors |
| **X-ray not possible** (510032770) | 36 systems; **on 1,924 of 4,506 covered days (43%)**, median 2 on a day that has any; maxima 46 (S08 10-26), 39 (S25 07-28), 38 (S36 11-03) (`out/16`) | A routine message. Only a jump says something |
| **Generator: mains power** (`mains_undervoltage`, `miu_phase`, `adu_undervoltage`) | 14 systems; the three kinds always together; **9 days with ≥ 3 systems on the same day**, each the systems of one or two sites (T08: S10–S14; T03: S33–S35; with S31 of T05, S17 or S37 on some) (`out/11`, `out/07`) | Site power dips, seen by the systems there |
| **Generator: tube / HV** (`grid_leakage`, `tube_arcing`, `tube_adaptation_required`, `generator_exception`) | **S36 grid leakage current out of range on 47 days since 09-10 (1,438 rows), still on 12-10.** Tube arcing on 6 systems (2–11 days each), matching the rise of their `ArcingCounter` (S12 93→95, S13 507→510, S14 29→36, S35 72→85, S37 85→96). S08 "tube has to be adapted" 08-05 and 11-03 → 11-05 (531 rows). S27 generator exception on 61 of 134 days (≤ 10 a day) | The strongest hardware signal in the data |
| **Detector temperature** | Two model clusters (~30 °C and ~40–46 °C daily max). **0 days ≥ 4 °C above the system's own 28-day median; 5 days at +3 °C** (`out/12`) | Nothing to find without the normal band (§5, field service) |
| **IP-PC POST / disks** | POST disk failures logged at every boot: S11 and S37 on 113 of 165 days each, S17 60, S20 53, S28 47. "One or more POSTs failed" alone (no disk named): S21 102 days, S30 71 (`out/17`) | Standing disk faults on a few systems; the generic POST line adds standing noise |
| **Archiving** (`archive_job_failed`, `storage_commit_failed`) | Job failures on 25 systems, 347 days; mostly episodes of 1–3 weeks (S07, S08, S11); **S26 standing** (114 and 109 of 169 days) (`out/15`) | Episodes, one standing system |
| **Archive configuration, DICOM association** | `archive_config` on 26 systems, 2,026 days; `dicom_assoc_error` 112–145 days on three T08 systems; `dicom_assoc_warning` 441 k rows on 35 systems | Standing configuration states |
| **Remote link** | `psa_died` on 23 systems, 1,467 days (78 k rows). **6 systems never logged `connected`** (S07, S19, S20, S21, S34, S37; all of site T10). The only "lost" episodes (`not_connected` ≥ 3 days of 7, none `connected`, after having connected) **all start 2026-08-21 on S16, S17, S26: the three systems of site T06** (`out/14`, `out/07`) | A site or provider event, and a configuration state; not a device fault |
| **Tube / generator / software change** | **0 changes** in the history: no serial first seen after a system's first identity report (two biplanes report two serials from day 1); one software version per system on all 37 (`out/22`). Tube counters: 5 decreases, all one unit (S34 unit 2) reading 0 for a day and back (`out/20`) | The rule can't be shown on real data yet |
| **Collisions** | 15 systems, 578 days, median 2 a day (`out/18`) | Everyday use (GE CV F4) |
| **Late data** | 592 of 2,090 exports (28%) reach ≥ 3 device days back, 55 more than 7 (`out/08`). Each touched day is rebuilt (Q37) | A day's counts can change after the findings were evaluated (Q79) |

**Shared tables (read from the migrations and prod, `out/00`, `out/06`):** `insight.findings.source` has no CHECK; the
key `(system_id, finding_key, opened_at)` and the one-open index don't include `source`, but `pcv_` keys can't collide.
`finding_catalog.finding_key` must match `^[a-z][a-z0-9_]*$` and is the findings' foreign key, so the catalog rows must
exist before the first finding. Every view on `insight.findings` filters its own source (`ge_ct_findings_v`,
`ge_ct_system_summary_v`, `ge_cv_findings_v`, `ge_cv_system_summary_v`); GE CV and MRI verifiers select their own
prefix (`cv_`, `mri_`); the GE CT verifiers select CT key families (C1-Philips, §8.3). `insight_writer` already has
DML on both tables. **One Philips change is needed:** the CV-5 rehearsal's `OTHERS_SQL` (`stage.js`) fingerprints
`findings` and `finding_catalog` whole ("no finding yet"); it must leave out `source = 'philips_cv'` / `pcv_` rows.

### 12.2 Proposed rules (replayed)

Keys `pcv_`; category `reliability` unless said; `customer_visible = false` for all (Q80). Every rule is per system.

| # | Finding key | Rule | Severity | Replay (`out/30`, `out/31`) |
|---|---|---|---|---|
| 1 | `pcv_error_storm` | **spike:** a storm day = residual `pcv.error` ≥ 100 and ≥ 10× max(baseline, 1), in the last 7; **persistent:** one residual code ≥ 50 a day on ≥ 5 of the last 7 data days | high with ≥ 3 storm days in 28, else medium | 12 on 11 systems, 5 open (3 on reporting systems): S08 07-15 → 09-03 (high, Xper module 650000049) and 10-30 → 11-11 (high, generator programming / validation); **S26 12-02 → open** (fatal software exceptions 730999900/01, ~280 a day each); **S29 12-07 → open** (SIB GENCAN error 80010014, ~250 a day); **S12 07-06 → open** (persistent, 70000151); S35 06-26 → 07-25 (persistent, 510610010); S06, S07 (650000049), S25 (70000151, stopped sending); S19 (detector configuration), S31, S36 short |
| 2 | `pcv_warning_storm` | residual `pcv.warning` ≥ 1,000 and ≥ 10× max(baseline, 1) on a day in the last 7 | high with ≥ 3 such days in 28, else medium | 2: **S08 10-26 → 11-26** (high, collimator wedge), **S23 07-14 → open** (high, drive undervoltage; stopped sending 08-02) |
| 3 | `pcv_xray_not_possible` | a day with ≥ 10 "X-ray not possible" and ≥ 5× max(baseline, 1) in the last 7 (the absolute test alone while there is no baseline) | medium | 21 on 15 systems, 3 open: **S14 12-07 → open**, **S19 11-24 → open**, S25 (stopped); 0.14 per system-month |
| 4 | `pcv_tube_generator_fault` | grid leakage, tube arcing, tube adaptation or generator exception on ≥ 2 data days of 7, or ≥ 20 on one day | high with ≥ 7 such days in 28, else medium | 9 on 6 systems, 2 open: **S36 09-11 → open (high, grid leakage)**, **S27 06-30 → open (high, generator exception)**; S08 08-05 and 10-26 → 11-26 (tube adaptation, generator exception); S35 tube arcing ×3 (the last with grid leakage), S37 tube arcing, S07 generator exception |
| 5 | `pcv_mains_power_fault` | mains undervoltage / MIU phase / ADU undervoltage on ≥ 2 data days of 7 | low; category `environment` | 14 on 7 systems (T08, T03, T05 and S37), 0 open; S34 and S35 four times each, on the same days |
| 6 | `pcv_ippc_disk_failures` | an IP-PC disk failure (`post_disk`, `image_disk`, `os_disk`) on ≥ 3 data days of 7 | medium | 14 on 10 systems, 8 open (5 on reporting systems): **S11 and S37 07-02 → open** (every boot), **S17 08-04 → open**, S26 12-04 → open, S36 12-03 → open; S20, S23, S28 open at their last day |
| 7 | `pcv_archive_failures` | archive job failed or storage commit failed on ≥ 3 data days of 7 | low | 19 on 13 systems, 4 open; **S26 06-30 → open** (standing); episodes on S07 ×3, S08 ×3, S11 ×3 |
| 8 | `pcv_tube_changed` (event) | a tube or generator serial ordinal first seen after the system's first identity report; opens on that device day, resolves 30 days later or at the next change (CT `tube_replaced`) | info; category `tube` | **0** (no change in the history). Evidence: field and ordinals only, never the hash (Q61) |

**Total (rules 1–7):** 91 findings on 29 systems, **0.61 per system-month**; 23 open, **13 on the 24 reporting systems**
(`out/34`):

| Reporting system | Open |
|---|---|
| S11, S37 | IP-PC disk failures (since their first days) |
| S12 | error storm, persistent: 70000151 (since 07-06) |
| S14 | X-ray not possible (12-07) |
| S17 | IP-PC disk failures (08-04) |
| S19 | X-ray not possible (11-24) |
| S26 | error storm (12-02), IP-PC disk (12-04), archive failures (standing) |
| S27 | tube / generator: generator exception (high, since 06-30) |
| S29 | error storm: SIB GENCAN (12-07) |
| S36 | **tube / generator: grid leakage (high, since 09-11)**, IP-PC disk (12-03) |

The other 10 open findings are on systems that stopped sending; they stay open at their `data_through` (Q80). 9 systems
have no finding.

**The storm residual** = `pcv.error` by code (dim) minus: the codes of rules 3–7 (510032770; the 11 generator-fault
codes; the 7 IP-PC codes; 570000016, 620000013, 670000208) and **620000008** (Q69). It is exact from
`philips_cv_daily` because `pcv.error` has dim = code, whatever named facts a row also emits (MRI F2's argument; CV's
"one named fact per row" note doesn't apply). New codes count until reviewed. The warning residual is the same over
`pcv.warning`, minus also the connectivity and remote-link codes and collisions (63001127).

**Sensitivity** (findings / open / open on a reporting system / systems; `out/32`):

| Change | Effect |
|---|---|
| storm floor 300 (GE) / 200 / 50 | 8/3/2/6 · 10/4/3/8 · 16/5/3/14 (base 12/5/3/11). 300 drops S29's SIB GENCAN week (open now) and S31; 50 adds single days of 50–100 |
| storm with 620000008 counted | 20/11/4/18: +8 findings, every one a DUL burst |
| storm without the persistent variant / persistent at ≥ 20 a day | 10/4/2/9 (loses S12, S35) / 20/5/3/13 (adds S13, S14 DICOM association weeks) |
| warning storm floor 300 / 500 | 8/5/1/6 / 3/1/0/3 (base 2/1/0/2) |
| X-ray not possible floor 5 / 15 / 20; factor 3 | 67/17/10/33 · 6/1/0/6 · 4/1/0/4; 25/4/3/15 (base 21/3/2/15) |
| tube / generator on ≥ 1 day / ≥ 3 days | 28/4/4/17 / 7/2/2/4 (base 9/2/2/6) |
| mains power on ≥ 1 day / ≥ 3 days | 37/9/7/14 / 5/0/0/3 (base 14/0/0/7) |
| IP-PC every POST dim / disk on ≥ 5 days | 20/13/7/15 / 10/4/3/6 (base 14/8/5/10) |
| archive on ≥ 2 days / ≥ 5 days | 41/14/7/23 / 4/2/1/3 (base 19/4/1/13) |
| full-coverage days only (partial days not evaluated) | 92 vs 94 findings over every replayed candidate (the remote-link one included); the rest are opening days shifted at the history start (`out/33`) |
| "sustained weekly rise" (7-day residual ≥ 3× the 4 weeks before), on top of rule 1 | 27 / 12 findings at a weekly floor of 50 / 100, almost all in the first weeks of the history (thin baselines) (`out/23`): not proposed |

**One episode, several findings** (as GE CV §10.2): S08 2026-10-09 → 11-26 opens X-ray not possible, tube / generator
(tube adaptation), warning storm (collimator wedge) and error storm (generator programming and validation failures).
**One site, several systems:** mains power and the 620000008 bursts arrive per site. Linking either is a viewer
concern (Q86), not a rule change.

### 12.3 Not findings in v1 (data only, shown in the viewer)

- **Detector / ambient temperature:** no normal band (§5); no excursion ≥ 4 °C over a system's own median.
- **Remote link** (`psa_died`, `not_connected`): standing on 6 systems that never connected; the only "lost" episodes
  are one site on one day (Q75).
- **620000008 DICOM DUL violations and DICOM association warnings / errors:** network-side and per site; standing on
  T08.
- **Archive configuration problem:** standing on 26 systems.
- **Collisions:** everyday use (GE CV F4).
- **User messages** (`fault`, `geometry_partly_available`, the user-message X-ray-not-possible): 31–37 systems, 517–1,986
  days; the cause text is masked (Q20).
- **Software version changes:** none seen; the viewer's inventory history shows them (Q61).
- The §2 watch list (exams, beam-on time, power-on hours, environment sensors).

### 12.4 Design (follows GE CV §10.4, MRI §9.4)

- **Files** (new): `insight/philips_cv/findings/`:
  - `context.js`: dense per-system day series from `philips_cv_daily` (`pcv.error` and `pcv.warning` by code, the named
    metrics by dim) and the covered days from the coverage query (§9.1), in the shape GE's fold expects
    (`days [{n, day, start_at, last_at}]`, `by_day`, `empty`);
  - `rules.js`: the registry of §12.2, `validate` (prefix `pcv_`, internal only, known categories), `catalog_rows()`;
  - `load.js`: daily cells, covered days, inventory ordinals;
  - `run.js`: rehearse / apply / replay; `as_philips_rows` sets `source = 'philips_cv'` and refuses a non-`pcv_` key
    (as GE CV `as_cv_rows`); its reconcile, writes and deletes are filtered by `source = 'philips_cv'`;
  - `verify_sql.js` / `verify.js`: independent SQL (`RANGE` windows over covered days, `percentile_cont` baselines,
    CT's island method) equals the stored rows field by field; catalog `pcv_*` = registry; invariants (as GE CV).
- **The fold is GE's, vendored** (Q81): `hhm_rpp_ge/insight/findings/state.js` and the two pure files it requires,
  byte-identical, with a checksum test (as `db.js`, `stage_wrapper.js`).
- **Times** (Q85): windows on device days. `data_through` and the evidence's days are device days.
- **Evidence (jsonb):** codes, closed-vocabulary dims, counts, device days, thresholds; tube changes as field +
  ordinal. Never a label from the data, a serial or unit hash, or text: `verify` checks every string in it against
  those forms (as CV-3 check C).
- **Modes** (Q79): each run replays, from its first covered day, every system whose daily changed since the last
  findings run (derive's pending protocol records them), and makes that system's `philips_cv` rows exactly the replay.
  `--replay` does every system. *Built differently (§12.8): every run replays every system.*
- **Interlocks (as GE CV, with its P2 fix):** runs only as `insight_writer`; schema ≥ the CV-4 migration; a successful
  `philips_cv_derive` on record, no pending days, codes paid; covered days with facts = days in daily, both ways.
- **Stage** (Q84): a findings step after derive in the CV-5 stage, behind its own switch; job state
  `philips_cv_findings` (no migration: `job_state` takes any name, §10.1).
- **Shared code:** none changed in `hhm_rpp_ge` except the migration (Q82). `OTHERS_SQL` in Philips `stage.js` scoped
  (§12.1).

### 12.5 Questions (Q68–Q86) — AGREED 2026-12-22 (the recommendation in each)

- **Q68. The rule set.** **Recommended:** rules 1–8 of §12.2 with their thresholds, and the §12.3 data-only list.
  - Not chosen: fewer rules now (storm, X-ray not possible, tube / generator only). Rules 5–7 are cheap, internal and
    low / medium, and their replay is understood.
- **Q69. The error storm.** **Recommended:** residual as §12.2 (620000008 left out), floor 100 and 10×, plus the
  persistent variant under the same key (as MRI F8's spike / persistent table rule).
  - Not chosen: GE's floor 300. Philips error days are lower (median 9 a day against GE CV's ~35), and 300 drops
    S29's SIB GENCAN week, open now.
  - Not chosen: counting 620000008. It adds 8 findings, every one a per-site DUL burst.
  - Not chosen: a separate `pcv_persistent_error_code` key. It splits one kind of evidence in two.
- **Q70. Warnings.** **Recommended:** their own key, `pcv_warning_storm`, floor 1,000 and 10×: 2 findings, both
  mechanics hardware (collimator wedge, drive undervoltage).
  - Not chosen: floor 300. It adds the 07-21/22 site-wide COM / DICOM warnings (the DUL days) and S27's statistical
    parameter errors.
  - Not chosen: errors and warnings in one storm. Warnings run ~2.5× errors and would swamp the error baseline.
- **Q71. X-ray not possible.** **Recommended:** the spike rule (≥ 10 a day and ≥ 5× baseline), medium.
  - Not chosen: "recurring" (≥ N days of 7). It is on 43% of covered days, so the finding would open early and never
    resolve on most systems.
  - Not chosen: floor 5 (67 findings) or 15 (6). 10 is the knee.
- **Q72. Generator faults: two keys.** **Recommended:** `pcv_tube_generator_fault` (medium / high) and
  `pcv_mains_power_fault` (low, `environment`).
  - Not chosen: one key. It would rank a site's power dips with S36's grid leakage.
  - Not chosen: mains power as data only. It recurs at 4 sites, and a low internal finding costs nothing. Each system
    at a site gets its own finding (Q86).
- **Q73. IP-PC.** **Recommended:** disk failures only, on ≥ 3 days of 7, medium.
  - Not chosen: every POST dim. It adds standing "one or more POSTs failed" findings with no disk named (S21, S30, S02).
  - Not chosen: high at ≥ 14 disk days in 28. S11 and S37 would be high for five months with nothing changing.
- **Q74. Archiving.** **Recommended:** `pcv_archive_failures`, low, on ≥ 3 days of 7. Unarchived images matter to the
  customer, and 12 of 13 systems show episodes, not a standing state.
  - Not chosen: data only, as GE CV's dose export (F3). That would also be reasonable; S26 is standing.
- **Q75. Remote link.** **Recommended:** data only in v1, plus a field-service question: is Philips remote support
  expected to be connected on these systems at all?
  - Not chosen: `pcv_remote_link_lost` (low). Its 3 findings are one site on one day (T06, 08-21), and the 6
    never-connected systems would be invisible to it or, with a looser rule, open forever.
- **Q76. Tube or generator changed.** **Recommended:** build the event rule (rule 8, info), tested on synthetic
  fixtures, since the history has no change.
  - Not chosen: wait for a real change. There would still be nothing to test on.
  - Not chosen: detect a change from a counter reset. Counters glitch to 0 for a day (5 times on one unit).
  - Software version changes stay in the viewer's inventory, with no finding.
- **Q77. Data only.** **Recommended:** the §12.3 list.
- **Q78. Evaluated days.** **Recommended:** covered days, `full` and `partial`. A `no_data` day is not evaluated:
  - it never resolves a finding;
  - it never enters a baseline.

  Partial counts can only be lower, so they can delay a trip, never cause one.
  - Not chosen: `full` days only. Each system's last day is always `partial` (§9.6 P2-3), so findings would lag a day,
    and the replay loses 2 findings at the history start.
- **Q79. Late data.** **Recommended:** each run replays every system whose daily changed since the last findings run
  and writes exactly the replay. "Replay = incremental" then holds by construction. A late export can move a past
  finding, which is the point of Q37.
  - Not chosen: GE's default mode, which evaluates the last 7 days, never changes a resolved row and reports drift.
    28% of exports reach ≥ 3 days back, so drift would be routine.
  - The replay is cheap: all 38 systems × 8 rules took ~4 s in the unoptimised evidence script.
- **Q80. GE conventions.** **Recommended:**
  - 14 evaluated quiet days for every rule;
  - severity never falls;
  - a system that stops sending keeps its findings as they were, with `data_through` shown (MRI F10). Not chosen:
    resolving on staleness, which reads "stopped sending" as "fixed";
  - all `customer_visible = false`;
  - a field-service note, not code (below).
- **Q81. Where the fold comes from.** **Recommended:** vendor GE's `insight/findings/state.js` and its two pure
  dependencies byte-identical, with a checksum test, as `db.js`.
  - Not chosen: requiring them across repos. That ties `/home/prod/hhm_rpp_philips` to the GE checkout's path and
    version.
  - Not chosen: a port of `step`. Two folds would drift.
- **Q82. Catalog rows and the view: by migration.** **Recommended:** one `hhm_rpp_ge` migration with:
  - the 8 `pcv_*` `finding_catalog` rows (as 010's metric rows, Q26);
  - `api.philips_cv_findings_v` (`source = 'philips_cv'`, catalog labels; Q59), in the scope 011 opened.

  The runtime never writes the catalog; `verify` checks catalog = registry.
  - Not chosen: syncing the rows at run time, as GE CV and MRI do. The grant allows it, but that breaks Q26's one
    writer and reviewed versions.
- **Q83. The migration number.** **Recommended:** the next free number when it is built. Both this plan and the MRI
  plan (§2 item 3, Q8, MRI-1 row) name `012`. Whichever reaches its review first takes 012, the other 013, and the
  plan text says "next free".
  - Not chosen: reserving 012 for MRI-1 now. MRI's Q1–Q10 are still open, and CV-4's migration is small.
- **Q84. The stage.** **Recommended:** a findings step after derive in the CV-5 stage, behind its own switch,
  `INSIGHT_PHILIPS_CV_FINDINGS_ENABLED` (absent = off). Order:
  1. the first `--apply --replay` by hand;
  2. `stage --rehearse`;
  3. you enable the switch;
  4. five clean days.

  It does not start before CV-5's own five days close (§10.9).
  - Not chosen: the existing switch. A findings rollback would stop extract and derive too.
- **Q85. Instants.** `findings` needs `timestamptz` (`opened_at`, `resolved_at`, `window_*`, `last_evaluated`), and
  Philips has only the device wall clock (no clock table, Q45; 10 NULL site zones, I6). **Recommended:** write the
  wall-clock time labelled as UTC (`opened_at` = the device day's 00:00+00), with `data_through` and the evidence days
  as the reference, and say so in the view comment. That is exact and reversible.
  - Not chosen: the site's zone. 10 systems have none, and it would mix two clocks in one row.
- **Q86. The viewer.** **Recommended:** a small CV-6b after the migration is applied:
  - a findings panel per system, with first data day and `data_through`;
  - an open-findings column in the fleet view, and ordering by it, replacing errors per covered day (§11.2 item 4);
  - a "same day at this site" mark (Q72, §12.2).
  - Not chosen: findings only in the view, with no page change. The fleet view would keep ordering by raw errors.

**Field-service note** (adds to §5; not code):
- S36's grid leakage since 09-10;
- S27's daily generator exceptions;
- S11 / S37 disk POST failures at every boot;
- S12's 70000151 (missing images on a display, ~250 a day);
- what 620000008 bursts mean (a network scanner?);
- remote support on Avante-serviced systems (Q75);
- whether "X-ray not possible" counts above 10 a day need service.

### 12.6 Exit criteria (as GE CV §10.7, MRI §9.6)

- **Locally:**
  - `node --test` for rules: every rule's boundaries, the persistent variant, the event rule on synthetic changes;
  - the vendored fold's checksums;
  - as-of purity and preflight refusals;
  - the evidence-string check;
  - a masked fixture from prod (codes, dims and counts only) whose replay equals §12.2, any difference explained by new
    data;
  - local PG14 rehearsal:
    - pass 2 = 0 changes;
    - incremental runs = the replay;
    - `verify-findings` = independent SQL;
    - seeded `ge_ct` / `ge_cv` / `ge_mri` rows and catalog untouched;
  - migration tests: exact objects, only `pcv_*` rows, the view filters `philips_cv`, earlier checksums unchanged,
    `roundtrip`;
  - one review closed.
- **On prod** (you run each step):
  - the migration applied, checked read-only;
  - `findings --rehearse --replay` = the §12.2 list as of that day, differences explained;
  - every medium / high finding explained by its codes and series;
  - `--apply --replay`, then `verify-findings` PASS;
  - the GE CT / CV / MRI verifiers and pages unchanged;
  - the stage step: rehearse, enable, five clean days, replay = stored.

### 12.7 Order of work

1. You answer Q68–Q86.
2. Build `insight/philips_cv/findings/` (vendored fold, rules, verify, fixture), the `OTHERS_SQL` scope, tests, local
   rehearsal.
3. The migration in `hhm_rpp_ge` (number by Q83): tests, PG14 rehearsal with `roundtrip`.
4. One review of both, closed once findings converge.
5. You apply the migration; I check it read-only. Then you pull Philips and run `findings --rehearse --replay`, then
   `--apply --replay` and `verify-findings`.
6. The stage step (Q84), after CV-5's five days: `stage --rehearse`, you enable, five clean days.
7. CV-6b (Q86).

Commits and pushes to DEV / dev: I do them (your permission, 2026-12-22), after a privacy scan.

### 12.8 Build (2026-12-22; §12.7 steps 2–3)

**What was built.**
- Philips (`hhm_rpp_philips`):
  - `insight/findings/{state,rules,context}.js`: GE's fold, vendored byte-identical (GE `63377f7`); the checksums are
    tested.
  - `insight/philips_cv/findings/`:
    - `context.js`: covered days, series, exclusion lists 23 / 29;
    - `rules.js`: the 8 rules of §12.2, v1;
    - `load.js`;
    - `run.js`: preflight, per-system transaction, job state `philips_cv_findings`, rehearsal;
    - `verify_sql.js` / `verify.js`: independent SQL, invariants, evidence check, inventory, catalog check.
  - `cli.js`:
    - `findings`: a rehearsal, rolled back;
    - `findings --apply`;
    - `verify-findings`: read-only.
  - `stage.js`:
    - the findings step behind `INSIGHT_PHILIPS_CV_FINDINGS_ENABLED=true`; it runs only when derive is caught up;
    - `OTHERS_SQL` leaves out `philips_cv` rows;
    - `stage --rehearse` includes the step from schema 12 and runs `verify-findings` on the result.
  - `tools/build_findings_catalog_sql.js`: the catalog INSERT. Only the migration writes the catalog.
  - Fixtures:
    - `cv4_masked_20261222.tsv.gz`: systems S01–S38; codes, dims, counts and covered days only; serials as field +
      ordinal;
    - `cv4_design_replay_20261211.tsv`: the §12.2 list.
- GE (`hhm_rpp_ge`):
  - `migrations/012_philips_cv_findings.sql` (+ `.down.sql`): the 8 `pcv_*` catalog rows and the view
    `api.philips_cv_findings_v`;
  - `m012.test.js`;
  - `m011.test.js`: its version list is now bounded at 011.

**Deviations from the design.**
- **Q79, modes.** Every run replays every system from its first covered day and writes only the differences. There is
  no incremental mode and no `--replay` flag.
  - Why: coverage can change without daily changing. A new export span over a quiet day changes the quiet-day resolve
    with no daily row touched.
  - Cost: a full pass is 0.4–0.8 s for 38 systems.
- **Q83, migration number.** CV-4 takes 012; MRI-1 takes 013.
- **Commands.** `findings` replaces `findings --rehearse --replay`. `findings --apply` replaces
  `--apply --replay`.

**Evidence** (`~/philips_cv_evidence/cv4/rehearse/`; prod reads read-only).
- **Tests.** All pass:
  - Philips: count 22, derive 14, findings 22, load 15, rules 18, stage 30;
  - GE insight: every suite;
  - GE migrations: m008–m012, sqlscan.
  - Mutation run on the rules: 11 of 12 killed. The one survivor is equivalent: cells on uncovered days, which no rule
    reads.
- **Prod replay, read-only, same code.**
  - As of 2026-12-11, the result is identical to the §12.2 list (91 rows).
  - Full replay on 12-22: 99 findings, 28 open:
    - error 13 / 5;
    - warning 2 / 1;
    - x-ray not possible 23 / 4;
    - tube / generator 9 / 2;
    - mains 17 / 3;
    - IPPC disk 14 / 7;
    - archive 21 / 6;
    - tube changed 0.
  - Independent SQL = JS: 99 = 99, 0 differences, 0 unsafe evidence strings, 4.4 s.
- **Local PG14, `ir_cv4` (`rehearse4.sh`; real derived data, 3 systems, 0 findings).** Every check PASS:
  - before 012, refused with "schema 11 < 12";
  - `roundtrip`; up;
  - rehearsal, apply, verify, and a second apply with 0 changes;
  - job state watermark = derive's;
  - refusals: pending days, an edited catalog;
  - stage with the switch off (no step) and on;
  - `stage --rehearse` PASS with findings;
  - down with findings, then up identical;
  - no sessions or locks left.
- **Local PG14, `ir_cv4b` (`rehearse4b.sh`; the masked fixture, 38 systems).**
  - Rehearsal PASS:
    - pass 1: 99 inserted;
    - pass 2: 0 changes;
    - truncated pass (each system as of last day − 28): 78 findings, ~25 updated, −21 deleted;
    - full pass after it: +21, ~25;
    - from empty = the same;
    - all 5 verify checks PASS.
  - `--apply`; `verify-findings` PASS (99 = 99); a second apply: 0 changes.
  - Seeded `ge_ct` / `ge_cv` / `ge_mri` rows, one of them on a Philips system id: untouched. The non-`pcv_` catalog:
    untouched.
  - Tampering repaired by the stage step:
    - a lost row: +1;
    - an edited row: ~1;
    - two stray `pcv_` rows: −2;
    - an open row set resolved: ~1;
    - the result = the clean fingerprint; verify PASS.
  - 012 down with 99 findings present, then up and apply: the same fingerprint.
  - Known limit: `stage --rehearse` on this database FAILs by construction. Its full derive rebuild replaces the
    loaded daily, because the fixture's facts are placeholders. The findings steps inside its runs saw the real
    daily: 99, 0 changes. On `ir_cv4` it PASSes.

**Review (2026-12-22, one independent pass; closed).** No serious findings. It confirmed four things:
- Nothing can touch other sources' rows or the non-`pcv_` catalog.
- Locks and rollback hold.
- The rules match §12.2 / §12.4.
- The SQL check shares no assumption with the JS.

Five low findings, all fixed:
1. The `findings` rehearsal ran in READ COMMITTED. A GE job committing during it could make the fingerprint check
   FAIL. → REPEATABLE READ, as the stage rehearsal and GE MRI already use.
   - The same issue in GE CV's findings rehearsal is newly reachable now that Philips writes rows → also REPEATABLE
     READ (GE repo).
2. `verify-findings` read on several snapshots. → one read-only REPEATABLE READ transaction.
3. The "every daily day covered" check counted `sw_version` rows. Their day comes from the export metadata's host
   time (A6), not a span, so one could block every run. → left out of that check; no rule reads them.
4. The job state's `stats.error` was not masked. → `safe_message`, as derive.
5. The independent SQL depended on the session TimeZone. → timestamp / date arithmetic only.

Proven locally (`cv4/rehearse/review_fixes.sh`):
- `verify-findings` PASS with the session and node in America/New_York, and in Asia/Kolkata / Pacific/Auckland;
- a `sw_version` row on an uncovered day is not flagged, and any other uncovered row still is;
- a `ge_ct` update committed during the rehearsal: still PASS, `others_unchanged`;
- `stage --rehearse` on `ir_cv4`: PASS.

Prod, read-only, before 012 (`out/98_cv4_verify_preprod_20261222.txt`):
- inventory PASS;
- independent SQL 99 findings;
- the table and catalog are still empty, as expected.

### 12.9 CV-4 closed (2026-12-28): five clean days met, verify PASS

On prod: GE `2b44d41` (migration 012 applied 2026-12-22 20:26 UTC) and Philips `4b21c55`. `findings --apply`
ran at 20:41 (99 findings, 27 open), and the stage step was switched on before the 21:18 run. Window: 2026-12-22
21:18 to 2026-12-28 12:48 UTC (about 135 h). Watch, job state, GE fingerprint and verify output:
`~/philips_cv_evidence/out/99_cv4_fivedays_20261228.txt`. Verify ran read-only from the dev machine on the same
code as prod.

| Check (§12.6, PROD-STEPS-CV4 §8) | Result |
|---|---|
| slots | 270 / 271 with one run; 1 missing (below); none duplicate |
| stage | a summary on every run, clean every run; a findings step on every run; 0 stage errors; no "derive not caught up" skips |
| reconcile | ok on every UTC date, differ 0, left 0 |
| ingest | 0 ingest errors; 37 WARN per run, as the baseline |
| time | stage median 7.3 s (no new export), 16.2 s (with exports), 39.8 s (reconciliation run); max run 60.7 s; 0 stage sessions / advisory locks left |
| end state | extract = derive = findings watermark 140680864; pending 0 |
| verify-findings | PASS: independent SQL 99 = table 99, 0 missing / extra / differ; catalog 8 = registry; invariants and evidence ok |
| GE | non-`pcv_` catalog fingerprint unchanged (29 rows); `ge_cv` findings unchanged; `ge_ct` (125 → 127) and `ge_mri` changed through their own runs, as expected |

Three things needed an explanation:
- **The 2026-12-28 07:18 slot has no run.** At that slot the host's whole :16–:18 cron batch is missing, not
  only Philips CV: `data_acquisition` (:16), `mmb-rpp` (:17) and every `hhm_rpp_philips` job (CT, MRI RMMU /
  MONITOR, CV). The :19 MRI_LOG jobs ran. The 07:48 run was clean, with a findings step, and its watermarks were
  equal. That is a host / cron event outside this job, and the design absorbs it (each run catches up). **Accepted.**
- **Stage times are higher than in CV-5** (no-export median 1.4 → 7.3 s). That is the findings step, which replays
  every system on every run (§12.8 deviation, Q79). It stays well inside the slot.
- **Saved files 5 / 29:** retention again (§10.14). The oldest `log.saved_files` row is 2026-12-26 13:18. All 5
  exports since then have their row, and none before it does.

The findings were 99 / 27 open at both ends of the window.

CV-4 is done. The step stays on. Rollback stays as in PROD-STEPS-CV4. Next: CV-6b (Q86), the viewer's findings panel.

### 12.10 CV-6b built (2026-12-28; Q86): findings on the viewer

`reports` `50be72f` (DEV). The view it reads, `api.philips_cv_findings_v`, has been on prod since 012, so this step has
no migration.

**What changed** (`sme_reports/philips_cv/`):
- **Data.** It reads `api.philips_cv_findings_v` and `public.systems.site_id`. The site id is used for the mark and
  never shown. The finding days are read zone-free; `window_end` is exclusive.
- **Fleet.** A new open-findings column (badges per severity) and an open-findings tile. Reporting systems are
  ordered most attention first, as in GE CV: the highest open severity (info is never attention), then the open
  findings that are not info, then errors per covered day, then the system id.
- **System view.**
  - An open-findings tile; it replaces the tubes tile, which the inventory panel repeats.
  - A findings section with the cards, open first (CT's order), headed "evaluated from <first data day> through
    <last data day>". Each card has its `data_through`.
  - The cards show **device days** (Q85): "Resolved <day>", and the window as "<day> – <day> (device days)". This
    comes from an opt-in `device_days` option on the shared `insights/page.js` card. The GE CT and GE CV pages are
    byte-identical with and without the change (sha256 of both pages built from their fixtures).
  - **The "same day at this site" mark** (Q72, §12.2): another system at the same site with the same key opened
    on the same device day. It links to that system when it's on the page. On prod it matches mains power only
    (8 pairs, 14 marked cards): other keys at one site overlap only over long windows, and the mark leaves those
    out.
  - The findings as bands on the day axis, in the errors panel (GE CV's chart), with a "Findings in the period" stat.
- **Privacy.** The guard now also checks finding evidence: identifier keys; strings that are device days, numeric
  codes, lowercase words or `os:<source>`, with the address / path / host / system-id scan on top.
- **Verify.** Independent of the view: it reads `insight.findings` and `insight.finding_catalog`, derives the
  window days in JS from the instants, and gets the site mark from a self-join. It checks the open column and the
  order, every card field and the card order, the bands, the mark, and that every evidence code is listed with
  its label. 8 new probes.
- **Removed.** The dev-only `PHILIPS_CV_INLINE_VIEWS` switch (§11.9).
- **Fixture.** Rebuilt from prod, masked: 5 systems, 20 findings. A new role is a same-site pair; site ids are
  numbered by id order.

**Evidence:**

| Check | Result |
|---|---|
| unit tests | Philips 11 / 11 (4 new: counts and order, the mark, device-day cards, evidence guard); GE CV 13 + 4, GE CT 14 |
| `dev/check_philips_cv.js` | PASS, headless Chromium, 5 systems × 4 periods × 2 scales; new assertions: one card per stored finding, no UTC instant in a card, the site pair linked, bands drawn with a tooltip, finding text with markup stays text. Three mutations were each caught by the assertion meant for them. `check_ct.js` and `check_cv.js` PASS |
| `verify.js` on prod (read-only) | 0 differences in 7,377 comparisons (2,339 finding fields, 38 band sets) |
| `verify.js --probe` | 28 / 28 planted errors caught |
| real build | 2.34 MB (load 6.1 s, build 2.4 s); 100 cards, 14 site marks; no hash, e-mail or UTC time in a card; the three address-shaped strings are software versions |

**Next:** one review (`REVIEW-CV6B-HANDOFF.md`). Then you look at the page
(`sme_reports/out/Avante-Philips-CV-Insights-Internal-2026-12-28.html`), and after that Philips CV insights are
complete.

### 12.11 Review of CV-6b (2026-12-28, Codex, `REVIEW-CV6B-CODEX.md`): 0 P1, 2 P2, 6 P3, all fixed, closed

Fixes: `reports` `d0a0df5` (DEV).

| # | Finding | Fix |
|---|---|---|
| P2-1 | The guard's `os:` pattern refused valid sources (`os:.NET Runtime`, `os:MSSQL$SQLEXPRESS`), so one storm on them would block every build, and it accepted unreviewed text. The dotted Philips service name tripped the host scan | `philips_cv/os_sources.js`: a copy of the writer's 46 reviewed sources, tested equal to `labels_reviewed.js` when that checkout is present. `os:` dims in daily rows, codes and evidence must match exactly (or be `os:other`); a reviewed one is not scanned as text |
| P2-2 | Findings used every stored day, while the page cut days at as_of (a clock ahead) and ended the axis at the last counted day (quiet covered days left out). Cards, counts and marks could run past the charts | **One cutoff: the rules' days.** The page uses every stored device day, and a system's last data day is its newest day with rows or coverage. as_of sets only the reporting window and the file name. Verify does the same on its own and checks every `data_through` is inside the axis. No prod value changed: 0 systems had coverage past their last counted day, or days past the snapshot |
| P3-3 | A system with a finding but no errors panel drew no bands | A "Findings timeline" panel stands in for the errors panel; browser test, including a period after the event |
| P3-4 | The Open findings tiles counted attention (not info) under a total label | They count every open finding; attention sets the colour |
| P3-5 | A generator change read "tube changed", and the inventory used a per-field first day unlike the rule | The band says "tube or generator changed". Part changes follow the rule (first serial of either field), in the model and in verify. On prod: 0 either way |
| P3-6 | Verify missed a dropped null field (undefined = null) | Each card's key set is compared too; new probe |
| P3-7 | Cards were compared by position, so the order probe was caught by field differences; the attention-order fallback changed a field instead | Fields paired by (key, opened_at); a probe that names a check must hit it; the fallback is "n/a" |
| P3-8 | An evidence code missing from the catalog passed | "Missing from the catalog" and "not listed on the page" are separate checks, unit-tested. Prod: 61 / 61 evidence codes are in the catalog |

**After the fixes:**
- Philips unit tests 15 / 15; GE CV 13 + 4, GE CT 14; GE CT / CV pages byte-identical.
- `check_philips_cv.js` PASS (with the findings-panel case).
- `verify.js` on prod: 0 differences in 7,516 comparisons.
- `--probe`: 29 / 29 planted errors caught, each by its own check where one is named.
- Real build: 2.34 MB, 100 cards, 14 marks, clean scan.

The findings converged with no P1, so the review is closed (no confirmation round). **Next: your look at the page;
then Philips CV insights are complete.**

### 12.12 Philips CV insights complete (2026-12-28)

**Page OK (you, 2026-12-28)**, on the rebuild of 2026-12-28 (`reports` `d0a0df5`). Every phase is done:
- CV-0 and CV-2a: decided and mapped.
- CV-1b: ingest fixed.
- CV-1 / CV-2 / CV-3: schema, extract and derive.
- CV-5: the stage, on prod.
- CV-4: findings, on prod.
- CV-6 / CV-6b: the viewer, with findings.

What stays running on prod:
- the `PHILIPS_CV` stage, with its findings step (rollback as in PROD-STEPS-CV5 / PROD-STEPS-CV4);
- the page, built on demand with `npm run report:philips-cv` in `reports` (not scheduled, not e-mailed).

Open, and not code: the field-service questions in §5 and §12.5 (the note after Q86).
