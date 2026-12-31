# Philips MRI Insights — plan

**Current state (2026-12-28, later):** MRI-0 DONE (Q1–Q25 AGREED). **MRI-1b DONE** (§7; §7.1 redone as per-key
multisets after Codex round 1: logcurrent 127/127 hours equal). **MRI-1 built**: migration `013` (`hhm_rpp_ge`,
last change `ddf4360`), rehearsed (§8.5), yours to apply. **MRI-2 built**: logcurrent extract, Codex round-1 fixes
(`0a47687`, §9.6), the magnet extract (`f374317`, §9.3) and the throttled backfill with the watermark hand-over
(`420b8b2`, §9.4); prod dry runs equal the independent SQL. **MRI-3 built** (§10): daily, families, the pending
days, read-only coverage / capabilities / inventory; local PG check clean. **Codex round 2 fixed** (§9.8: 4 P1,
8 P2, 4 P3; §9.7 rollback). **Codex round 3 fixed** (§9.9, 2026-12-29: 2 P1, 5 P2, 2 P3). **Codex round 4
fixed** (§9.10, 2026-12-29: 1 P1, 8 P2, 2 P3; the monitor reads by byte position, the generation pin). **Codex
round 5 fixed** (§9.11, 2026-12-29: 1 P1, 6 P2, 2 P3; complete monitor lines only, atomic line + mark). **Codex round
6 fixed** (§9.12, 2026-12-29: 1 P1, 6 P2, 1 P3; the conditional checkpoint, a failed mark replays the file, the
aggregate path fails closed). **Codex round 7
fixed** (§9.13, 2026-12-30: 1 P1, 4 P2, 4 P3; one trusted boundary, the mark, and replay from the cached time
otherwise). **Codex round 8 fixed** (§9.14, 2026-12-30: 1 P1, 2 P2, 1 P3; the mark carries a prefix hash, the
cutover replays the cached day, the trace's systems come from the job's system list). **Codex round 9 fixed**
(§9.15, 2026-12-30: 0 P1, 2 P2, 2 P3; a line's date must be a calendar date and its only date). **Codex round-10
re-check fixed; review CLOSED** (§9.16, 2026-12-30: overlapping dates, the writer's mark copy). **Deployed
2026-12-30** (migration 013 applied, grants, the new jobs from 20:54 UTC); **the nightly file rewrite** found on the
first night and fixed (§9.17: the mark's tail; tail review fixed, P2-2 accepted). Next: deploy the §9.17 fix, then
part 2 of the rollout (backfill, extract, derive), then MRI-4 findings (groundwork: `~/philips_mri_evidence/mri4/`).

**State on 2026-12-11:** MRI-0, the first look, is drafted and read-only. Q1–Q10 (§3) are waiting for your
answers. Nothing is built, nothing is committed, and nothing was written to prod, Redis, `/home/prod` or the
collector folders. Evidence is in `~/philips_mri_evidence/` (README is the index).

**Next (2026-12-28):** **MRI-0 is DONE: Q1–Q25 AGREED 2026-12-28.** You accepted the recommendation in each (Q1–Q10 here in §3,
Q11–Q25 in `PLAN-PHILIPS-MRI-INSIGHTS-CODES.md` §11). One correction since 12-11: Philips CV's findings took migration 012,
so the MRI schema is **013** (Q8). Next: **MRI-1b**, ingest integrity (§4): sampled files = DB on every reporting system,
the dedupe rule proven on RMMU / STT, the Q10 NUL fix; the 12-11 numbers refreshed.

**Update (2026-12-11, read-only drafts):** **MRI-2a** code mapping drafted in `PLAN-PHILIPS-MRI-INSIGHTS-CODES.md`, Q11–Q25 open; it settles the material for Q4: `code_1`/`code_2` are process/thread ids, not codes; the recommended key is (subsystem, family) (codes plan §0, Q11). **MRI-1b** silent systems diagnosed in `REPORT-PHILIPS-MRI-SILENT-SYSTEMS.md` (for the collection owner): of the 31, 25 are switched off (`process_log`/`process_mag` false) or never set up but still in the parser config, 6 are live faults (2 scanners unreachable, 3 MMB copies frozen, 1 MMB unreachable); SME18368's 22 min is a missed DST change on the scanner. Evidence `mri2a/`, `mri1b/`.

**In one paragraph:**
- Philips MRI has two kinds of data. The **system log** (`logcurrent.log` → `log.philips_mri_logcurrent`) is very
  large, about 280 M rows and 80 GB a month. The **magnet data** (monitor `.dat` files, RMMU files, `STT_MAGNET.txt`
  → `mag.*`) is small.
- **The magnet data already has consumers.** Magnet Health (sme_reports) and the alert processor read
  `mag.philips_mri_monitoring_data_agg`. So the new value is the system log: errors, warnings and fatals by
  subsystem, and scan activity. The RMMU magnet events are a second source.
- **Only 12 of 43 configured systems report today**, out of 53 in inventory. As for GE MRI and Philips CV, the cause
  is upstream, in collection.
- **The system log is ingested exactly.** Two sampled files match the DB hour by hour (15 of 15 hours equal), and no
  line is ingested twice.
- **The RMMU and STT tables hold repeated content.** Each file is a rolling window, so a record is stored once per
  file that holds it: `rmmu_magnet` 118 copies, `rmmu_long` 93, STT 2.0 (§7.2; the 12-11 counts of 27 / 6.7 were
  wrong). The content itself is lossless, so the extract dedupes it.
- **The system log holds PHI.** Patient names, IDs, birth dates and accession numbers appear in the message text,
  and so do IP addresses.

Recommendation: the same method as CV. Make ingest integrity decisions first, with dedupe in the extract rather than
parser rewrites. Draft a read-only code inventory (the codes look per-system, §1.5). Then the usual chain: schema
(013), extract, derive, findings, stage, viewer.

---

## 1. What the data supports (verified against prod, read-only, 2026-12-11)

### 1.1 Jobs and sources (code read: `data_acquisition/on_boot_queries.js`, `jobs/Philips/MRI/`)

| Job (cron :18 / :48) | Selects | Parser | Target | How it reads |
|---|---|---|---|---|
| `PHILIPS_MRI_LOG_1..5` | Philips MRI + `config.log` (`logcurrent.log`, regex `mri_logcurrent`), `run_group` 1..5 | `logcurrent.js` | `log.philips_mri_logcurrent` | byte delta from the size cached in Redis (`tail -c`); a negative delta (daily rotation) reads the whole file; `gzip_n_save` keeps the file |
| `PHILIPS_MRI_MONITOR_1..5` | `config.mag` `dir_name = 'monitoring'` (12 `.dat` kinds) | `monitoring/type_1.js` | `mag.philips_mri_json` → `mag.philips_mri_monitoring_data` (+ `_agg`) | the last line, cached in Redis, is found again in the file and the rest is read |
| `PHILIPS_MRI_RMMU_1..5` | `config.mag` `rmmu`, `rmmu_short`, `rmmu_long`, `rmmu_magnet`, `stt_magnet` | `rmmu_*.js`, `stt.js` | `mag.philips_mri_rmmu_{history,short,long,magnet}`, `log.stt_magnet` + `mag.stt_magnet` | `rmmu`: files newer than the cached last file name; the others **re-read every file** (§1.4) |

The monitor and RMMU selects have no manufacturer filter. They are safe today: every non-Philips `config.mag` row
(274 systems: GE MM3/MM4, Siemens, Canon) has a NULL `dir_name` (`out/02`).

### 1.2 Coverage: 12 systems report

| Philips MRI | Systems |
|---|---|
| In inventory (`public.systems`) | 53 |
| With `config.log` / monitoring config / a `run_group` | 43 / 42 / 43 |
| logcurrent captured in the last 24 h / 7 d / 30 d / ever since 2026-07 | 12 / 13 / 15 / 27 |
| monitoring rows in the last 24 h / 7 d / ever | 12 / 13 / 36 |
| RMMU short / long / magnet / history in the last 24 h | 7 / 5 / 6 / 2 |
| STT in the last 24 h | 7 |

`out/11`. **The run logs agree** (`out/18`, `out/19`, 3 days, 720 runs per job family):
- **LOG:** `logcurrent.log` is missing for 6 systems on every cycle (864 `checkFileExists` WARNs, plus
  864 `CATCH` ERRORs).
- **MONITOR:** 10,080 "File not found" for configured `.dat` files.
- **RMMU:** 1,584 `get_directory_files` ERRORs (11 configured folders missing), and 576 for a missing
  `STT_MAGNET.txt` (4 systems).

None of this is a parser fault. It is collection, as for GE MRI (§1.1 there) and CV.

### 1.3 The system log (`log.philips_mri_logcurrent`)

- **Size:** 1.53 G rows, 418 GB. Monthly partitions on `capture_datetime`, 2026-07 … 2027-01; earlier months are
  detached. About 280 M rows and 75–84 GB a month (`out/25`). The last 24 h: 9.98 M rows from 12 systems; the
  busiest system wrote 2.48 M (`out/06`).
- **One line, one row.** The line is `date time.cs row_type event_type subsystem code_1 code_2 [group] message`
  (regex `mri_logcurrent`). Other regex branches (packets, reconstructor, MEU lines) are skipped on purpose.
- **Exact against the file:** SME10232 and SME15805's `logcurrent.log` on disk, parsed with the repo's own regex
  and counted per device hour, equal the DB 15 of 15 hours (`scripts/file_vs_db.js`, `out/24_*`). Each file
  starts at device midnight: it rotates daily, which the negative-delta path handles.
- **No re-ingest.** In 6 h, no line content appears in two captures (0–1 lines per system). 3–8% of rows are
  identical within one capture: the same text in the same centisecond. That looks genuine, but it's unconfirmed
  (`out/07`).
- **`event_type`** (3 h, `out/08`):

  | Type | Rows | Share |
  |---|---|---|
  | I | 787 k | 74% |
  | S | 241 k | 23% |
  | W | 24 k | |
  | E | 4.5 k | |
  | F | 2.5 k | |

  `row_type` is `D` on all but 78 rows.
- **Subsystems** (`out/08`): `Examcards` 350 k, `RECON` 280 k, `SCANNER` 164 k, `oc-scan-engine` 105 k, then a
  long tail, including `philips.pmsmr.patientadministra…` (7.9 k).
- **Distinct codes in 24 h** (`out/09`): 1,996 E, 1,690 W, 122 F. The codes are 8-hex pairs. **Every one of the top
  40 occurs on one system only**, so `code_1/code_2` looks build- or system-specific (§1.5).
- **Scan activity** (`out/26`, templates only): scanner status lines (`FN`, `RG`, `RX`, `PU`, `PREPDUR`, shim),
  `ScanSetPerformer`, `Recon progress` (12 systems), and gradient `hotspot max temps` / `max loads` (12 systems).
  They can support scans per day, recon activity and gradient thermal load.
- **`host_datetime` NULL:** 77 rows in 3 h, all of one system; 978 "datetime object null" WARNs in 3 days.

### 1.4 Magnet data (`mag.*`)

- **Monitoring (`out/21`), readings per column, all history:**

  | Column | Readings | Systems |
  |---|---|---|
  | Tech-room humidity | 354 k | 33 |
  | Tech-room temperature | 343 k | 33 |
  | Helium level | 21 k | 34 |
  | Compressor malfunction | 23 k | 35 |
  | Quench state | 18 k | 35 |
  | DPS | 19 k | 35 |
  | Long-term boil-off | 16 k | 31 |
  | He pressure average | 52 k | 21 |
  | Magnet pressure | 7.5 k | 16 |

  Some rows carry a **1980-01-04** device time: a reset device clock, to be excluded.
- **Already consumed:**
  - Magnet Health (`sme_reports/sql/philips-series.sql`) reads `monitoring_data_agg`: pressure, He psi average, He
    level, compressor malfunction / temperature / pressure alarms, quench, tech-room temperature.
  - The alert processor reads the Philips mmb models from the same tables, and `fse_dispatch` alert-notify reads
    He level and psi.
  - **Insights should not re-derive these.** The viewer can show them read-only.
- **RMMU `rmmu_magnet` events** (`out/22`):
  - `08 PR_HI` (pressure high), `07 PR_LO`;
  - `14 BH_PWR`;
  - `12/13 LHeN` (He level);
  - `01/02 RT_ON/OFF`;
  - `03/04 HM_ON/OFF`;
  - `05/06 FLD_ON/OFF` (field ramp);
  - `09/10 HB_ON/OFF`, `11 ERDU`.

  **Field on/off and ramp events are a magnet history that nothing reads today.**
- **Duplicated by design of the parser** (`out/23`; rows / distinct keys). **Corrected in §7.2 (2026-12-28):** these
  keys included the window position and undercount copies; true copies per content are `rmmu_magnet` 118,
  `rmmu_long` 93, `rmmu_history` 9.9, `rmmu_short` 4.1, STT 2.0.

  | Table | Rows | Distinct keys | Copies per row |
  |---|---|---|---|
  | `rmmu_magnet` | 531 k | 19.7 k | 27 |
  | `log.stt_magnet` | 484 k | 72 k | 6.7 |
  | `mag.stt_magnet` | 40 k | 19.6 k | 2 |
  | `rmmu_history` | 356 k | 240 k | 1.5 |
  | `rmmu_long` | 412 k | 379 k | 1.09 |
  | `rmmu_short` | 591 k | 588 k | ≈1 |

  The files are re-read every capture without a pointer. The content is intact, only repeated, so a
  content-dedupe extract recovers it exactly, as CV Q4.

### 1.5 Clock, PHI, partitions

- **Clock** (`out/20`):
  - `host_datetime` = the device's date and time converted with the site time zone. Captures run 27–69 min
    (median) behind the device.
  - **SME18368 is ahead:** 226 k of 312 k rows have device time after capture time, by up to 22 min. Either its
    clock or its site time zone is wrong (§5).
  - Use the raw `host_date` / `host_time` as the device wall clock for days, as CV Q45.
- **PHI** (`out/10`, counts only, 3 h, 1.06 M rows):
  - 34 k messages mention "patient";
  - **66 match name / ID / birth / accession patterns**;
  - 7.9 k rows come from the patient-administration subsystem;
  - 23.5 k hold IPv4-like strings, 179 hold Windows paths.

  Same rule as CV Q6: **no message text in `insight.*`**, only reviewed labels and allow-listed templates.
- **Partitions:** logcurrent, stt and RMMU tables have 2026-07 … 2027-01 attached (January exists). Older months
  are detached, so history starts in July. The monitoring tables aren't partitioned. Partitions are not ours.

### 1.6 The NUL in `PHILIPS_MRI_MONITOR_2` run logs (2026-12-08 21:18 → 12-09 14:18 UTC, 35 runs)

- **Cause (read-only):**
  - SME18368's `monitoring/monitor_cryocompressor_time_status.dat` line 474 begins with **22 NUL bytes**, followed
    by the device line for 2026-12-08 15:22:27 (device time).
  - While that was the file's last line, the job logged it in `get_last_monitor_line`,
    `update_redis_monitor_line` and `get_redis_line`, and cached it in Redis.
  - The next device line arrived at the 14:18 run, and the NULs left the logs.
  - NUL runs like this one come from the device writing the file, not from our code.
- **Other systems:** 7 more systems' monitor files hold NUL runs today, 25–72 bytes each (SME10229, SME15802,
  SME15811, SME15823, SME16410, SME16421, SME20487). Each will reach the run logs whenever such a line is a file's
  last.
- **Effect on tables:** no NUL reached any table (`jsonb` refuses `\u0000`), and those runs logged 0 ERRORs
  (`out/15`).
  - There is no `monitoring_data` row at that line's time (21:22:27 UTC, between 20:46 and 21:43, `out/17`). The
    reading appears to be lost, but the cause is not verified.
  - SME18368 also has no monitor rows between 12-09 01:00 and 14:00 UTC (`out/14`). It reported only 23 of 48
    logcurrent captures in the last 24 h, so this looks like reachability, not the NUL.
- **What breaks:** reading those run logs with `->>`/`json_array_elements` fails ("unsupported Unicode escape
  sequence"). CV's watch (sql/96) now matches jobs by text. A small fix in `Philips_MRI_Monitor.js` would strip
  `\0` before logging and before caching. **Reported only, not fixed (Q10).**

---

## 2. Proposed design (as GE MRI and Philips CV)

1. **Ingest integrity first (MRI-1b).** No parser change to logcurrent, which is exact. For RMMU and STT, a content
   dedupe in the extract, as CV Q4. Later, a separate pointer fix in the RMMU parsers stops the duplication.
   Collection gaps (31 configured systems silent) go to a collection session in `hhm_data_acquisition`.
2. **Mapping (MRI-2a, read-only):** inventory `(subsystem, event_type, code_1, code_2)` across the 12 systems, plus
   message templates. Decide the code key: the codes look per-system. Draft v1 metrics:
   - E / W / F counts by subsystem group;
   - scans and recon activity;
   - gradient hotspot temperature and load;
   - shim and prep events;
   - RMMU field on/off, ramps, pressure-high episodes.

   Monitor series are not insight metrics: they stay with Magnet Health.
3. **Schema (MRI-1): migration `013` in `hhm_rpp_ge`** (012 went to Philips CV findings). `insight.philips_mri_*` facts (monthly partitions on the
   device wall clock), daily, codes, days; catalog rows `pmr.*`; `insight_writer` grants; C1-style gate if needed.
4. **Extract (MRI-2): `insight/philips_mri/` in this repo,** incremental by id, time-bounded batches.
   - The I and S lines (97%) are **aggregated in the extract** to per-day counts by template, and are not stored as
     per-line facts.
   - E / W / F lines and the selected templates become facts.
   - RMMU and STT are content-deduped.
   - No message text.
5. **Derive (MRI-3), findings (MRI-4), stage (MRI-5)** after `PHILIPS_MRI_LOG`, as CV-5.
6. **Viewer (MRI-6):** "Philips MRI Insights — Internal" on the shared `insights/` module. It shows Magnet Health's
   series read-only rather than re-deriving them.

---

## 3. Questions — AGREED 2026-12-28 (the recommendation in each)

- **Q1. What v1 covers.** **Recommended:** the system log (E/W/F by subsystem, scan and recon activity, gradient
  thermal load) plus the RMMU magnet events. Monitor series stay with Magnet Health.
  - Not chosen: re-deriving the He, pressure and compressor series, which would duplicate Magnet Health and the
    alerts.
  - Not chosen: logcurrent only, which would lose the field-ramp history.
- **Q2. RMMU / STT duplication.** **Recommended:** dedupe on content in the extract, and fix the parser pointer later
  in its own reviewed change.
  - Not chosen: fixing the parsers first, which blocks insights on a parser rewrite. The content is intact, only
    repeated.
- **Q3. The 31 silent configured systems.** **Recommended:** list them for a collection session, as GE MRI did; don't
  block. Each system joins when its files arrive.
- **Q4. The code key.** **Recommended:** decide it in MRI-2a, read-only, from a cross-system inventory. Until then,
  count by `(subsystem, event_type)` only.
  - Not chosen: `code_1/code_2` as a global key, because every top code is on one system.
- **Q5. PHI.** **Recommended:** as CV Q6 and Q35. No message text in `insight.*`; labels reviewed or
  `<subsystem> code <n>`; templates only from an allow-list.
- **Q6. Volume (280 M rows a month).** **Recommended:** aggregate the I and S lines at extract time into per-day
  template counts; store facts only for E/W/F and the selected templates.
  - Not chosen: a fact per line, about 280 M facts a month.
- **Q7. Clock.** **Recommended:** days and times are the device wall clock (raw `host_date` / `host_time`), as CV Q45.
  Flag SME18368 (§5); drop the 1980 rows.
- **Q8. Where the code lives.** **Recommended:** as CV. Schema `013` (was `012`; CV-4 took it) in `hhm_rpp_ge`, runtime in
  `insight/philips_mri/`, viewer in `sme_reports/philips_mri/`.
- **Q9. History.** **Recommended:** start at 2026-07-01, the first attached logcurrent month. Don't re-attach older
  months.
- **Q10. The NUL.** **Recommended:** a one-line `\0` strip in `Philips_MRI_Monitor.js` (log note and Redis value),
  with a test, bundled with the next Philips deploy. Run-log readers match jobs by text meanwhile.
  - Not chosen: leaving it, since any `->>` reader breaks for up to a day at a time.

## 4. Proposed phases (exit criteria in the CV style)

| Phase | What | Exit |
|---|---|---|
| **MRI-0 Decide** | this plan | Q1–Q25 answered: **DONE 2026-12-28** |
| **MRI-1b Ingest integrity** | sampled file = DB on every reporting system (logcurrent, `rmmu_*`, STT, monitor); dedupe rule proven on the duplicated tables; Q10 fix; collection list | independent counts equal; review closed |
| **MRI-2a Mapping** (read-only) | code / template inventory across the 12 systems; v1 metrics; the code-key decision | mapping agreed |
| **MRI-1 Schema** | `013` (`hhm_rpp_ge`) | tests, rehearsal, review; you apply |
| **MRI-2 Extract** | `insight/philips_mri/` | dry run = independent SQL per system × metric; review closed |
| **MRI-3 Derive** | daily, coverage, capabilities, inventory | verifiers equal independent SQL |
| **MRI-4 Findings** | replayed rules | replay drift 0; review |
| **MRI-5 Stage** | after `PHILIPS_MRI_LOG_*` | 5 clean days; ingest unchanged with the switch on or off |
| **MRI-6 Viewer** | "Philips MRI Insights — Internal" | as CV §11.5 |

**Constraint:** the alert processor reads `log.philips_mri_logcurrent` live (log alert models), so nothing may slow
or change that ingest (as PCT-1b, §9 there).

## 5. Field-service questions (non-blocking)

1. What `event_type` `S` and `F` mean, and whether `code_1` / `code_2` are per-build message ids.
2. What the `rmmu_magnet` events mean: `BH_PWR`, `LHeN` (12 vs 13), `HM_ON/OFF`, `HB_ON/OFF`, `ERDU`, and the
   thresholds behind `PR_HI` / `PR_LO`.
3. SME18368: is the device clock fast, or is the site time zone wrong?
4. The 1980-01-04 monitor rows: a reset device clock?
5. Which systems are expected to send RMMU and STT data (7 of 43 do).

## 6. Evidence (`~/philips_mri_evidence/`, read-only, 2026-12-11)

`sql/NN_*.sql` → `out/NN_*`; `scripts/file_vs_db.js`. The index is in `README.md`.

---

## 7. MRI-1b ingest integrity (2026-12-28)

Read-only proof that what the Philips MRI jobs store equals the collector files on disk, for every system that
reported in the last 7 days. DB through `q.js` (read-only session); files read from `/home/prod/…/files/` (read only).
Evidence: `~/philips_mri_evidence/mri1b/integrity/` (README is the index; outputs hold counts, keys and device hours
only: no message text, header values or IPs).

### 7.1 File = DB (multisets per key; `~/philips_mri_evidence/mri1b/integrity2/`, round 2 after Codex P2.11)

Records are compared as sha256 of their parsed content fields, computed on both sides (in SQL for the DB, so no
message text leaves it), as multisets with per-hash multiplicity, in both directions. Each scope is bounded by the
files, not by the DB.

| Source | Systems | Boundary | Result |
|---|---|---|---|
| `log.philips_mri_logcurrent` | 13 | each file's first S bytes, hashed before the next capture and re-checked after it; a capture after the snapshot is confirmed | **127/127 complete device hours equal as multisets** (3,575,093 records; 0 substitutions); partial first/last hours and 118 undated rows: 0 missing. An empty field is stored as NULL (map-data-to-schema). |
| monitor (`mag.philips_mri_json`) | 13 (137 configured files) | each file's own range (first line to newest record, up to a year), from a snapshot; a run after it confirmed | **95/137 equal**; the last 7 days equal everywhere. Pre-existing differences, all on or before 11-04: one system's 103,841 readings (06-15 … 11-04) lost when its frozen MMB copy resumed (the §7.4 pointer mechanism); 19 readings on 2026-04-07 (18 files, 7 systems); one system with 773 repeats and 9 misses on 07-09 … 07-11, plus a helium history that differs from the file (22 / 107, 03-12 … 07-08); one system with 3 misses and 4 repeats on 06-08 … 06-10. 1 configured file absent on disk; 68 files on disk never configured. |
| `rmmu_short` / `rmmu_long` / `rmmu_magnet` | 7 / 6 / 7 | files named 07-02 … the day before the last capture; boundary files as an interval | DB copies per key = occurrences in in-scope files (short 116,685 exact and 6,510 within; long/magnet: every key within the boundary interval), **except one system's long and magnet (§7.3): 538 / 671 keys, 64,970 / 64,605 copies missing**. 0 extra copies; 0 DB keys absent from the files on disk. |
| `log.stt_magnet` | 9 | all device dates; whole-file re-reads modelled from capture metadata | **45,518 keys dated from 2026-07-01: all equal** on the 8 systems with data (one file ends in 2022). Before July: 37 keys at the edges of one system's truncated 11-10 re-read, plus its 1 truncated row. |
| `rmmu_history` | 3 | — | Not provable (§7.2). Not in v1. |

Coverage: 53 MRI systems in inventory; 13 report logcurrent and monitor in 7 days. Only the current
`logcurrent.log` is kept on disk, so a late day start on an earlier day shows only that the DB has no earlier rows,
not that the device was off. One system's `logcurrent.log` has not changed since 12-22 22:12 (last capture 12-23);
one more has been silent on every source since 12-10. Both go to `REPORT-PHILIPS-MRI-SILENT-SYSTEMS.md`. The
monitor and RMMU gaps are pre-existing collection / parser issues (the pointer fixes of round 1 address the
mechanism going forward); none is in a source the v1 extract reads except RMMU magnet, which the content dedupe and
the late-commit replay (§9.3) take as it is.

### 7.2 Copies and the dedupe keys (the extract's content hash)

The 12-11 copy counts (§1.4) keyed on the position in the rolling window, so they were wrong. Whole tables by
content key: **`rmmu_short` 4.1, `rmmu_long` 93, `rmmu_magnet` 118, `rmmu_history` 9.9, `log.stt_magnet` 2.0,
`mag.stt_magnet` 2.0** copies per content. DB copies = the number of files holding a record (each file is stored once).

| Table | Content key (lossless: 0 times with two contents) | Narrow key |
|---|---|---|
| `rmmu_short` | system, device time (year..hs), the 16 values | system + device time |
| `rmmu_long` | as short, plus `dow` | system + device time |
| `rmmu_magnet` | system, year..hs, event, data, descr | system + time + event |
| `log.stt_magnet` | every field; **the extract hashes every field except `message`** (the truncated row then folds into its full copy) | system + date + time + `header_2` (0 conflicts in files) |
| `mag.stt_magnet` | system, field, value, time | system + field + time |

`rmmu_history` cannot be proven lossless: `time` is a 16-bit minute counter (step 15, wraps at 65,535 ≈ 45.5 days)
with no date; the parser reads it as seconds past midnight and takes the date from the file name, so
`host_datetime` is not the reading time and (system, time) repeats each wrap (7,001 narrow conflicts). Not in v1.

### 7.3 Faults found, and fixed (hhm_rpp_philips, DEV; deploy is yours)

1. **One system's `rmmu_long` and `rmmu_magnet`: 0 rows since July** (540 long readings and 671 magnet events missing,
   all still on disk). Each capture stopped at one 2025-05-07 file: long had no record match ("Cannot generate an
   INSERT from an empty array"); magnet had 2 garbled records (NULL `host_datetime`, NOT NULL violation). A file that
   throws stopped the job and the cache never moved past it.
   **Fix `2732570`:** each file parsed in its own `try`; records without a device time dropped and counted; a file
   with no records or that cannot be parsed is logged and passed; the cache moves per stored file; a failed insert
   stops the loop with the cache on the last stored file, so the next capture retries. **The next capture after
   deploy reads the backlog from disk** (files after the cached name, in name order: Node's `readdir` sorts).
   `rmmu_history.js` is unchanged (not in v1).
2. **logcurrent / STT rotation (latent, not seen):** on a smaller file, `getFileData` read the whole new file and then
   the byte delta too, so `tail -c-N` replaced the new file with its last |delta| bytes whenever the new file was
   larger than half the old one. **Fix `2732570`:** the delta read runs only when the file grew.
3. **PHI in run logs:** every logcurrent capture wrote its first and last row, message included, to
   `util.app_run_logs.verbose_log`, and so did a NO MATCH or undated line. The CV eventlog parsers did the same with
   memo and description. **Fix `764cc4d`:** notes name a row by date, time, type and ids (`util/row_ref.js`); NO MATCH
   gives the line length. Rows already logged are untouched (PHI: keep, never expose); whether to purge old
   `verbose_log` rows is the log owner's decision. The RMMU notes still carry the file header (site name, magnet
   serial); no PHI, left as is.
4. **Q10 NUL bytes** in monitor lines (§1.6): fixed `45c50e7`.

Tests for each fail without the fix (`data_acquisition/__tests__/philips_mri_logcurrent.test.js`,
`jobs/Philips/MRI/__tests__/`, `jobs/Philips/CV/__tests__/*_loop.test.js`).

### 7.4 Read, not fixed (no loss seen in 7 days)

- **Monitor pointer:** `awk` prints the lines after the first line that matches the cached timestamp. A timestamp that
  repeats earlier in the file would repeat lines; a truncated or rotated file returns nothing and the pointer jumps
  to the new last line (a gap). Monitor data feeds Magnet Health and the alert processor, not insights; left for its
  owner. (Later fixed after Codex review: the last occurrence, a missing anchor reads the whole file (§9.6 P2.10),
  and the line cached is the last line of the read that was stored (§9.8 P2.5); now an in-process reader by byte
  position over complete lines, §9.10 and §9.11.)
- `mag.philips_mri_monitoring_data` holds one aggregate per capture (trigger from `_agg`), not readings.
- 1980-dated monitor rows: 1 in all history (2025-07-24); 0 in current files.

**MRI-1b exit (§4):** independent counts equal on every reporting system; dedupe keys proven lossless (history aside);
faults fixed with tests. Review: the Codex handoff `REVIEW-MRI-1-2-HANDOFF.md`.

---

## 8. MRI-1 schema design: migration `013` (`hhm_rpp_ge`), drafted 2026-12-28

Applies Q1–Q25 as agreed; anything below that goes beyond a Q is marked **(design)** for the review.
Evidence: `~/philips_mri_evidence/mri1/` (`out/01` columns, `out/02` indexes, `out/03` capture shape).

### 8.1 What the source looks like to an extract

- **`log.philips_mri_logcurrent`**: primary key `(id, capture_datetime)`, monthly partitions on `capture_datetime`,
  indexes on `(system_id, capture_datetime)` and `(system_id, host_datetime)`. `host_time` keeps centiseconds
  (99% of rows have a fraction), so the device wall clock is `host_date + host_time` to 0.01 s.
- **A capture is a block of ids, written in chunks.** In 75 minutes (36 captures, `out/03`), 34 captures were one
  dense id run; 2 interleaved with a concurrent job (16 rows over an id span of 110). Captures of the five
  `PHILIPS_MRI_LOG_n` jobs commit in any order, so a capture's ids can be below a capture already read.
  This is the Philips CV situation, and the same answer applies: read **by capture group** above an id watermark,
  record `(rows_read, max_id)` per group, and re-read a group whose totals changed; a daily reconcile lists the
  recent groups again by `capture_datetime` (indexed) and catches a group that became visible late.
- **Volume** (codes plan §1, 6 sample days, 16–18 systems): about 7.5 M fact-emitting rows a month, of which
  `pmr.image` is 38% and the two gradient series 24%.
- **RMMU / STT** re-read whole files every capture (§1.4), so the extract needs no group bookkeeping: it reads the
  rows above an id watermark and inserts each distinct content once (`ON CONFLICT DO NOTHING`). A row that
  becomes visible below the watermark is not lost: the next capture carries the same content again.

### 8.2 Objects (all new, all `insight.philips_mri_*`; nothing else changes)

| Object | Key | What it holds |
|---|---|---|
| `philips_mri_facts` (partitioned, monthly on `host_local`, 2026-07 … 2028-12, no default) | `(source_id, source_capture_datetime, metric_key, dim, host_local)` unique; PK `(id, host_local)` | one row per logcurrent line × named metric: `pmr.error/warning/fatal` (dim `<subsystem>\|<family>`), `pmr.scan`, `pmr.scan_aborted`, `pmr.gradient_temp`, `pmr.gradient_load`, `pmr.spectrometer`, `pmr.hw`, `pmr.coil`, `pmr.physio`, `pmr.connectivity`. `value_num` for the gradient series. The source row's own key is the identity: logcurrent is ingested exactly (§1.3), so no hash, no occurrence count |
| `philips_mri_tallies` | `(system_id, capture_datetime, local_day, metric_key, dim)` | per capture group × device day: `n`, `value_sum/min/max`. Holds the **I / S totals** (`pmr.trace`, dim `<I\|S>\|<subsystem>`, Q20) and **`pmr.image`** **(design)**: images are a count with no value, 38% of the fact volume, and nothing reads one image's time. Re-reading a group replaces its tally rows |
| `philips_mri_captures` | `(system_id, capture_datetime)` | per capture group read: `rows_read`, `min_id`, `max_id`, `lo` / `hi` (device wall clock of the dated rows read), `skipped` jsonb (counts by reason: no time, before 2026-07-01, outside partitions, row type not `D`, continuation, dump, ignore list, console), `rule_version`. **Coverage = the union of `[lo, hi]`** (a capture is a contiguous byte delta of one file, so its span is contiguous; the daily rotation starts a new span at device midnight) |
| `philips_mri_magnet_facts` (not partitioned) | `(system_id, source, event_hash)` | content-deduped RMMU events (`pmr.magnet_event`, dim = event name `RT_ON` … `ERDU`, codes 01–11; the 12/13/14 value triple is skipped, Q22) and STT self-tests (`pmr.magnet_selftest`, dim = test key, `value_num` 1 = Error, 0 = Passed, Q23). `host_local`, `first_source_id`, `first_capture_datetime`. History is kept back to 2013 (STT) / 2020 (RMMU) as Q22 asks, which is why this table is separate and unpartitioned (≈ 250 k rows). `event_hash` = sha256 of the content fields MRI-1b (§7) proves lossless; never shown |
| `philips_mri_daily` | `(system_id, local_day, metric_key, dim)` | as Philips CV daily, plus **`value_p95`** for the gradient series (Q17). Built from facts, tallies and magnet facts in MRI-3 |
| `philips_mri_families` | `dim_key` | the dims seen: `<subsystem>\|<family>` (and `<subsystem>\|other`), label, `reviewed`, `n`, `systems`, first / last seen. Labels fail closed as CV Q35: the allow-list's reviewed wording or the bare family; never text from a row |
| 16 `pmr.*` rows in `insight.metric_catalog` (the codes plan's 15 plus `pmr.trace`) | | written by the migration, as CV Q26 (one writer, reviewed version changes); §8.3 |
| grants | | `insight_writer`: DML on the six tables, sequence usage. **You run separately:** `GRANT SELECT ON log.philips_mri_logcurrent, mag.philips_mri_rmmu_magnet, log.stt_magnet TO insight_writer` |

**Not in 013:** the `api.philips_mri_*` views and runner scope (MRI-6), `finding_catalog` rows (MRI-4, migration
014), any change to a `log.*` / `mag.*` table, index or grant, any partition outside `insight.philips_mri_facts`.

**No text column anywhere** (Q5, Q21): no message, template, group or code column. `code_1` / `code_2` are not
stored (Q11). **(design)** Q13's burst count ("distinct process × device second") is computed in derive as
distinct `(system, subsystem, device second)` from the facts: a subsystem runs one process at a time (323 of 359
pairs had one id in 6 h, codes plan §0), so Q11's "never read the ids" holds and no id column is needed. **(design)** Subsystems
in dims go through an allow-list too (codes plan §5), else `other`, as Q19 does for families.

### 8.3 The 16 `pmr.*` catalog rows

Categories within 001's fixed list (as CV Q39). All `customer_visible = false`, `rule_version = 1`.

| Key | Category | Kind | Unit | Model-specific |
|---|---|---|---|---|
| `pmr.error`, `pmr.warning`, `pmr.fatal` | reliability | event | | |
| `pmr.spectrometer`, `pmr.hw`, `pmr.coil`, `pmr.physio`, `pmr.connectivity` | reliability | event | | |
| `pmr.magnet_event`, `pmr.magnet_selftest` | reliability | event | | |
| `pmr.scan`, `pmr.scan_aborted`, `pmr.image` | utilization | event | | |
| `pmr.trace` | utilization | event | | |
| `pmr.gradient_load` | utilization | gauge | % | yes |
| `pmr.gradient_temp` | environment | gauge | °C | yes |

`pmr.` cannot collide with GE MRI's `mri.%` or Philips CV's `pcv.%` checks; MRI-1 confirms every GE and Philips
verifier selects its own rows positively before the rows exist (as C1-Philips did for 010).

### 8.4 Tests and rehearsal (as 010)

- **Tests, no DB** (`migrations/test/m013.test.js`): 013 creates exactly its objects; the only rows it writes are
  the 16 typed `pmr.*` rows; no `log.*`, `mag.*`, `public.*`, `alert.*` or other pipelines' names; partitions
  2026-07 … 2028-12 with no gaps; keys and CHECKs; no text column; grants; `013.down` drops exactly what 013 created
  and deletes exactly those rows; 001–012 checksums = prod's `insight.schema_migrations`.
- **Rehearsal** (PG14 throwaway, the real runner, stubs from prod's column metadata): 001–012 up; `roundtrip`;
  in-scope diff `+N -0 ~0`; behaviour as `insight_writer` (a `pcv.` / `mri.` key refused; a fact outside the
  partitions refused; two metrics on one source row kept; a duplicate magnet content refused); `down --to 12`
  leaves 0 `pmr.*` rows.
- **Then** Codex review, and you apply with the runner.

### 8.5 Built 2026-12-28 (`hhm_rpp_ge` `67b2986`, dev)

- `migrations/013_philips_mri_schema.sql` / `.down.sql`: 43 objects (six tables, 30 monthly facts partitions
  2026-07 … 2028-12, the sequence, 6 indexes), the 16 `pmr.*` catalog rows, the grants.
- `migrations/test/m013.test.js` (7 tests): exact objects; the 16 rows typed from the codes plan; partitions
  contiguous; keys, per-table metric lists and value rules; **the only text columns are `system_id`, `metric_key`,
  `dim`, `dim_key`, `label`, `source`**; grants; down; 001–012 checksums = prod's `insight.schema_migrations`
  (read 2026-12-28). `m012.test.js`'s version list now stops at 012 (as m011 did for 011).
- `insight/ct_scope.js`: `pmr` added to `OTHER_PREFIXES` (documentation; `ct_scope.test.js` asserts it is
  disjoint from CT's families). No selection changes: CT's catalog checks already select CT's families
  positively, GE CV / MRI and Philips CV select their own prefixes (`cv.`, `mri.`, `pcv.`).
- All GE suites pass (insight 8, cv 4, mri 4, migrations 7, test 7 files).
- **Rehearsal** (PG14 throwaway, the real runner, `~/philips_mri_evidence/mri1/m013/rehearse.{sh,log}`): 001–012
  applied; `roundtrip` +170 then down restored all 670 catalog objects; `up` dry run and `--apply` **+170 -0 ~0**,
  protected objects unchanged, no lock on a protected relation; the fingerprint of every non-`pmr.*` catalog row unchanged;
  **35 of 35 behaviour checks** as `insight_writer` (two metrics on one source row kept, the same one refused;
  a gradient fact without a value and a scan with one refused; 2026-06-30 23:59:59.99 and 2029-01-01 refused;
  `pmr.image` refused in facts, `pmr.error` in tallies; a tally without its capture refused; a duplicate magnet
  content refused; an STT value of 2 and an STT row with an RMMU metric refused; a 31-byte hash refused;
  a daily `first_at` without `last_at` refused; `pcv.` / `mri.` keys refused; DDL, TRUNCATE, DROP refused);
  `down --to 12` left 0 `pmr.*` rows, 0 relations, the catalog as before.
- **Your steps, after the review:** apply with the runner, then the grant in §8.2. Nothing reads these tables
  until MRI-2.

---

## 9. MRI-2 extract design (`insight/philips_mri/`), drafted 2026-12-28

As Philips CV's extract (CV §8.4, §10.4), changed where logcurrent is simpler (exact ingest, append-only deltas).
**(design)** marks choices beyond Q1–Q25.

### 9.1 What runs where

- **The rules are the agreed classifier** (`~/philips_mri_evidence/mri2a/mapping.js` → `insight/philips_mri/rules.js`),
  run on `mask(message)` **in memory** (Q21: the mask normalises digits, ids, hosts and names so a family is a
  product word; the masked text is never stored or printed). This is exactly what MRI-2a validated on raw rows
  (codes plan §10, check (a): 0 differences). The cross-site guard is tooling only (Q21).
- **Dims** go through two reviewed allow-lists in `insight/philips_mri/`: families seen at 2+ sites (Q19, from
  the MRI-2a inventory) and normalised subsystems (§8.2); anything else is `<subsystem>|other` / `other`.
  The viewer lists `other` counts so the lists can grow by review.
- **(design) A SQL prefilter keeps the message text in the database.** The extract does not pull every row:
  - per capture group, the database returns only the rows a rule can turn into a fact: every `E`/`W`/`F` row,
    and the `I`/`S` rows whose message contains one of the fixed needles of the `I`/`S`-capable rules
    (`SingleScan ChangesState`, `Image produced: `, `hotspot max temps`, `max loads`, and the
    hardware, coil and physiology wordings, which can match any row type);
  - `pmr.trace` (I / S rows per device day × type × raw subsystem) and the skip counts come back as SQL aggregates.
  - That is about 3–5% of the rows (codes plan §7). A unit test proves every rule that can fire on an `I`/`S` row
    requires its needle; `verify` recomputes per system × day × metric from the source independently.

### 9.2 Batches and watermark (CV §10.4, unchanged in principle)

- `insight.job_state` `philips_mri_extract`: list the capture groups with ids above the watermark (primary key
  `(id, capture_datetime)` leads with `id`); keep the groups that are new or whose `(rows, max_id)` differ from
  their `philips_mri_captures` row; the watermark becomes (lowest unread id) − 1. A group re-read adds facts for
  its new rows (`ON CONFLICT DO NOTHING` on the source key) and replaces its tallies.
- One transaction per batch: captures, tallies, facts, watermark. A failure leaves nothing of the batch.
- **Reconcile** (daily, as CV-4): the groups of the last 3 capture days are listed again by `capture_datetime`
  (indexed) and compared with `philips_mri_captures`; a group that became visible below the watermark is read.
  The first continuous reconcile starts at the backfill's `fresh_from`; a manual `--from` repair is not a
  checkpoint (§9.8 P2-1).
- **Facts are never deleted by a normal run** (the source is append-only). A rule-version change rebuilds by
  capture month with `--rebuild`, reviewed, as CV's `rule_version` path.

### 9.3 Magnet sources

- `philips_mri_rmmu_extract` / `philips_mri_stt_extract`: rows above an id watermark, content-hashed (fields per §7),
  `INSERT … ON CONFLICT DO NOTHING`. The first run reads the whole history (≈ 1 M rows in total, §1.4).
  **Late commits (Codex MRI-1/2 P2-8):** the next copy of a record is not guaranteed (STT reads a byte delta, RMMU moves
  by file name), so a row committed below the watermark after a later id must still be read: each run re-reads the
  source rows captured since the last successful run minus one day (bounded, cheap: ≈ 1 M rows in all history),
  content-hashed like the rest, so a replay adds only what is new. Once every 24 h the replay is complete (every row
  up to the watermark), since a commit delay is not bounded by capture time (§9.8 P2-2).
- **Built 2026-12-28** (`insight/philips_mri/magnet.js`, `verify_magnet.js`, `stt_keys.js`; `cli.js magnet` /
  `magnet --apply` / `magnet-verify`):
  - **RMMU:** dim = the event name from the fixed code map 01–11. The 12 / 13 / 14 value record is skipped (Magnet
    Health). A code whose name doesn't match is skipped, and so is an impossible device time.
  - **STT:** dim = `header_2` from the 72 keys in the table (`review1/out/04`), else `other`. Every `test_result` is
    `Error` or `Passed`. A numeric value hashes as SQL numeric (12.50 = 12.5).
  - **Runs:** one job_state row per source (`philips_mri_rmmu_magnet`, `philips_mri_stt_magnet`), id batches of
    50,000, each in one transaction with its watermark. The replay runs since one day before the last successful run.
  - **Read-only dry run on prod, full history** (`review1/dry/02_magnet_full.json`, 27 s):
    - RMMU: 573,415 rows → **3,146 distinct events** (= the 4,871 of codes plan §8 less the 575 He / power triples);
      252,486 value-record rows skipped.
    - STT: 488,591 rows → **247,183 distinct results** (codes plan Q23: 247 k).
    - Both equal the independent SQL per system × dim × value (43 + 481 cells, 0 differences).
  - **Local PG14, synthetic** (`review1/pg/magnet_apply.js`): a second apply adds 0, a late row below the watermark is
    replayed, stored = SQL.
  - **A bug the local check found:** `SELECT id::text AS id … ORDER BY id` sorts the text alias ("10" before "9"), so
    an id scan would skip rows once ids differ in length. Fixed with `ORDER BY src.id`, plus a test. On prod every id
    has the same length today, so the first dry run happened to be complete.

### 9.4 Load and backfill (the alert processor reads logcurrent live)

- **Live runs:** after `PHILIPS_MRI_LOG_*` (:18 / :48), about 0.5 M new rows per half hour; the prefilter reads them
  through the `(system_id, capture_datetime)` index while they are still in cache. `statement_timeout`,
  `lock_timeout`, read-only source session, as CV.
- **(design) Backfill 2026-07 → now (≈ 1.5 G rows, 418 GB):** one month partition at a time, sequential, the same
  prefilter grouped by capture, throttled (a pause between groups), run by you off-hours with `setsid`. It is the
  one heavy read in the plan; the dry run reports its rate on one day first, so you choose the window.
- **Built 2026-12-28 (`load.js` `backfill`, `start_watermark_plan` / `set_start_watermark`; `cli.js backfill`,
  `cli.js start-watermark`).** One capture day at a time, not one month (the day is the unit `LIST_RANGE_SQL` and
  the dry run already use): the day's groups, skipped when their captures row matches the source (rows, max id), the
  rest in batches of 100,000 rows, each its own REPEATABLE READ transaction, a pause between batches (default 2 s,
  outside any transaction), under the extract's advisory lock. Progress is its own `job_state` row
  `philips_mri_backfill`: one contiguous interval `covered_from` .. `done_through` (§9.8 P1-3); a stopped or failed
  run resumes at the next unfinished day with the same `--from` (the failed day is redone; its stored groups are
  skipped), and any other `--from` is refused. The regular watermark is not
  touched, and `--apply` without a watermark keeps refusing (P2-9) until the hand-over:
  `start-watermark --to D` sets it just below the first source id captured at or after `D`, refused while the
  extract already has one, while the backfill does not run contiguously from 2026-07-01 to the day before `D`, or
  when the watermark would be 0. Groups captured before `D`
  with higher ids are listed again by the regular path and skipped as unchanged; a late chunk below the watermark is
  the reconcile's (§9.2).
  - Order: `backfill --from 2026-07-01 --to <today> --apply --days 1` (measures one day), then without `--days`
    (`setsid -f`), then `start-watermark --to <today>` (read-only preview), then with `--apply`, then the regular
    `--apply`, then `verify` over the backfilled range. Rate: the 2026-12-27 dry run extracted one capture day in
    87 s, so ≈ 4–5 h of reads for 181 days plus writes and pauses; earlier months may be lighter or heavier.
  - Tests: `test/load.test.js` (resume, failure row, per-batch progress, hand-over refusals and value) and
    `test/verify.test.js` (arguments); 12 of 12 mutations caught. Local PG14
    (`~/philips_mri_evidence/mri2/review1/pg/backfill_apply.js`): the regular extract refused; one day backfilled;
    the hand-over refused (short); resumed; a third run read nothing; hand-over at the first id of the last day − 1;
    the regular extract read the last day's 2 groups and skipped the earlier group with later ids; verify over all
    three days 126 cells and 42 severity cells, 0 differences.

### 9.5 Exit (§4)

`--dry-run` on prod (read-only, rolled back) equals the independent SQL per system × metric × day for a sample
of days; the second `--apply` adds 0; a failure mid-batch leaves nothing; review closed.

### 9.6 Codex review round 1 (`REVIEW-MRI-1-2-CODEX.md`, 2 P1 / 13 P2 / 5 P3): what changed, 2026-12-28

**Extract and verify (`insight/philips_mri/`):**
- **P2-1 prefilter:** the mask deletes unpaired quote characters, which can rejoin a word, so both prefilters (SQL
  `translate(message, '"“”«»', '') ILIKE ANY`, and JS) read the message without them. Event types are trimmed of
  space / tab / CR / LF only, the same in SQL (`btrim`) and JS. Test: a quote at every position inside every needle.
- **P2-2 suspension:** the `mpex_suspended` severity follows the row type, as every other rule (mapping and evidence
  changed together). All 272 real suspension lines are F rows, so the counts don't change.
- **P2-3 gradients:** the payload must be exactly 4 `<n> deg` (temps) or 3 `<n>%` (loads), else `gradient_unparsed`.
  The bracket number is a channel index (`review1/out/01`: every line on 12-27 has that shape).
- **P2-4 verify:**
  - Every non-severity metric × dim is now verified. `RULES_SQL` is an independent raw-line wording of the rule order:
    first match wins, so an E-type scan line counts as an error, not a scan.
  - Every key on either side is compared.
  - Severity is checked per capture group × event type × closed subsystem: source E / W / F rows = severity facts of
    that type + the extract's skips (`captures.skipped.ewf`). A source row with two severity facts is a difference.
  - Not verified, and reported as `unverified`: the family split within a subsystem.
  - The facts range is pinned in verify, independently of the extract.
- **P2-5:** dry run and verify exit 2 on any difference.
- **P2-7:** each batch reads in one REPEATABLE READ snapshot.
- **P2-8 late commits:**
  - Reconcile starts at the earlier of 3 days ago and 1 day before the last successful `reconcile --apply`, which
    is now recorded in job_state `philips_mri_reconcile`.
  - `reconcile --from` is the manual historical repair.
  - §9.3 gives the magnet reader the same replay.
- **P2-9 planning:** linear, with no spread over a backlog. The regular path refuses an empty watermark: the backfill
  (§9.4) sets it.
- **P2-13 preflight:** `customer_visible` (false) is compared. Apply refuses schema 13 without the facts table.
- **P3-3:** apply refuses a watermark with an empty captures table (013 rolled back and re-applied).
- **P3-4:** CLI times need a zone and are sent as UTC.
- **P2-6:** 013's STT CHECK now requires a value (`value_num IS NOT NULL AND value_num IN (0, 1)`), and the
  rehearsal checks NULL and 0 against the database (37/37).

**Parsers (hhm_rpp_philips jobs, §7):**
- **P1-1 RMMU:** one shared loop (`jobs/Philips/MRI/rmmu_files.js`).
  - Any operational failure (read, date helper, map, SQL build, insert, cache write) stops the loop, with the cache
    left on the last stored file.
  - Only confirmed bad input passes: an empty file, no record match, or every record undated. It gets a W note
    `{file, reason, lines, matched, undated}`; replay = set the Redis key back.
  - A headerless file is stored with NULL header fields (the columns are nullable).
  - At most 50 files per capture.
  - A missing cached name reads only later names (P3-2).
  - Notes are fresh objects with counts and device times only (P2-12).
- **P1-2 run-log text:**
  - Row refs emit only validated fields: the MRI subsystem through the allow-list, the CV category through the
    reviewed list, else "other".
  - Errors go through `util/safe_error.js`: class, validated code, operation and stack frames, never the message.
  - STT notes carry line length and number only.
- **P2-10 monitor:**
  - NULs are stripped before the anchor compare, and the anchor matches as literal text at its last occurrence.
  - "Anchor missing" (exit 3) reads the whole file with a W note, where the old code jumped to the last line and left
    a gap.
  - The hard-coded 2023 search is gone.
- **P3-1 logcurrent / STT:**
  - The reader streams exactly `[cached offset, size at stat)` and keeps complete lines only.
  - It stores the offset actually read (same Redis key and format).
  - Split inserts run in one transaction.
- **Not done:** file-generation detection (a file replaced by one of equal or larger size is still read from the old
  offset). It needs a new Redis key shared with the old jobs, so it is a follow-up.

**P3-5 (identifiers in public plans):** system ids (SMExxxxx) and model names stay; they are internal ids with no
site, serial or address. Rule fixtures are synthetic.

**Re-run on prod, read-only (`~/philips_mri_evidence/mri2/review1/dry/01_day_20261227.json`):**
- capture day 2026-12-27: 528 groups;
- cells: 781 compared, 0 differences (now including connectivity, hw, coil, physio, spectrometer);
- severity: 1,454 group × type × subsystem cells, 0 differences;
- unverified family split: 24,471 severity facts;
- 211 s in all (extract 87 s, verify SQL 123 s).

Synthetic edge rows on a local PG14 (`review1/pg/`): 21 cells and 7 severity cells, 0 differences; Codex's probes
behave as specified.

### 9.7 Rollback and reset (Codex round 2 P2-3)

Every `philips_mri_*` row in `insight.job_state` is a checkpoint for rows in 013's tables: the extract and magnet
watermarks, the backfill's progress, the reconcile checkpoint, derive's pending days. Rolling 013 back empties the
tables, so the rows must go too. `013.down` now ends them in one statement
(`DELETE FROM insight.job_state WHERE job_name LIKE 'philips\_mri\_%'`), and no other job row is touched. Every
writer's preflight (`load.js` `stale_checkpoints`; round 3 P2-3 / P3-2) refuses to run on a checkpoint row (extract,
backfill, continuous reconcile, RMMU, STT) when:

- **it was written under another schema generation, or none.** Every checkpoint write stamps
  `last_run_stats.gen` = the OIDs of 013's four data tables; re-applying 013 creates them under new OIDs. A restored
  backup of the old rows is refused too;
- **within one generation, it stored rows the tables no longer hold** (a table emptied by hand): a positive
  `groups_total` (capture groups stored, cumulative, written in the same transaction as the rows) with no captures,
  or a positive `facts_total` (magnet facts inserted) with no facts of that source.

A checkpoint that stored nothing (all rows skipped, empty days, the hand-over's watermark) claims nothing and is not
refused: round 2's test, a positive watermark with empty tables, refused those valid states. The derive row (pending
days ask for a recompute; they never let a source row be skipped) and the manual reconcile row are not checked.

The refusal names each stale row. To reset: delete every `philips_mri_*` job_state row, then start again at the
backfill (§9.4). There is no partial reset; derive rebuilds in full after a backfill anyway.

**While a writer runs (round 4 P2-6):** the preflight check above runs once, but a writer keeps progress in memory
between transactions (the backfill's covered days, a magnet replay). Under `with_lock` the apply preflight pins the
generation it checked, and every checkpoint write of that run (`write_job`, error checkpoints included) is an
`INSERT … SELECT … WHERE <current generation> = <pinned>` in the same transaction as the rows. If 013 is rolled back
and re-applied between two transactions, the next write matches nothing: the run stops with "the insight schema
generation changed since this run's preflight", its transaction (rows included) rolls back, and no row claims the
lost progress. Rolling back with writers stopped remains the procedure; the pin covers the case where one was not.

### 9.8 Codex review round 2 (`REVIEW-MRI-ROUND2-CODEX.md`, 4 P1 / 8 P2 / 4 P3): what changed, 2026-12-28

**Parsers (deploy is yours):**
- **P1.1 STT / logcurrent offset:** `updateRedisFileSize()` stores only the offset after the last complete line read.
  When no complete line was read, it does nothing and the cached offset stays. It used to fall back to a fresh
  `stat`, which acknowledged an unfinished record, so the next capture started inside it.
- **P2.4 line ends:** the range reader finds LF and bare CR independently, which keeps byte offsets exact:
  - A CR that is the last byte of a stream chunk waits for the next chunk, which may hold the CRLF's LF.
  - A CR that is the last byte of the range ends its line; a later LF then reads as an empty line, which every
    parser skips.
  - A logcurrent delta with complete lines but no row to store (blank or unmatched lines only) is acknowledged with
    no insert. It used to call `helpers.insert([])`, which throws, and failed again on every capture.
- **P1.2 RMMU:**
  - The system's time zone must be a valid IANA zone before any file is read. An unknown zone used to make every
    valid record undated, so each file was rejected as bad input and passed.
  - A file is read only once it has gone 10 minutes unchanged, and only if its size and mtime are the same after the
    read. Otherwise it, and every later name, waits for the next capture.
  - A settled empty file is a counted reject (W note, reason `empty`).
- **P1.4 run logs:**
  - The CV record head's category goes through the reviewed vocabulary, else `other`.
  - The STT `header_2` in a note is a reviewed key, else `other`.
  - `util/safe_error.js` keeps a stack frame only as `file:line:col`, with no function name, and only for a file that
    exists in the repository or a `node:` module. A message with a newline and `    at …` can no longer pass text
    off as a frame.
  - Monitor notes carry a flag and line lengths, never the cached, anchor or tail line.
- **P2.5 monitor pointer:** after a stored read, the line cached is the last line of that same read, never a later
  `tail -1`. An empty delta leaves the cache alone.

**Extract (`insight/philips_mri/`):**
- **P1-3 backfill coverage:** progress is one contiguous interval, `covered_from` .. `done_through`.
  - A later run must give the same `--from`; any other is refused, so no run can jump over days.
  - `start-watermark` requires `covered_from` ≤ 2026-07-01 and `done_through` ≥ the day before `--to`.
- **P3-2:** `start-watermark` refuses a watermark of 0, which the regular extract reads as "unset".
- **P2-1 first reconcile:**
  - The backfill records `fresh_from`: the first day it scanned less than 2 days after the day ended. Only such a
    day can have had a capture transaction still open when it was scanned.
  - Until the first continuous reconcile, the reconcile starts at the earlier of 3 days ago and `fresh_from`,
    however long the hand-over was delayed.
  - `reconcile --apply` is refused before the start watermark.
  - `reconcile --from --apply` (a manual repair) writes its own row, `philips_mri_reconcile_manual`, and never moves
    the continuous checkpoint.
- **P2-2 magnet:**
  - Once every 24 h the replay is complete: every source row up to the watermark, in id batches.
    `stats.full_replay_at` records it, and a first run counts as one.
  - A known content seen under a lower source id moves `first_source_id` and `first_capture_datetime` together.
    That move is provenance only, so it queues no derive day (`RETURNING (xmax = 0)` tells an insert from an update).
- **P2-3:** §9.7.
- **P2-6 severity verification is per source row.** The SQL names every in-range E / W / F row that must hold a
  severity fact: its first rule must not be `continuation`, `dicom_dump`, `ignore`, `vx_console` or `mpex_dump`. It
  also gives the row's type, closed subsystem and device day. The extract's severity facts must be exactly those
  rows, one fact each. The extract's own skip counts are no longer read.
  - The dry run compares in memory.
  - `verify` compares in the database (`SEV_STORED_SQL`), and only ids, capture times and fixed words come back.
  - Still unverified, and reported: the family split within a subsystem.
- **P2-7 safe reports** (`vocab.js`): every key, sample row and label that a check prints goes through the reviewed
  vocabularies, and anything outside them prints as `<unreviewed>`. This covers verify cells and severity rows,
  magnet-verify keys, derive-verify samples and the leak check (now counts per metric).
  - A family label passes only if its dim is reviewed.
  - `build_families` refuses a severity dim outside the allow-lists, so derive stops instead of turning it into a
    label.
- **P2-8 coverage:** `logged` (counted lines that day), `silent` (inside a capture span, no counted line: an
  inference), `unknown` (no span). There is no "device off" state; file-replacement detection is still deferred.
- **P3-1:** magnet-verify compares per system × device day × dim × value.
- **P3-3:** CLI dates are checked as calendar dates (2026-02-30 is refused, not rolled over); hours, minutes and
  zone offsets are range-checked.
- **P3-4:** derive-verify pins its own gauge list. A local PG example with loads of 100 and 0 at the same device
  time gives p95 95, and value_last is the higher source id's 0.

**Checks:**
- **Tests:** 32 Philips test files and the 013 migration tests pass. 42 of 42 mutations are caught
  (`~/philips_mri_evidence/mri2/review2/mutate.js`).
- **Local PG14** (`review2/pg/round2_apply.js`, 013's real DDL, a non-superuser writer):
  - **Backfill:** a contiguous backfill from 07-01 refused a jump, and `fresh_from` was 12-25.
  - **Late commit:** a late group of 12-25 with ids below the watermark was missed by the regular extract, and the
    first continuous reconcile (basis `backfill_fresh_from`) repaired it. A manual `--from` wrote only its own row.
  - **Verify:** 85 cells and 41 severity rows, with 0 differences both stored and in the dry run.
  - **Injected faults:** a fact removed with its skip count raised (`missing`), and a fact moved to another source row
    (`missing` + `unexpected`). Both were reported.
  - **Magnet:** provenance moved to the lower id with no pending change. A late row with an old capture time was
    missed by the window and taken by the full replay. Magnet-verify per day: 0 differences.
  - **Derive:** derive-verify clean (daily 119/0).
  - **Rollback:** 013.down kept the two unrelated job rows, there was no stale checkpoint after re-applying, and old
    rows put back made preflight refuse.
- **Prod, read-only:** `~/philips_mri_evidence/mri2/review2/out/`:
  - logcurrent dry run, capture days 2026-12-25 to 12-27: 1,499 groups. Cells 1,819 / 0 differences. **Severity per
    source row: 54,021 rows, 0 differences.** The JS rules and the SQL rule order agree on every E / W / F row.
    467 s in all.
  - The 6 h window on 12-28 gives 2,228 rows, 0 differences.
  - Magnet, full history, per device day: RMMU 573,415 rows → 3,146 facts (86 cells, 0 differences); STT 488,777
    rows → 247,369 facts (222,659 cells, 0 differences).

### 9.9 Codex review round 3 (`REVIEW-MRI-ROUND3-CODEX.md`, 2 P1 / 5 P2 / 2 P3): what changed, 2026-12-29

11 of the 16 round-2 findings closed; the 9 new ones, all accepted:

| Finding | Change |
|---|---|
| **P1-1** a failed monitor cache write logged the whole line | `redis/philips_monitoring.js`: every note carries the key's parts and `line_length`, never a value; errors go through `util/safe_error`; the client is opened and closed in one scope (`finally`, a failed quit ignored). A failed cache read is `undefined`: the monitor job skips that file (`insert_jsonb_data.js`), later files are still read. Test: the **real** helper and the **real** logger against a Redis stub that rejects (`redis_monitor_helper.test.js`) |
| **P1-2** a fabricated `node:` frame passed | `util/safe_error.js` reads **nothing** from the supplied stack (its message is part of it, so no filter can tell an injected frame). Frames are generated at the call site (`Error.captureStackTrace`), kept as `at <file>:<line>:<col>` for repo files and `node:` internals |
| **P2-1** unreviewed system ids in reports; a `\|` in an id shifted fields | `vocab.js`: a system id is printed only as `SME` + five digits (all 23 Philips MRI systems); anything else is `<unreviewed>`; one rule for the three checks (`verify_magnet` uses it). Severity samples use tuple keys (JSON), and the capture time and source id are validated; the dry run's per-metric summary (`cli.js by_metric`) redacts the metric |
| **P2-2** the first reconcile could miss an older late group for good | **The sweep** (`load.js` `sweep_slice`): every continuous reconcile also re-checks one slice of `SWEEP_DAYS` (1) capture days from a cursor (`stats.sweep_next`) that walks from 2026-07-01 up to its window and wraps. A group with no captures row and ids at or below the watermark is what it finds. One pass = (days since 07-01) runs; MRI-5 sets the cadence |
| **P2-3** zero-output runs tripped the rollback guard | The schema generation (§9.7) replaces "a positive watermark with empty tables". `groups_total` / `facts_total` count what a checkpoint stored |
| **P2-4** RMMU advanced after a size change during the read | The first stat's size, the bytes read and the last stat's size must agree, and so must mtime, inode and device |
| **P2-5** an appended monitor reading with the cached timestamp was lost | `get_monitor_delta.sh` starts after the last line **equal** to the cached line (NULs and a trailing CR ignored); only when none is equal (a value an older version cached), after the last line holding the timestamp, as before. The values reach awk through the environment (`-v` rewrites backslashes). An identical repeated line (same time, same value) still reads as one: it carries nothing new |
| **P3-1** an invalid zone's E event lost (null error) | `rmmu_files.js`: an E event without its own error gets a fixed, sanitised one (`… zone`); `utils/logger/log.js` stores a null error as null instead of throwing |
| **P3-2** a resumed backfill finished a populated day with `groups_total` 0 | `groups_total` is written with every batch checkpoint, not only at the day's end |

**Checks:**
- All 35 Philips test files pass; GE migration tests pass. Round-3 mutations: **31 of 31 caught**
  (`~/philips_mri_evidence/mri2/review3/mutate.js`). The round-2 set: 36 caught, the 6 others are code round 3
  replaced (each covered by a round-3 mutation).
- **Local PG14** (`review3/pg/round3_apply.js`, 013's real DDL, a non-superuser writer; round 2's checks all repeat
  with the same results):
  - every checkpoint row carries the current generation;
  - **sweep:** a 12-24 group made visible after the hand-over, ids below the watermark and older than the window, was
    missed while the cursor was on 12-23 and repaired on the next run (cursor 12-25);
  - **rollback:** the 7 old job rows restored verbatim after 013 was re-applied: every checkpoint refused as "another
    schema generation";
  - **zero output, after a reset:** an all-skip RMMU first batch (watermark 1, 0 facts) and a hand-over above an empty
    backfilled 07-01 (watermark 4, no captures) both pass preflight; the next RMMU event is inserted and the next
    extract reads 8 groups.

**Accepted, not changed:** a writer that stalls for more than `SETTLE_MS` mid-file (round 2); a monitor line repeated
identically; `xmax = 0` as the insert test (kept by a regression test; recheck on a PG upgrade); the half-hour
daily full replay's cost under the shared lock (on the half-hourly schedule) is measured at MRI-5.

### 9.10 Codex review round 4 (`REVIEW-MRI-ROUND4-CODEX.md`, 1 P1 / 8 P2 / 2 P3): what changed, 2026-12-29

6 of the 9 round-3 findings closed; the 11 new ones, all accepted:

| Finding | Change |
|---|---|
| **P1-1** a failed delta command put the cached monitor line into the exec error, the console and the log | The shell reader is gone (`read/sh/get_monitor_delta.sh`, `read/exec-monitor_delta.js` deleted). `data_acquisition/monitor_read.js` reads in process: nothing from the cache reaches a command line. Every catch on the monitor path logs `safe_error` only, with no `console.log(error)` |
| **P2-7** a later identical copy of the cached line hid the readings between (and the legacy trim was ambiguous) | **Reads by byte position.** Next to the line (`<SME>.<file>`, the key the old reader shares), the cache keeps `<SME>.<file>.pos = {pos, h}`: the byte position just after the line and a hash of the line it was written with. A read checks that the bytes before `pos` are the cached line, then reads from `pos`; a line that had no newline yet and has grown is read again whole. No usable mark (a value cached before this version, a rotated, replaced or rewritten file, a mark from another line): the last line holding the cached time, **the old reader's boundary**, used once, after which reads use the mark. Neither: the whole file. Writes delete the old mark, set the line, then the new mark, so a mark never outlives its line. Randomised test: 300 runs of appends (repeats, equal times, NULs, CRs, open lines) read every line exactly once, in order |
| **P2-1** the error header took any word as class or code; a getter or a Proxy got through or threw | `util/safe_error.js`: the class comes from a reviewed set (built-ins, pg, redis 4), the code from Node's errno list (plus resolver and child-process codes) or a SQLSTATE with a reviewed class. Each property is read once; inspection that throws gives the fixed header `Error in <op>` |
| **P3-2** a failed frame capture left the stack limit changed | Restored in `finally`; a failed capture gives a header-only error |
| **P2-2** a `\|` in a system id or dim moved fields: an extra fact hid as a severity fact; two magnet tuples serialised alike; `constructor` threw | **Tuple keys** everywhere a cell is keyed (`vocab.js cell_key`, a JSON array): verify, the dry run, the magnet extract and magnet-verify. The metric is the tuple's own; the vocabulary lookups use own properties only. Redaction runs only on output |
| **P2-3** the CLI printed the range's `--system`, reconcile `differ` rows and derive stats unredacted | Everything the CLI prints goes through `vocab.js redact_out`: every `system` / `system_id` field and `systems` list follows the `SME` + five digits rule. The objects queries and repairs use are untouched |
| **P2-4** at one reconcile a day the sweep never wrapped | **The pass end is pinned** when a pass starts (`stats.sweep_end`) and held until the cursor reaches it; completed passes are counted (`stats.sweep_passes`). A pass is (pass end − 07-01) / `SWEEP_DAYS` successful runs at any cadence. A cursor that is not a calendar day (09-31) restarts at 07-01. Tested with time advancing, daily and half-hourly. One day per slice stays: at the stage's half-hourly cadence a pass is ~180 runs (~4 days); at a daily cadence it would be ~6 months. MRI-5 measures the slice query (the index leads with `system_id`; the continuous query has no system filter) before raising `SWEEP_DAYS`, and alerts on `sweep_passes` not moving |
| **P2-5** a replay's inserts were committed without their count | Each replay transaction (window and full) writes the cumulative `facts_total` with its rows, keeping the last run's watermark, start time, status and `full_replay_at` (which moves only when the whole replay is done) |
| **P2-6** a running backfill could stamp the new generation on old progress | The generation pin (§9.7) |
| **P2-8** the legacy RMMU history job read a failed cache read as "start from the first file" | `rmmu_history.js` stops (E event) when the cached name is `undefined` |
| **P3-1** RMMU cache notes carried the file name (the cached value); the shared Redis listener printed raw errors | The notes carry the key's parts only; `redis/index.js` prints the `safe_error` header |

The round-3 rows for P2-5 (the shell script's whole-line match) and the sweep's moving end are replaced by the rows
above.

**Checks:**
- All 37 test files pass. Round-4 mutations: **42 of 43 caught** (`~/philips_mri_evidence/mri2/review4/mutate.js`).
  The one not caught is equivalent: the replay row's explicit `full_replay_at: prev_full`, which the current order
  already guarantees (`full_replay_at` is set after the replay loop).
- **Local PG14** (`review4/pg/round4_apply.js`; every round-2 and round-3 check repeats with the same results):
  - **W** the conditional checkpoint write on real PG: insert and update paths work; under a pinned generation that no
    longer matches it writes nothing and refuses;
  - **G** a backfill paused after its 07-01 batch while 013 is rolled back and re-applied. **Unpinned** (the round-3
    code path) it finishes `done_through` 07-02 under the new generation with only 07-02's capture, and the next
    preflight passes: Codex's case, reproduced. **Pinned** (`with_lock` + apply preflight) it stops at the next
    checkpoint, writes no row and leaves no captures, so the restart is clean;
  - **H** an all-skip RMMU source (watermark 3), an eligible row made visible below it, a full replay that inserts and
    commits, then an injected forward failure: the row keeps `facts_total` 1, the last run's start time and the old
    `full_replay_at`. The retry inserts nothing and keeps the count; `full_replay_at` moves once it completes;
  - **S** the sweep with the pinned end: the 12-24 group repaired when its slice came; `sweep_end` and `sweep_passes`
    carried.

**Accepted, not changed:** the first monitor read of each file after this deploy keeps the old reader's boundary (no
mark yet); after a rollback to the old reader and a return, a mark is refused unless its line is textually identical
to the newer cached line (a repeated reading), the only case that re-reads; a file rewritten in place that keeps the
cached line's bytes at the same position is taken as unchanged up to there.

### 9.11 Codex review round 5 (`REVIEW-MRI-ROUND5-CODEX.md`, 1 P1 / 6 P2 / 2 P3): what changed, 2026-12-29

9 of the 11 round-4 findings closed; the 9 new ones, all accepted. The monitor reader (`data_acquisition/monitor_read.js`)
was rewritten again; its header states the rules. The §9.10 row for P2-7 is replaced by the P2-1 to P2-4 rows here.

| Finding | Change |
|---|---|
| **P1-1** a failed monitor insert printed the pg error (with its formatted query, holding a cached field); the caller then aggregated and cached anyway. The acquisition dry-run trace copied Redis values | `bulk_jsonb_insert.js` logs `safe_error` only and returns null; `insert_jsonb_data.js` stops on null (no aggregation, no cache write). Test with the real reader, parser and insert helper and a pg stub rejecting with the marker in `e.query`: nothing in the console or log. `util/dry_run.js` records the Redis key and each value's length only (`<N chars>`) |
| **P2-1** an open line completed by CRLF was read twice; a value whose digits arrived in two writes was stored twice | **Complete lines only.** A read stops at the last LF; the bytes after it wait until their LF is there (the device ends every line with LF: a read-only check of the collector's last bytes found 1485 of 1486 monitor files ending in LF and one in NULs). Tests: CR and LF in separate writes, digits in separate writes, randomised split writes (300 runs) |
| **P2-2** an idle cutover never stored a mark, so every later read used the time | When the legacy (unmarked) boundary line **is** the cached line, the read returns its bytes as `verified`, and an empty read stores that mark alone (`set_monitor_mark`) with the cached line's hash. The line key is untouched. Test: idle cutover, then a same-time append |
| **P2-3** a failed mark write lost the next same-time reading; a DEL then a failed SET dropped a good mark | Line and mark are written in one Redis `MULTI` (`updateRedisLine`): both or neither. A failed write returns false and leaves the previous line and mark, so the next read repeats the last batch (duplicates, never loss). Test: injected failed write, then the next capture |
| **P2-4** a mark that failed fell back to the time and skipped a different reading; a line over 64 KiB or ending in two CRs forced that fallback | The mark is `{pos, start, h}`: bytes `[start, pos)` must be a whole line (the byte before `start` is LF, the byte at `pos − 1` is LF) whose text matches. No fixed lookback: only those bytes are read. A failed mark reads after the **first** complete line equal to the cached text (a later repeat can only re-read), or the whole file; the time is used only for a cache with no mark at all. One normalisation on both sides (NULs removed, outer whitespace trimmed). Tests: a 70 KiB line, two CRs, a replaced file, a mark inside a longer line, a line grown in place |
| **P2-5** a malformed sweep cursor (`2026-09-00`, month 99) threw before the checkpoint, so every retry threw; a rolled-over end (09-31) resumed a pass | `sweep_slice` checks both fields: the cursor is a calendar day that round-trips through `Date`, the end a full ISO instant that round-trips. An invalid pair restarts at 07-01 together |
| **P2-6** full derive printed an orphan pending key (a `pending_after` map key) verbatim | `pending_after` is printed as records, `{system_id, days}` sorted by key, so `redact_out` checks each id. The stored map is unchanged |
| **P3-1** a nested `with_lock` cleared the outer generation pin | A second lock scope in the same process is refused (the lock is released first); a write under a scope with no pinned generation throws |
| **P3-2** a throwing `Error.prepareStackTrace` escaped the sanitizer | `call_site` sets the hook aside, captures and reads the stack inside the guard, and restores the hook and the limit in `finally` |

**Checks:**
- All 39 test files pass. Round-5 mutations: **26 of 27 caught** (`~/philips_mri_evidence/mri2/review5/mutate.js`).
  The one not caught is equivalent: the insert helper's failure is seen through its null date, which the caller
  already checks.
- **Local PG14** (`review5/pg/round5_apply.js`): every round-4 section repeats with the same results.

**Accepted, not changed:** a reading with no LF yet waits for the next run (one reading late, never lost); a failed or
missing mark reads the whole file into memory once (marked reads read only the cached line and the new bytes); a
replaced file that repeats the cached line before new readings re-reads them (duplicates, not loss) — detection by file
identity stays a follow-up; the SQLSTATE check validates the class and accepts any suffix within it.

### 9.12 Codex review round 6 (`REVIEW-MRI-ROUND6-CODEX.md`, 1 P1 / 6 P2 / 1 P3): what changed, 2026-12-29

5 of the 9 round-5 findings closed; the 8 new ones, all accepted. The monitor checkpoint now follows three rules:
**(1)** a stored mark that does not hold costs a replay of the file, never a guess; **(2)** the line and its mark are
written together, and only over the pair the capture read; **(3)** a cache with no mark (the old reader's) finds its
own line before it uses the time, and the boundary it finds is stored even when nothing follows. The §9.11 rows for
P2-2 to P2-4 are replaced by the rows here.

| Finding | Change |
|---|---|
| **P1-1** the Postgres dry-run trace serialised the parameters (the monitor JSON) | `util/dry_run.js` records each parameter's **shape** only (`<string 12>`, `<object 3 keys>`, `<Buffer n bytes>` …), for every job: a parameter can be device text in any of them. The checkpoint `EVAL` is recorded with its keys and argument lengths and not sent; `MULTI` is no longer allow-listed. Tests read the **whole** trace, including one through the real job under `DRY_RUN=1` |
| **P2-1** a file waiting for its first LF made other files replay (the whole-file path returned empty text; an empty row array failed the aggregator) | Every read goes through `get_monitor_delta`, so no complete line is `null` for a new system too. A file whose lines parse to no row is left out of the insert and of the checkpoints. Test with the real aggregator |
| **P2-2** a failed mark read after a later copy of the cached line (skipping what came before it); after a truncation the old mark could become valid again | A mark that is stored but does not hold, or is unparseable, or was written with another line, reads the **whole file** (`lost`). A failed mark with nothing to read stores the **reset mark** `{pos: 0, start: 0}` (read from the start), so the old position is retired |
| **P2-3** a late idle writer replaced a newer checkpoint; the two keys were read by two GETs | Reads use one `MGET`. Every checkpoint (after stored rows, and idle) is **one Lua script**: it compares both keys with the raw pair the capture read and, if equal, writes both with one `MSET`; otherwise it writes nothing (`changed`, logged W). A capture that was overtaken, or a rollback to the old reader that changed the line, leaves the newer state |
| **P2-4** the second legacy read could still use the time (the last time match was another reading; a failed idle write) | With no mark, the boundary is the **first complete line equal to the cached line**, then (if none) the last line holding the time, the old reader's rule. The boundary line and its mark are stored even when nothing follows; a write that fails is logged and the next read resolves the cache again (by the line, so a same-time append is read) |
| **P2-5** a MULTI could apply the line and fail the mark | Replaced by the script's single `MSET` (one command: both keys or neither). The job checks each checkpoint's result and logs W when it is not written; the next capture re-reads (duplicates, not loss) |
| **P2-6** an aggregate INSERT failure logged the raw error and the value array, and the cache moved on | `util/phil_mri_monitor_helpers.js`: each helper logs `safe_error` with notes that carry no values (the secondary helper's success note too) and **rethrows** it, sanitised; every aggregator (`initialUpdate/*`, `update_secondary_table/*`, `insert_display_data.js`) logs `safe_error` and returns false. No checkpoint, and the JSON row is not marked processed |
| **P3-1** a protected `Error.prepareStackTrace` (non-writable, or an accessor) bypassed the sanitizer | `call_site` reads the property's descriptor (no getter runs). An accessor, or a hook that can be neither redefined nor assigned, gives a header-only error; restoring the hook and the limit is guarded |

**Found while fixing, not in the review:** `processing/phil_mri_monitor_data/initialUpdate/minValue.js` had
an assignment where a comparison with a hard-coded system id was meant: on the initial-update path, the last day of a
`min` file (helium level) would be written under that id and its date format. It also used `addLogEvent` without importing it, so its catch
threw. Both fixed. Prod (read-only): every aggregate row under that id comes from that system's own captures, so no row
has been mis-attributed yet.

**Checks:**
- All 41 test files pass. New: `jobs/Philips/MRI/__tests__/monitor_aggregate.test.js` (the real aggregation path:
  P2-6, P2-1 both ways, the job's W on a checkpoint not written), `monitor_dry_run.test.js` (the real job under
  `DRY_RUN=1`), `fake_redis.js` (an in-memory client with the script's semantics, used by the reader, helper and job
  tests, which now run the real Redis helper).
- **Real Redis** (`~/philips_mri_evidence/mri2/review6/redis_cas.js`, a throwaway local Redis 6 through node-redis 4):
  the first write, the one-MGET read, a stale expectation, an interleaved late writer, a rollback write of the line
  alone, a wrong-type key (fails, writes nothing, logs no value), and the dry-run guard around a real client.
- Round-6 mutations: **22 of 25 caught** by the suite (`review6/mutate.js`); the script's line comparison is caught by
  the real-Redis check; the other two are equivalent (the aggregator logs an error the helpers already sanitised; the
  frozen-hook branch is also caught by the post-swap descriptor check).
- No insight code changed; the PG14 rehearsal stands as in §9.11.

**Accepted, not changed:** a rollback to the old reader and back replays each file once (the mark no longer matches);
a failed mark replays the whole file (duplicate rows in `mag.philips_mri_json`; the display aggregates are recomputed from the replayed batch);
a checkpoint lost to a concurrent writer re-reads; Lua scripting must be available on the Redis server (standard since
2.6).

### 9.13 Codex review round 7 (`REVIEW-MRI-ROUND7-CODEX.md`, 1 P1 / 4 P2 / 4 P3): what changed, 2026-12-30

6 of the 8 round-6 findings closed; the 9 new ones, all accepted. The cutover heuristics of §9.12 rule (3) are gone:
**the mark is the only boundary trusted.** Without one, the read starts at the first complete line whose device time
is at or after the cached line's time (every reading at that time is read again). A mark that fails is reset before
anything is parsed. The §9.12 rows for P2-2 and P2-4 are replaced by the rows here.

| Finding | Change |
|---|---|
| **P1-1** the dry-run trace wrote preformatted SQL (the RMMU job's `pgp.helpers.insert`, values inline) | `recordPg` writes no SQL text: the method, operation and table, row estimate (the header `tooling/parity_check.js` reads), the statement's length, the parameters' shape, and the `SME` ids it touches (parity_check counts prod rows for those). Test with the real `pgp.helpers.insert` |
| **P2-1** a position proven wrong could become valid again (a zero-row, failed-aggregate or failed-reset capture kept it) | A failed or unusable mark is replaced by the reset mark **before parsing**, conditionally; the capture's checkpoint then expects the reset pair. A reset that is not written skips the file this run (logged), so the job never reads past a mark it could not retire. The idle reset of §9.12 is gone (covered) |
| **P2-2** both legacy boundaries (first equal line, last time match) could acknowledge unread rows | No mark: from the first complete line at or after the cached time to the end (`monitor_read.js` `time_key`, `from_time`; both device time forms, compared within a form; another form counts as after). No idle checkpoint and no verified boundary: the first stored read writes the mark. No time in the cached line: the whole file. At cutover this re-reads each file's last reading (one duplicate per file) |
| **P2-3** a zero-row aggregate UPDATE advanced both checkpoints; the per-capture lookup and the completion update matched other systems | The lookup and the `process_success` update are scoped to this system and capture; every UPDATE in the helpers must change a row (`update_one`; a dry run's DRY_RUN result is taken as done) |
| **P2-4** a failed `process_success` update left Redis ahead | `type_1` marks the JSON row processed **before** the checkpoints; a failure there throws, and the next capture re-reads |
| **P3-1** the conditional write could not tell an absent key from an empty one | `expect` keeps `null` for an absent key; the script and the arguments encode presence (`"0"`, `"1" + value`) |
| **P3-2** an inherited `prepareStackTrace` supplied frames; a deleted limit came back | An absent own hook is shadowed by an own undefined during the capture; absent own properties (hook, limit) are absent again afterwards; a non-configurable writable limit is assigned, not redefined |
| **P3-3** `get_redis_line(file)` threw on a valid mark with no time in the line | Returns null |
| **P3-4** a raw `sendCommand` EVAL recorded its script as a key | Raw commands are recorded as the name and each argument's length |

**Checks:**
- All 41 test files pass (the reader, helper, cache, aggregate, dry-run and sanitizer suites extended with each of the
  round-7 inputs).
- **Real Redis** (`~/philips_mri_evidence/mri2/review7/redis_cas.js`): the round-6 cases with presence-encoded
  expectations, plus an empty mark against an absent one.
- Round-7 mutations: **22 of 22 caught** (`review7/mutate.js`; two by the real-Redis check).
- No insight code changed; the PG14 rehearsal stands as in §9.11.

**Accepted, not changed:** the cutover re-reads each file's last reading; a failed or unusable mark replays the whole
file; a file whose failed mark cannot be reset waits for the next run; a key of another type under the mark name reads
as absent and makes every checkpoint fail (logged each run) until it is removed; readings older than the cached time
placed before it in a replaced file are not read (the device writes in time order).

### 9.14 Codex review round 8 (`REVIEW-MRI-ROUND8-CODEX.md`, 1 P1 / 2 P2 / 1 P3): what changed, 2026-12-30

6 of the 9 round-7 findings closed; the 3 still open and the 1 new one, all accepted. **The mark now proves the bytes
before it**: `p` = sha1 of file bytes [0, pos). A file that was truncated, replaced, rewritten or regrown cannot satisfy
an old mark again, whether or not anything was written in between. The reset step of §9.13 (P2-1) is therefore gone.
The §9.13 rows for P1-1, P2-1 and P2-2 are replaced by the rows here.

| Finding | Change |
|---|---|
| **P1-1** an ID-shaped token in a description or monitor value reached the trace's systems line and parity's system filter | `recordPg` writes no system ids. `index.js` records the systems the run processes (after `ONLY_SME`) once, through `note_systems` (dry run only; only `SME` + 5 digits). `tooling/parity_check.js` reads only those lines (`systems_of`). Test: a payload token in bound JSON and in a `pgp.helpers.insert` description appears in neither the trace nor `systems_of` |
| **P2-1** the cutover compared a helium value as an hour; a `Dec` line was skipped by the upper-case month matcher | No mark: from the first complete line dated on or after the cached line's **date** (`date_key`, `from_date`): the whole cached day is read again. ISO and day-first dates are compared as dates; the month is a name of any case or a number; a date-shaped token that cannot be read starts the read; no readable date in the cached line reads the whole file. `ANCHOR` takes a month of any case. Test: helium 80 cached, 79 the same day and 78 the next are both read |
| **P2-2** a failed reset (or a read error before it) left a proven-wrong position that held again after regrowth | The prefix hash: `mark_holds` also requires bytes [0, pos) to hash to `p`; a marked read carries the hash forward (continued over the new bytes, not re-read); a whole, lost or since read hashes the buffer it has. A mark that does not hold reads the whole file and is replaced by that read's checkpoint; until then it cannot hold. A checkpoint without a prefix is refused. Test: Codex's B, B, A → truncate → regrow X, A, Y sequence (header, B and empty shrinks), with no write in between; an append holds; an in-place rewrite before the mark is refused |
| **P3-1** a non-UTF-8 stored value could never be matched by the conditional write | The read is one `MGET` with `returnBuffers`; `expect` keeps the raw Buffers and the presence tag is prefixed to the bytes; the line is decoded separately. Test (fake and real Redis): a `0xff` mark and line are replaced by the next checkpoint; the decoded form is refused |

Cost of the prefix hash: monitor files on the prod disk are 90 MB in all (622 files, the largest 4.2 MB; read-only
stat). Each run hashes each file's prefix once, in 1 MiB chunks.

**Checks:**
- All 41 test files pass (the reader, helper, cache, aggregate and dry-run suites extended with each of the round-8
  inputs).
- **Real Redis** (`~/philips_mri_evidence/mri2/review8/redis_cas.js`, Redis 6.0): `0xff` line and mark through
  node-redis 4 Buffers (decoded expectation `changed`, raw bytes `ok`); the interleaving and empty-vs-absent cases with
  Buffers; `read_monitor` over a real file with real checkpoints (whole → mark → append holds → same-length rewrite
  `lost` → replaced mark holds); the dry-run guard records a Buffer EVAL without sending it.
- Round-8 mutations: **20 of 21 caught** (`review8/mutate.js`). The one left is equivalent: the check that `p` is a
  non-empty string only saves hashing, as an absent `p` never equals a digest.
- No insight code changed; the PG14 rehearsal stands as in §9.11.

**At cutover** (the first run after the merge): each file re-reads its cached day (duplicates in
`mag.philips_mri_json`, never a skip), and the first stored read writes the mark with its prefix hash.

**Accepted, not changed:** a mark that does not hold replays the whole file; a key of another type under the mark name
reads as absent and makes every checkpoint fail (logged each run) until it is removed; readings dated before the cached
day placed before it in a replaced file are not read at cutover (the device writes in date order).

### 9.15 Codex review round 9 (`REVIEW-MRI-ROUND9-CODEX.md`, 0 P1 / 2 P2 / 2 P3): what changed, 2026-12-30

All 4 round-8 findings closed (the prefix hash and raw-byte checks passed Codex's probes). The 4 new ones, all
accepted. Both P2s chose the cutover date of an unmarked cache. A line's date (`monitor_read.js` `date_key`) is now
read from **every** date-shaped token in it:
- no token: no date;
- every token a calendar date and all the same date: that date;
- otherwise (an impossible date, or two different dates): **unknown**.

An unknown cached date reads the whole file; an unknown file line starts the read. Both err toward duplicates.

| Finding | Change |
|---|---|
| **P2-1** an impossible cached date (`2026-13-01`, 32 December) sorted as a date; a month token `JanX` read as January | `calendar` checks month 1–12 and the day against the month's length (leap years included). The day-first month is a whole token: an English abbreviation or full name of any case, or a number. Test: Codex's inputs, cached and in the file |
| **P2-2** a trailing ISO date overrode the leading day-first date the parser uses | All tokens are read; two different dates make the line unknown. Test: Codex's two inputs (a second date on an incoming line, and on the cached line); the same date twice is that date |
| **P3-1** the exported `cas_monitor_line` wrote a mark without `p`, then read it as bad | The writer refuses a mark `parse_mark` would not read back (`complete_mark`) before EVAL. Test: incomplete marks write neither key; a complete one reads back |
| **P3-2** a key with a line break could forge a systems line; an old-format trace's systems lines were trusted | Every trace record is one line: CR, LF, U+2028/2029 and backslash are escaped. The run list is `-- run-systems v1:`, and `systems_of` returns null without one. `tooling/parity_check.js` refuses such a trace (exit 2). Tests: a forged key; an old trace; parity in a child process with the pool stubbed |

**Also changed (Codex, noted):** `ANCHOR` takes a numeric day-first month. A file of numeric months had no line to
cache, so its readings were read again on every run.

**Checks:**
- All 42 test files pass (the new one is `tooling/__tests__/parity_check.test.js`).
- The round-8 real-Redis check still passes (`~/philips_mri_evidence/mri2/review9/redis_cas_rerun.out`).
- Round-9 mutations: **15 of 15 caught** (`review9/mutate.js`).

**Accepted, not changed:** as in §9.14. In addition, a line holding a date-shaped token that is not its reading's date
(for example, in a scan name) can start the cutover read earlier (duplicates).

### 9.16 Codex re-check round 10 (`REVIEW-MRI-ROUND10-CODEX.md`): what changed, 2026-12-30; review closed

Round-9 P2-1 and P3-2 closed. Two still open, both fixed:

| Finding | Change |
|---|---|
| **P2-2** overlapping dates (`01-01-2026-12-10`: 1 January 2026 and 10 December 2026 share digits) — the consuming matcher read only the first | `DATE_TOKEN` is zero-width (a lookahead), so a candidate is tried at every offset. Every date the parsers could take is now among the candidates, and any disagreement makes the line's date unknown. Tests: Codex's three inputs at read level, and the file-line and cached-line cases end to end (real reader, real parser, the job, a second capture) |
| **P3-1** the exported writer validated the caller's mark, then serialized it after an await | The four fields are copied once; the copy is validated and serialized, and all arguments are built before the first await (`enc` copies Buffer bytes). Test: the mark changed after the call, and a getter giving two answers |

**Checks:** all 42 test files pass; round-10 mutations 5 of 5 caught (`~/philips_mri_evidence/mri2/review10/`).

**Review closed.** No P1 since round 8. The last two rounds found edges of the one-time cutover step on synthetic
inputs, and each is now a test. The candidate set is a superset of the parsers' date fields, so a later edge of this
kind can only add duplicates. Further checking moves to the prod rollout: the first run's duplicates and `.pos` keys,
the dry run and parity.

### 9.17 First night on prod: the nightly file rewrite, the mark's tail, and its review (2026-12-31)

**Found:** the deployed reader worked through the first night. Then, between 06:18 and 08:48 UTC, it read whole
monitor files again: about 1.1 M duplicate readings, nothing lost. Every night the device rewrites each monitor file
without its oldest readings: a 6-line header, then a rolling window of about 100 days or one year, cut at a time of
day. The bytes before the mark change, so the prefix hash fails every night.

**Fix (`bfb419d`):** the mark also carries its **tail**, `w` / `wn`: the last 16 complete lines up to `pos`, at most
64 KiB unless the cached line alone is longer. A mark that does not hold, but whose tail is found in the file
(starting a line, ending with the cached line, hash equal), resumes after the tail's first copy (mode `moved`).
Otherwise the whole file is read, as before.

Read-only replay over the 621 monitor files on the prod disk (drop the oldest day, keep the header, add 2 lines):
**599 resume exactly**. 14 tiny files (6–14 readings) replay whole, because the tail reaches the dropped line. 8 have
no line or only one day.

**Codex tail review (`REVIEW-MRI-TAIL-CODEX.md`, 0 P1 / 2 P2 / 3 P3):**

| Finding | Change |
|---|---|
| **P2-1** a rewrite between the check and the read of the new bytes could put an unread row into the next tail | The reader reads the file **once** (files are at most 4.2 MB on prod; the prefix hash read every byte anyway). The checks, the rows, the prefix and the tail all come from that one copy. A file that shrinks during the read is read once more; if it shrinks again, nothing is read this run (mode `busy`, noted). Test: Codex's sequence with the file rewritten behind the open handle |
| **P2-2** a matching tail does not prove the retained lines before it (a row inserted or edited before the tail is skipped) | **Accepted.** The device's observed change is the nightly drop of the oldest lines, plus appends. Inserting or editing old readings in the middle of the window is not something it does. The old hhm_rpp reader, used for years, trusted everything after one matching line, which is weaker than a 16-line, 64 KiB hash. Verifying every retained day would need per-day hashes in every mark (hundreds per file). The alternative is replaying whole files every night |
| **P3-1** lines that fit the 64 KiB exactly were dropped | `tail_of` includes a line that starts exactly at `pos − 64 KiB` (Codex's inputs are tests) |
| **P3-2** the reader accepted a tail shorter than the cached line, or over the cap | One rule, `tail_ok`, for the reader, `parse_mark` and the writer: `pos − start ≤ wn ≤ pos`, and `wn ≤ 64 KiB` unless `wn` is exactly the line. A malformed stored tail is dropped, and the mark replays |
| **P3-3** the wrapper dropped a partial tail and wrote a mark without one | A given tail must pass `tail_ok`, else `"failed"` and nothing written; `null` / absent is a mark without a tail |

**Checks:** all 42 test files pass; the prod-file replay is unchanged (599 / 14 / 8); mutations 14 of 16
(`~/philips_mri_evidence/mri2/tail/`). The 2 left are safety-equivalent: the hash covers the cached line, and a copy
that is not at a line start holds bytes already read.

**Accepted:** P2-2 as above. Tiny files replay whole every night (about 10 lines each). A mark written before the tail
existed replays once at its file's next rewrite.

---

## 10. MRI-3 derive (`insight/philips_mri/derive.js`), built 2026-12-28

As Philips CV CV-3, with the MRI sources. Decisions taken under the standing permission (each mirrors CV unless
stated); Codex round 2 reviews them.

### 10.1 Daily (`insight.philips_mri_daily`)

One row per system × device day × metric × dim, from three sources whose metric keys are disjoint (013's CHECKs):

| Source | Metrics | n | values | first / last |
|---|---|---|---|---|
| `philips_mri_facts` | severity, scan, gradient, spectrometer, hw, coil, physio, connectivity | facts | `value_*` over `value_num` (only the gradient series have one); **`value_p95` for the gauges only** (Q17); `value_last` = latest by host_local, then source capture, then source id | device times |
| `philips_mri_tallies` | `pmr.trace`, `pmr.image` | sum over the day's capture groups | none | none (a tally has only its day) |
| `philips_mri_magnet_facts` | `pmr.magnet_event`, `pmr.magnet_selftest` | content-deduped facts | self-tests: 1 = Error, so `value_sum` = the day's errors; no p95; `value_last` by host_local, then event_hash | device times |

RMMU magnet history reaches back to the files' start (2013 / 2020), so daily rows for magnet metrics do too.

### 10.2 Pending days (`insight/philips_mri/pending.js`)

`job_state` row `philips_mri_derive`, `last_run_stats.pending` = `{ system: [days] | "full" }` (more than 31 days:
full), as CV Q40. Written in the **same transaction** as the rows it covers:

- the logcurrent group write (`load.js` `put_group`, used by the extract, the reconcile and the backfill): the days
  of the tallies it writes, of the tallies a re-read replaces (`DELETE … RETURNING`), and of the facts it inserts
  (existing facts are unchanged, so not pending);
- the magnet write (`magnet.js` `put_facts`): the days of the facts it inserts.

Derive clears a system's entry in that system's transaction and marks the families as owed. After the backfill
every system is "full", the same result by another path.

### 10.3 Families and the read-only queries

- **`philips_mri_families`**, rebuilt in full when owed, from the daily rows of `pmr.error` / `warning` / `fatal`: one
  row per dim (`<subsystem>|<family>` or `<subsystem>|other`), n, systems, first / last seen. Label = the reviewed
  wording (`labels_reviewed.js`, empty in v1) or the bare family, never text from a row (Q5).
- **`derived_sql.js`** (read-only, MRI-6 makes them api views): **coverage** per system-day from the capture groups'
  spans and the day's counted lines: `logged` (lines that day), `silent` (inside a span, no counted line: inferred
  from contiguous byte offsets, which a replaced file can break), `unknown` (no span: off or not collected, the
  pipeline cannot tell); never "device off" (§9.8 P2-8);
  **capabilities** per system × metric from daily; **inventory** per system: capture groups and first / last
  capture, logged days, RMMU events and self-tests with their first / last device time. No serials or models (the
  MRI sources the extract reads carry none).

### 10.4 Runs and checks

- `cli.js derive` = the rehearsal (one transaction, rolled back: full rebuild twice, the pending-days path over each
  system's last 7 days, `derive-verify` on the uncommitted rows); `derive --apply [--full]`; `derive-verify`
  (read-only). Under the extract's advisory lock. A successful apply records the extract watermark it read.
- `verify_derive.js`: (A) daily = independent SQL (window functions and a separate percentile per source, no
  `array_agg`), every column, multisets; (B) families = SQL straight over the severity facts, not the daily rows;
  (C) the leak check: every daily dim in its closed vocabulary (family allow-list or `<subsystem>|other`, trace
  `I|S × subsystem`, the fixed DIMS, RMMU names, STT keys or `other`), every label reviewed or the bare family;
  (D) capabilities = JS over the daily rows.
- Tests: `test/derive.test.js` (10), `test/load.test.js` (+1: `put_group` pending days), `test/magnet.test.js`
  (pending days in the apply test); 17 of 17 mutations caught.
- Local PG14 (`~/philips_mri_evidence/mri2/review1/pg/derive_apply.js`, 013's real DDL, a non-superuser writer so
  the real preflight runs): pending recorded by the backfill and the magnet apply (RMMU / STT days included);
  rehearsal rolled back (83 daily rows, 5 families; second pass identical; pending-days path identical; verify
  clean; 0 rows left); apply of the pending days, verify clean (daily 83/0, families 5/0, leak 0, capabilities
  30/0); a late chunk re-read by reconcile left exactly that one day pending; apply, verify clean (87/0); `--full`
  gave the same fingerprint.
