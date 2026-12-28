# Philips MRI: why 31 of 43 configured systems send no data (MRI-1b)

**For:** whoever owns data collection: `hhm_data_acquisition`, the MMBs, the VPN tunnels, `config.*` and `systems.process_*`.
**State:** 2026-12-11, read-only diagnosis. Nothing was changed: no DB write, no Redis, nothing under `/home/prod`, no change to any collector folder, no connection to any scanner or MMB.
**Evidence:** `~/philips_mri_evidence/mri1b/`. Its README maps every query and listing to its output and finding. IPs, hosts, users and passwords are masked or left out everywhere.

## Summary

The 31 silent systems have four causes:

- **25 are switched off on purpose** (or were never set up), but they are still in the parser config.
- **6 are live faults:** 2 scanners can't be reached, 3 MMBs no longer get files from their scanner, and 1 MMB can't be reached.

| Group | Systems | What is wrong | Fix | Who |
|---|---|---|---|---|
| **A. Collection switched off, still in the parser config** | **25** | `systems.process_log` and `process_mag` are both `false`, so the host collector never selects them. The parser jobs don't check those flags. They keep polling frozen files, or folders that don't exist, every 30 min | Decide per system: is it still under contract? **No:** take it out of the MRI parser config. **Yes:** turn the flags on and check the connection. 6 were never set up at all | The account owner decides; the collection engineer applies the change |
| A1. switched off since July 2026 (run logs show when) | 11 | The 9 SME164xx systems were dropped from the collector's list on 2026-07-07, between 17:32 and 18:33 UTC. SME19034 was dropped on 11-05 at 13:31 and SME10229 on 11-11 at 13:31. All 11 were being pulled successfully until then | as A | as A |
| A2. switched off before July 2026 | 8 | Their folders stopped changing between 2025-02 and 2026-05. Run logs don't go back that far | as A | as A |
| A3. never collected | 6 | There is no collector folder at all. Every parser run logs "no such file" plus an ERROR for every source. These are MRI-0's 864 WARN / 864 ERROR | as A. If they should report, they need full onboarding | as A |
| **B. Scanner can't be reached (host pull)** | **2** | The collector tries every 30 min, and every sftp connection fails with "max-retries exceeded". **SME20487** has failed on every try since at least 2026-07-01; its last data is from 2026-03-24. **SME01424** is new: failing since 2026-12-10 ~15:00 UTC | Check the VPN tunnel, the site network and the scanner host | Collection engineer and network; site IT or field service if the scanner is down |
| **C. MMB reachable, but its copy of the scanner files is frozen** | **3** | Our rsync from the MMB works, but the MMB stopped getting new files from the scanner: **SME15823** since 2026-06-18, **SME15802** since 11-11, **SME15816** since 11-14. The same bytes are re-copied every 30 min | Log in to the MMB. Check its pull cron, then run its pull script by hand | Collection engineer with MMB access |
| **D. MMB can't be reached** | **1** | **SME09713:** every rsync to its MMB times out (336 of 336 in 7 days). The last good copy was on 2026-07-29. The MMB had already lost the scanner on 07-27 | Check MMB power and network; then fix the MMB's pull from the scanner | Collection engineer, network, site |
| **Silent total** | **31** | | | |
| **E. SME18368 (reporting, degraded; not one of the 31)** | 1 | MMB-fed, with three separate problems. **Clock:** the scanner did not switch back from daylight saving time on 2026-11-01, so its clock reads 1 h ahead. **Gaps:** since 12-08 the scanner disappears every night for about 12 h, which is why it misses ~25 of 48 captures. **NUL bytes:** an interrupted write on 12-08. Details in §5 | Field service fixes the time zone / DST setting. Site or customer confirms whether the overnight shutdowns are intended | Field service, site |

**Top fixes, by value:**

1. **Decide group A (25 systems) in one pass with the account owner.**
   - Off for good: set `config.acquisition.run_group` to NULL, or remove the `config.log` / `config.mag` rows.
   - Still wanted: turn the flags on and check the pull.
   - Today the 15 `PHILIPS_MRI_*` jobs poll these 25 systems 48 times a day for nothing, and 6 of them log an ERROR on every run, which buries real errors.
2. **SME01424 (group B).** New since 2026-12-10. Most likely a tunnel or site-network drop. The cheapest live fix.
3. **SME15802, SME15816, SME15823 (group C).** One MMB login each; the whole problem is on the MMB side.
4. **SME20487 and SME09713.** Down for months. Confirm they are still meant to report before spending effort.
5. **SME18368.** The scanner's time-zone / DST setting (field service).
6. **Code follow-up in `hhm_rpp_philips` (not urgent).** Make the `PHILIPS_MRI_*` boot queries check `process_log` / `process_mag`, as the collector does. Switched-off systems would then drop out of the parser on their own.

**How to read "last data".** It is the newest `capture_datetime` per source, in UTC, written as log / monitor / RMMU / STT. For logcurrent, RMMU and STT, "—" means "none since 2026-07-01": older partitions of those tables are detached, and partitions are owned by odd-jobs. The monitor tables hold all history.

## 1. How collection works

Collectors copy Philips MRI files into `/home/prod/hhm_data_acquisition/files/<SME>/`. The `hhm_rpp_philips` jobs then parse whatever is in that folder.

### 1.1 The two collection paths

| Path | Collector job (app `data_acquisition`) | Which systems it selects | How it copies |
|---|---|---|---|
| **host** | `philips_mri`, every 30 min at :00/:30 | `acqu_point = 'host'`, **and** `process_mag` or `process_log` is true, **and** `host_ip` and `credentials_group` are set (`sql/system/get_phil_mri_host.sql`, `jobs/hhm/philips/philips_mri.js`) | Runs `read/sh/Philips/<acquisition_script>`: lftp/sftp or scp straight to the scanner, 10 s connect timeout, 1 retry. Failed systems are retried by the `ip` job (tunnel reset) |
| **mmb** | `philips_mri_mmb`, every 30 min at :28/:58 | `acqu_point = 'mmb'` with `config.log` and `config.mag` rows. **No process-flag check** (`sql/system/phil_mri_systems.sql`) | The MMB fetches the scanner files into its `~/host_logfiles` on its own cron (`scripts_on_mmb/`: sftp at :15/:45). We `rsync -rz` that folder (20 s timeout), then copy each file into its parser folder (`relocate_files/rsync_local.js`) |

### 1.2 What the parser does when nothing arrives

| Parser job (`hhm_rpp_philips`) | Selects | Reads | When nothing new arrives |
|---|---|---|---|
| `PHILIPS_MRI_LOG_1..5` | Philips MRI with `config.log` and a `run_group`. **No process-flag check** | `logcurrent.log`; the byte delta against the size cached in Redis | File present but unchanged: `delta = 0`, and the job returns **silently** (INFO only). File missing or 0 bytes: WARN "no such file or directory" plus ERROR CATCH |
| `PHILIPS_MRI_MONITOR_1..5` | `config.mag` rows with `dir_name = 'monitoring'` | `monitoring/<file>` | INFO "File not found." per missing file; WARN "No new monitoring data found." |
| `PHILIPS_MRI_RMMU_1..5` | the other `config.mag` dirs | a listing of `<dir>/`; `STT_MAGNET.txt` | ERROR when a configured folder doesn't exist; STT is handled like logcurrent |

So when the collector skips a system, or its files stop changing, the parser goes quiet **without any WARN**. It only logs `delta = 0` at INFO level. That is why 25 of the 31 left no error trail (`out/11b_parser_pivot.tsv`).

**MMB-fed folders: use sizes, not mtimes.** The MMB rsync has no `-t`, so every copy gives the files a fresh mtime, even when nothing changed. Use file sizes, and the dates in RMMU file names.

## 2. Per system

The parser columns cover 7 days, i.e. 336 runs per job family. "Unchanged" means `delta = 0` on every run, for every configured source.

### Group A1: switched off since July 2026 (11)

**Common to all 11:**
- `acqu_point = host`; flags `false/false`; `show_on_website = false`; script, credentials and host IP all set.
- The collector's last attempt marks the switch-off (`out/09`); the folder stopped changing within minutes of it (`out/04`).
- `alert.offline_hhm_conn` shows the last pull succeeded (`out/18`).

| System | rg | Last data (log / mon / RMMU / STT) | Collector: last attempt (UTC); pulls ok / tried that day | Parser, every run | On disk |
|---|---|---|---|---|---|
| SME16410 | 4 | 07-07 17:49 / 07-07 17:18 / 07-07 08:48 / — | 2026-07-07 17:32; 31/36 | unchanged | logcurrent.log 50 MB, 07-07 17:23; RMMU folders ~1,060 files each, newest 07-07 |
| SME16411 | 5 | 07-07 18:20 / 07-07 18:18 / — / — | 07-07 18:02; 20/37 | LOG unchanged. MON: 1 configured file not found. **STT: `STT_MAGNET.txt` is 0 bytes**, so every run logs WARN "no such file" + 2 ERRORs | logcurrent.log 94 MB, 07-07 18:20; STT_MAGNET.txt 0 B (mtime 06-18) |
| SME16414 | 1 | 07-07 18:19 / 07-07 18:18 / 07-07 08:18 / 07-07 08:18 | 07-07 18:02; 32/37 | unchanged; MON: 1 configured file not found | logcurrent.log 28 MB, 07-07 17:56 |
| SME16415 | 2 | 07-07 18:19 / 07-07 18:18 / — / 07-07 08:18 | 07-07 18:02; 32/37 | unchanged | logcurrent.log 18 MB, 07-07 17:52 |
| SME16421 | 3 | 07-07 18:50 / 07-07 18:48 / — / 07-07 08:48 | 07-07 18:33; 33/38 | unchanged | logcurrent.log 23 MB, 07-07 18:27; `rmmu_*` folders empty |
| SME16422 | 4 | 07-07 18:49 / 07-07 18:48 / 07-07 08:18 / 07-07 08:48 | 07-07 18:33; 33/38 | unchanged | logcurrent.log 191 MB, 07-07 18:30 |
| SME16432 | 1 | 07-07 18:50 / 07-07 18:48 / 07-07 08:18 / 07-07 08:48 | 07-07 18:33; 33/38 | unchanged | logcurrent.log 137 MB, 07-07 18:30 |
| SME16433 | 3 | 07-07 18:50 / 07-07 18:48 / 07-07 08:18 / 07-07 08:18 | 07-07 18:33; 31/38 | unchanged | logcurrent.log 1.0 MB, 07-07 18:44 |
| SME16434 | 1 | 07-07 18:50 / 07-07 18:48 / — / 07-07 08:18 | 07-07 18:33; 31/38 | unchanged | logcurrent.log 24 MB, 07-07 18:30 |
| SME19034 | 1 | 11-05 13:50 / 11-05 08:18 / 11-05 08:18 / 11-05 08:18 | 2026-11-05 13:31; 24/28 | unchanged | logcurrent.log 36 MB, 11-05 13:31 |
| SME10229 | 5 | 11-11 13:49 / 11-11 13:48 / — / 11-11 08:18 | 2026-11-11 13:31; 24/28 (on 11-05: 21/48) | unchanged | logcurrent.log 1.9 MB, 11-11 13:29 |

**Reading:**
- The nine SME164xx systems were taken out one after another within an hour on 07-07 (the 17:32, 18:02 and 18:33 runs), while their pulls were succeeding.
- That is a deliberate change of `process_log` / `process_mag`, not an outage.
- The same holds for SME19034 and SME10229.
- The DB doesn't record who made the change or why: `systems` has no change history. Repo scripts show these flags are set by hand when a customer is offboarded.

### Group A2: switched off before July 2026 (8)

**Common to all 8:**
- Flags `false/false`, `acqu_point = host`.
- Run logs start 2026-07-01 (`out/07`), so the switch-off date comes from when each folder last changed.
- The parser sees no change on every source, every run.
- Column "State at switch-off" is the last `alert.offline_hhm_conn` row (`out/18`).

| System | rg | Last data (log / mon / RMMU / STT) | Folder last changed (UTC) | State at switch-off | Notes |
|---|---|---|---|---|---|
| SME18338 | 3 | — / — / — / — | 2025-02-10 19:31 | unknown (60 pulls ever) | **No monitoring config at all** (only `stt_magnet`). Script `phil_mri_data_grab_9.sh` (scp, old key exchange). `monitoring/` holds one 323-byte file |
| SME01399 | 4 | — / 2025-04-01 11:15 / — / — | 2025-04-01 11:12 | unknown | `rmmu_*`: 83 files each |
| SME19341 | 1 | — / 2025-08-08 10:15 / — / — | 2025-08-08 10:30 | **failing** ("max-retries exceeded", 2025-08-26) | |
| SME19342 | 1 | — / 2025-08-08 10:45 / — / — | 2025-08-08 10:30 | **failing** (same, 2025-08-26) | |
| SME01142 | 3 | — / 2025-08-25 19:45 / — / — | 2025-08-25 19:30 | **failing** ("max-retries exceeded") | `rmmu_long` folder empty |
| SME10239 | 2 | — / 2025-09-09 14:45 / — / — | 2025-09-09 14:29 | ok | |
| SME10251 | 5 | — / 2025-12-31 16:18 / — / — | 2025-12-31 16:12 | ok | Script `phil_mmb_data_test.sh` pulls from an **MMB** at a hard-coded address: a 2025-10 test of a new MMB pull method (see the comment in `get_phil_mri_host.sql`). RMMU job: configured `rmmu` folder missing, ERROR every run |
| SME10234 | 2 | — / 2026-05-04 23:48 / — / — | 2026-05-04 23:30 | **failing** ("max-retries exceeded") | `rmmu_*` folders empty since 2025-01 |

**Reading:** 4 of the 8 (SME19341, SME19342, SME01142, SME10234) were unreachable when they were switched off. Switching them back on would most likely put them straight into group B.

### Group A3: never collected (6)

**Common to all 6:**
- Flags `false/false`, `acqu_point = host`, script and credentials set.
- **No folder under `files/`.**
- Every parser run logs, per system:
  - LOG: WARN "no such file or directory" + ERROR CATCH;
  - MONITOR: "File not found." for each of the 12 configured files;
  - RMMU: a `readdir` ERROR per configured folder, plus the STT WARN / ERRORs.

| System | rg | Script | Configured RMMU folders / STT (all missing) | Collector status rows (`out/18`) |
|---|---|---|---|---|
| SME08285 | 1 | `phil_mri_data_grab_2.sh` | `rmmu` | none |
| SME17384 | 1 | `phil_mri_data_grab_3.sh` | `rmmu_long`, `rmmu_magnet`, `rmmu_short`, STT | one row, 2024-04-29, no result |
| SME01139 | 2 | `phil_mri_data_grab_6.sh` | `rmmu_long`, `rmmu_magnet`, `rmmu_short`, STT | one row, 2024-03-08, no result |
| SME10657 | 2 | `phil_mri_data_grab_3.sh` | `rmmu_long`, `rmmu_magnet`, `rmmu_short` | none |
| SME01406 | 5 | `phil_mri_data_grab_4.sh` | STT | one row, 2024-04-05, no result |
| SME08284 | 5 | `phil_mri_data_grab_1.sh` | none | none |

These are exactly the 6 systems behind MRI-0's "logcurrent.log missing on every cycle". Three were tried once, in 2024, and never produced a file.

### Group B: scanner can't be reached (2)

Both have the flags on. The collector attempts them every 30 min, and the `ip` (tunnel reset) job retries them.

| System | rg | Last data (log / mon / RMMU / STT) | Collector, 7 days (`out/06`) | Parser, every run | On disk |
|---|---|---|---|---|---|
| SME20487 | 1 | — / 2026-03-24 16:18 / — / — | **336 of 336** pulls fail "max-retries exceeded" (lftp could not open an sftp session); the `ip` retry fails 335 of 335. It fails on every sampled day since 2026-07-01 (`out/08`) | unchanged | folder last changed 2026-03-24 17:23 (logcurrent.log 15 MB) |
| SME01424 | 5 | 12-10 14:49 / 12-10 14:18 / 12-10 08:18 / — | Last good pull 2026-12-10 14:31. Since then every pull and every `ip` retry fails "max-retries exceeded" (113 failed pulls in 7 days) | new data until 12-10 14:50, then unchanged | folder last changed 2026-12-10 14:29–14:30 |

**What "max-retries exceeded" means:**
- lftp gives up after its one retry with a 10 s timeout. It never got an SSH session at all.
- So the cause is the network path (VPN tunnel, site firewall) or the scanner host being off.
- It is not credentials: those fail as "Login failed / incorrect" (`util/tools/connection_regex.js`).

**A separate pattern, not why these two are silent:** every host-pulled system, healthy ones included, also fails about 6 pulls a day (12–14% of runs), for example the 12:00 UTC run every day (`out/06`, `out/08`, `out/09`). This looks like something on the collector side and is worth its own look.

`alert.offline_hhm_conn` for SME20487 still shows its row from 2026-03-24, although the system fails 48 times a day. The status table is not a reliable current view.

### Group C: MMB reachable, its copy of the scanner files frozen (3)

**Common to all 3:**
- `acqu_point = mmb`.
- Our rsync from the MMB succeeds, and it kept succeeding across each stop date (`out/14`, `out/22`).
- So the folders get fresh mtimes every 30 min, but their **content** doesn't change. The parser sees no change on every run.
- The RMMU file names carry the device date, and they stop at the day the MMB lost the scanner (`out/13`).

| System | rg | Last data (log / mon / RMMU / STT) | Our MMB rsync, 7 days | MMB copy (`host_logfiles`) |
|---|---|---|---|---|
| SME15823 | 4 | — / 2026-06-18 23:18 / — / — | 336 ok | 4,093 files; newest RMMU name date **2026-06-18**; logcurrent.log 44 MB |
| SME15802 | 2 | 11-11 16:49 / 11-11 16:48 / 11-11 15:48 / 11-11 15:48 | 328 ok, 8 timeouts | 416 files; newest RMMU name date **2026-11-11**; logcurrent.log 9.3 MB |
| SME15816 | 1 | 11-14 16:19 / 11-14 09:48 / — / — | 336 ok | only 3 files (`HELIUM_LEVEL.DAT`, `STT.MRD`, `logcurrent.log` 0.6 MB): an older platform with no dated file names |

**What to check on each MMB** (needs MMB access; not done here):
- The pull cron: `15,45 * * * * ~/philips-pull.sh` (from `scripts_on_mmb/note.txt`).
- A manual run of the pull script.
- Whether the MMB can reach the scanner, and whether the scanner's password or IP changed.

SME15823 also holds 2,039 RMMU files in `host_logfiles`, so its monthly `delete_rmmu.sh` cron is probably not running either.

### Group D: MMB can't be reached (1)

| System | rg | Last data (log / mon / RMMU / STT) | Our MMB rsync | On disk |
|---|---|---|---|---|
| SME09713 | 3 | 07-27 20:19 / 07-27 17:18 / — / 07-27 07:48 | **336 of 336 time out** (7 days) | `host_logfiles` last changed 2026-07-29 15:58, the last good rsync. The top-level `STT_MAGNET.txt` and `monitoring/` show 12-11 mtimes only because the local copy step re-copies the frozen `host_logfiles` every run |

**Order of events** (`out/22`):
1. 07-26 to 07-28: our rsync from the MMB still works (48 of 48 a day).
2. 07-27: data stops. The MMB lost the scanner first.
3. 07-29 16:34: the first rsync timeout. From 07-30, every rsync times out.

Two faults to fix, in this order: reach the MMB, then the MMB's pull from the scanner.
Config: `vpn = false`; the `acquisition` row was last edited on 2026-02-20.

## 3. Fixes and owners

| Group | Fix | Owner | Effort |
|---|---|---|---|
| A (25) | Ask the account owner, per system: is the contract still active? **Inactive:** set `config.acquisition.run_group = NULL`, or delete the `config.log` / `config.mag` rows, so the 15 `PHILIPS_MRI_*` jobs stop polling it. **Active:** set `process_log` / `process_mag`, then check the pull works. The 4 that were failing when switched off (A2) will need network work. The 6 in A3 need onboarding: VPN, credentials, scanner paths | Account owner decides; collection engineer applies the SQL | low per system |
| A (code) | In `data_acquisition/on_boot_queries.js`, add `AND (sys.process_log OR sys.process_mag)` to the `PHILIPS_MRI_LOG/MONITOR/RMMU_*` queries, matching the collector | `hhm_rpp_philips`, as its own reviewed change | small |
| B (2) | **SME01424:** check the VPN tunnel and the site path now (new outage). **SME20487:** first confirm it is still meant to report, then the same checks | Collection engineer and network; site IT / field service if the host is down | low / unknown |
| C (3) | MMB login: cron, a manual pull, whether the MMB reaches the scanner, credentials | Collection engineer with MMB access | low each |
| D (1) | **SME09713:** MMB power and network, then the MMB's pull from the scanner | Collection engineer, site | unknown |
| E (SME18368) | Fix the scanner's time zone / DST setting. Ask the site about the overnight shutdowns. §5 | Field service, site | low |

### 3.1 Small config defects

Each of these makes a parser ERROR or WARN on every run. None of them explains a silent system.

| System | Defect | Evidence |
|---|---|---|
| SME10251 | `rmmu` folder configured but doesn't exist | `out/11b` |
| SME16411 | `STT_MAGNET.txt` is a 0-byte file (since 2026-06-18), treated as missing | `out/04`, `out/11b` |
| SME15805, SME16411, SME16414 | One configured monitor file that the device never writes: "File not found." every run | `out/11b` |
| SME18338 | No monitoring config at all | `out/03` |
| SME01403 (reporting) | The RMMU `rmmu_long` / `rmmu_magnet` parsers ERROR on every run | `out/11b` |

## 4. Security note for the collector repo

- `~/hep3/hhm_data_acquisition/phil_mri.txt` (untracked, git-ignored) holds **plaintext device credentials** for several Philips MRI systems.
- The MMB scripts under `scripts_on_mmb/philips_data_pull/` hold scanner passwords inline.
- Neither was copied anywhere.
- The collector itself stores credentials encrypted (`hhm_credentials`) and masks them in run logs (`util/redact.js`).
- Suggestion: delete the text file, and move the MMB scripts' passwords into a protected credentials file on each MMB.

## 5. SME18368: reporting, with three separate problems (group E)

**Setup:**
- `acqu_point = mmb`, run group 2, site time zone `America/Chicago`.
- It reports on every source: log, monitor, RMMU and STT were all fresh at 16:48–16:49 UTC on 2026-12-11 (`out/21b`).
- It is degraded in three independent ways.

### 5.1 The clock reads 1 h ahead: daylight saving time was not undone on 2026-11-01

`out/15` compares the newest device time in each capture with the capture time, at 09:00 and 21:00 UTC on sampled days:

| | through 2026-10-31 21:00 UTC | from 2026-11-01 09:00 UTC on |
|---|---|---|
| SME18368 | −38 min | **+22 min**, constant through 12-10 |
| SME15822 (same time zone, also MMB-fed; control) | −36 | −36 to −47 (unchanged) |
| SME01404 (host-pulled; control) | −19 | −17 to −29 (unchanged) |

- SME18368's offset stepped by exactly **+60 min** at the US daylight-saving end, and only on this system.
- The scanner still writes daylight time (UTC−5). We convert its timestamps as Central standard time (UTC−6), so every timestamp lands one hour late.
- The "22 min ahead" of MRI-0 §1.5 is this 1 h error minus the normal ~38 min pipeline delay.
- The clock itself is not drifting. The scanner's time-zone / auto-DST setting is wrong.
- **Fix:** field service sets the scanner's time zone so it observes DST. Do not change the site time zone in our config: it is right for the other systems.
- **Data impact:** SME18368's `host_datetime` values since 2026-11-01 are 1 h late. Insights should take day boundaries from the raw device date/time (plan Q7), and may subtract 1 h for this window.

### 5.2 The scanner disappears every night: why "25 of 48 captures" were missed

`out/19` counts `PHILIPS_MRI_LOG` runs with and without new data per day. SME15581 is an MMB-fed control.

| Day (UTC) | SME18368: runs with new data / without | Control: without |
|---|---|---|
| 12-05 to 12-07 | 48 / 0 each day | 0 |
| 12-08 | 20 / 28 | 0 |
| 12-09 | 23 / 25 | 0 |
| 12-10 | 25 / 23 | 0 |
| 12-11 (to 15:20) | 9 / 25 | 0 |

- Since 12-08, the runs without new data form one unbroken block every day: from about 00:50–02:50 UTC to about 14:20 UTC. That is ~19:00–21:00 to ~08:20 local time.
- Our rsync from the MMB keeps working through those hours (`out/14`: no timeouts).
- So the MMB is up, but the scanner is not reachable from it at night.
- Most likely the scanner, or its host computer, has been switched off overnight since the evening of 12-07.
- **Fix:** ask the site whether the overnight shutdowns are intended. If they are, this is expected and not a collection fault.

### 5.3 NUL bytes in the monitor files: the scanner's write was interrupted on 12-08

`out/16`, `out/17`; only counts and timestamps were read.

- SME18368 has one run of NUL bytes in each of three monitor files:
  - `monitor_System_HumTechRoom.dat`: 125 bytes;
  - `monitor_System_TempTechRoom.dat`: 125 bytes;
  - `monitor_cryocompressor_time_status.dat`: 22 bytes.
- All three sit at the same device time, **2026-12-08 15:22:27**, right after a 23-min gap in the room files.
- Zero-filled bytes at the end of a file are what Windows leaves when the machine stops (or loses power) while writing. This is on the scanner side, not ours.
- Seven other systems have one old NUL run at line 9 of a file (2013–2025). SME20487 also has one dated 2025-04-04.
- MRI-0 §1.6 showed no NUL reached any table. Plan Q10 proposes stripping `\0` before logging and caching.
- **Fix:** none on the collection side.

### 5.4 Minor: MMB file permissions

- SME18368's 12 rsync errors in 7 days are all "send_files failed to open … Permission denied" (`out/20`): a file on the MMB that wasn't readable yet, while the MMB's own pull was writing it.
- The next run recovers each time.
- Also, its `host_logfiles` holds 7,732 files (RMMU files kept since 2026-04). The local copy step runs one rsync per file, ~7,700 per run.
- **Fix (low priority):** make sure the monthly `delete_rmmu.sh` cron runs on this MMB.

### 5.5 Where it belongs

Group E: MMB-fed and working. Its problems are a scanner-side clock setting and scanner availability. The collection path itself is fine.

## 6. Evidence and cheap rechecks

`~/philips_mri_evidence/mri1b/README.md` maps each query or listing to its output and finding. Three claims that are quick to recheck (line numbers count the header as line 1):

1. **SME18368's DST step.** `out/15_sme18368_clock.tsv` line 44 (2026-10-31 21:00: −38) and line 45 (2026-11-01 09:00: +22). The control SME15822 at line 25 is still −41.
2. **SME20487 never connects.** `out/06_collector_mri_by_system.tsv` lines 26–27: 336 attempts, 336 "max-retries exceeded".
3. **SME09713: the MMB was lost after the data stopped.** `out/22_mmb_stop_windows.tsv` lines 3–5: 0 rsync errors on 07-27 and 07-28, first timeout on 07-29 at 16:34. Line 6: all 48 fail on 07-30.

## 7. What was not done

- No MMB or scanner was contacted. So the cause inside groups B, C and D (tunnel or host? cron or credentials?) stays a hypothesis for the engineer to confirm.
- No record exists of who switched the group A systems off, or why.
- There are no run logs before 2026-07-01, so A2's switch-off reasons can't be read.

## 8. Addendum 2026-12-28: found by the file = DB multisets (plan §7.1)

These come from the round-2 integrity comparison (`~/philips_mri_evidence/mri1b/integrity2/`). Each is
pre-existing and is a collection or parser issue, not an insights issue.

| System | What | Owner |
|---|---|---|
| SME15802 | `logcurrent.log` content unchanged since 12-22 22:12; the collector only refreshes its mtime. Last logcurrent capture 12-23 | Collection engineer: is the MMB copy frozen again? |
| SME15802 | Monitor: 103,841 readings (06-15 … 11-04) are in its files but were never stored. Its MMB copy was frozen most of the year; when it resumed, the monitor pointer skipped the backlog (the pointer mechanism fixed going forward in round 1) | Data team: a one-off re-read, if the history is wanted |
| SME01403 | RMMU long / magnet: 538 / 671 keys missing (the stuck parser, fixed in round 1; recheck its catch-up after the deploy) | Data team |
| 7 systems | 2026-04-07 evening: 19 monitor readings missing, one per file in 18 files | Informational |
| SME01138, SME15811 | Monitor repeats and misses in July / June windows (773 / 9; 4 / 3) | Informational |
| (68 files) | Monitoring files on disk with no config row, so never read | Collection engineer: configure or ignore |
| SME15805 | `lt_boiloff` configured but missing on disk | Collection engineer |
