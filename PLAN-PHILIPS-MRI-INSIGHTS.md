# Philips MRI Insights — plan

**Current state (2026-12-11):** MRI-0, the first look, is drafted and read-only. Q1–Q10 (§3) are waiting for your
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
- **The RMMU and STT tables are not ingested exactly.** Whole files are re-read on every capture: `rmmu_magnet`
  holds 27 copies of each row, `log.stt_magnet` 6.7.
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
- **Duplicated by design of the parser** (`out/23`; rows / distinct keys):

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
