# Philips MRI: codes, templates and proposed mapping (MRI-2a, draft 2026-12-11)

Companion to `PLAN-PHILIPS-MRI-INSIGHTS.md` §2 item 2 and §4 (MRI-2a). **AGREED 2026-12-28 (Q11–Q25, the recommendation in each); the mapping MRI builds on. Nothing built yet.** Questions Q11–Q25 (§11) continue the plan's Q1–Q10. Generated read-only:
- **DB:** `log.philips_mri_logcurrent`, **6 sample days** of captures, one Wednesday per attached month (2026-07-15, 2026-08-12, 2026-09-16, 2026-10-14, 2026-11-11, 2026-12-09), each read as two 12-hour queries inside its own monthly partition. **67,710,016 rows** from **18 systems at 17 sites** (models: INGENIA 1.5T 7, PANORAMA 1T HFO 3, INTERA 1.5T 3, ACHIEVA 1.5T 3, INGENIA 3.0T 2). Systems per day: 07-15 16, 08-12 16, 09-16 16, 10-14 16, 11-11 16, 12-09 13. Rows by type: I 51,037,473 (75.4%), S 15,265,475 (22.5%), W 748,488 (1.1%), E 630,619 (0.9%), F 27,961 (0.0%).
- **Why samples:** the table holds about 1.53 G rows (280 M a month); every query here is bounded by a partition and 12 hours of captures (≤ 5 min each). The sample is a cross-section, not a total: counts are per 6 days, and a code that is rare or new can be missing. MRI-2 reads everything.
- **No dedupe needed:** logcurrent is ingested exactly (plan §1.3). RMMU / STT are content-deduped here (plan Q2).
- **Evidence, SQL, the draft classifier** (`mapping.js`, which becomes `insight/philips_mri/rules.js` once agreed), **the mask** (`mask.js`, with `test_mask.js`) and this generator: `~/philips_mri_evidence/mri2a/` (README is the index).

**How rows are classified** (`mapping.js`, pure, first match wins):
- **The key is the message, not the code** (Q11): `code_1` / `code_2` are the writing process id and thread id (§0). A row's key is `(subsystem, family)`: the family is the message's own `Module(Function):` prefix, the .NET namespace for `Oid = …; Tnm = …; <Namespace>:` lines, or the first words. The masked template is the finest key.
- **Error, Warning and Fatal rows** emit `pmr.error` / `pmr.warning` / `pmr.fatal`, dim = `<subsystem>|<family>` (Q12). A row that also feeds a named metric (hardware, coil, physiology, connectivity) emits that fact too.
- **Continuation rows** (a message wrapped over several lines; the next lines start with `>`) emit nothing: the head line counts (Q13). **DICOM dataset dumps** (SCU / ProcessingService write a DICOM header line by line, as E rows: tag, attribute, `{ value }`) emit nothing and are never read: they hold patient values (Q13).
- **The ignore list** (§6) emits nothing: chronic, constant lines (Q14). **VxWorks console echo** logged as E emits nothing (Q15).
- **Information and Status rows** emit a named fact only for the activity rules (§4: scans, recon, images, gradient thermal, prep); everything else is trace, counted only as daily per-subsystem I / S totals (plan Q6).
- **No PHI:** no rule emits text, an id or a name. Dims are fixed words or families from an allow-list (Q19).

**Masking** (`mask.js`, one function used everywhere, 9 tests, 9 pass, 0 fail (48 synthetic cases)): tabs and line ends → space; GUIDs → `<guid>`; `0x…` → `<hex>`; digit runs → `#`; e-mail, URLs, UNC and user paths, `DOMAIN\user`, IPv4 / IPv6 / MAC, DICOM UIDs, FQDNs → `<email>` `<url>` `<host>` `<user>` `<ip>` `<mac>` `<uid>`; then **a PHI cut**: from the first patient word (patient…, name, birth, DOB, accession, MRN, physician, operator, worklist, MPPS, description, institution, …; also CamelCase keys such as `…Name`) the rest of the message becomes `<text>`; quoted strings → `<q>`; keyed hosts / users / serials / AE titles; `^` names and honorific + name → `<name>`; hex ids, long tokens; then the first 120 characters. **Then a cross-site word guard:** in each sample day, any word seen at one site only becomes `<w>` (site names, host names, typed protocol or person names cannot survive it). In this document a template, family or subsystem is printed only if it was seen at **2+ sites** and holds no residual sensitive value.

**Columns:** *Rows* = rows in the 6 sample days. *Sys* = systems (of 18). *Sites* = sites (of 17). *Days* = sample days with the item (of 6).

## 0. The code key (plan Q4): what `code_1` / `code_2` are

**Answer: there is no code in `code_1` / `code_2`. They are the process id and the thread id of the program that wrote the line.** The cross-system key is the message's own prefix (the family).

| Evidence | Numbers | File |
|---|---|---|
| `code_1` is always a multiple of 4 (last hex digit 0 / 4 / 8 / c), like every Windows process id | 684,050 of 684,050 hex `code_1` values (6 h of captures, all 12 systems reporting on 12-10) | `out/01_code_shape.tsv` |
| `code_2` is a multiple of 4 on 78.5% of rows (Windows thread ids); the rest are small values `0000000N` (14.1%) or other odd values (7.4%), consistent with .NET managed thread ids | 537,195 / 96,433 / 50,422 rows | `out/01_code_shape.tsv` |
| One (system, subsystem) writes with one `code_1` at a time: 323 of 359 (system, subsystem) pairs had exactly one in 6 h | | `out/01_code_shape.tsv` |
| The id changes when the program restarts: of 137 (system, subsystem) pairs seen on 3 sample days (12-02, 12-05, 12-09, 2 h each), 117 had different ids; 99 never reused an id from another day | | `out/04_pid_stability.tsv` |
| A shared value is chance: 36 of 620 id values were seen on 2+ systems, and 103 values were used by 2+ subsystems | | `out/04_pid_stability.tsv` |

That is why MRI-0 saw every top `code_1/code_2` pair on one system only (plan §1.3).

**The stable key** is the message's own prefix, which `mapping.js` calls the *family*:
- `Module(Function):`: e.g. `ExamCardsUI(PlanSession)`, `MAOBJSY_M(get_resp_samples)`, `VXWORKS(CONSOLE)`, `SUSPEND_MONITOR(DUMP)`;
- for the .NET layer (`MRLog(data): Oid = #; Eid = #; Tnm = <thread>; <Namespace>: …`), the namespace, e.g. `net:Connectivity.Dicom.NativeModel.Network.DICOMFINDWORKLISTSCU`;
- otherwise `Class::`, `[#]` (RECON), `MSG <module>` (GYROVIEW), or the first words.

Across the 6 sample days, 1,013 (type, subsystem, family) keys carry the 442,324 E/W/F rows that count (dumps, continuation, console and ignored rows excluded). **553 keys are seen at 2+ sites and carry 87.2% of those rows.** The finer key, the masked template (5,634 under those keys), is at 2+ sites for 1,693 templates and 81.8% of rows: templates embed scan names, parameter values and site wording, so they make a drill-down, not a dim.

**Two software generations.** 8 systems (all INGENIA, `GantryHostService` present, `ScanSet ChangesState` lines) and 9 systems (INTERA, ACHIEVA, PANORAMA and one INGENIA: no `GantryHostService`) log partly different families; many families in §3 show "8 systems / 7 sites" for that reason (SME01404 and SME01405 share a site). SME09713 wrote only 5,118 rows in the 6 days. Q18.

## 1. Proposed v1 metrics (Q25) and what feeds them

| Metric | Group | Source (rule, §4) | Dim | Rows | Sys | Notes |
|---|---|---|---|---|---|---|
| `pmr.error` | severity | every E row not ignored / console / continuation | `<subsystem>|<family>` (allow-list, Q19) | 204,107 | 18 | Q12 |
| `pmr.warning` | severity | every W row not ignored / continuation | `<subsystem>|<family>` | 216,513 | 18 | Q12 |
| `pmr.fatal` | severity | every F row; spectrometer dumps count once (rule `mpex_suspended`; since review 2026-12-28 its severity follows the row type: all 272 are F rows) | `<subsystem>|<family>` | 21,704 | 15 | Q12, Q13; F rows come in dumps (§10) |
| `pmr.scan` | use | `scan_acq`: oc-scan-engine `SingleScan ChangesState from Measuring to AcqCompleted` | '' | 13,294 | 17 | one per acquired scan (Q16, §10) |
| `pmr.scan_aborted` | use | `scan_aborted`: `SingleScan ChangesState from … to AcqAborted / Aborted` | '' | 979 | 17 | Q16 |
| `pmr.image` | recon | `image_produced`: RECON `Image produced: <type>` | '' | 573,383 | 18 | images reconstructed; Q16 |
| `pmr.gradient_temp` | thermal | `grad_temp`: oc-scan-engine `hotspot max temps[n]: x deg …` | `hotspot` | 135,680 | 16 | value = the line's max °C; derive keeps daily max / p95 (Q17, §10) |
| `pmr.gradient_load` | thermal | `grad_load`: oc-scan-engine `max loads[n]: x% …` | `max` | 220,736 | 17 | value = the line's max %; Q17 |
| `pmr.spectrometer` | hardware | `mpex_suspended`, `vx_exception` | `task_suspended`, `exception` | 683 | 2 | spectrometer (VxWorks) task crash / exception; `exception` 411, `task_suspended` 272 |
| `pmr.hw` | hardware | `das_hw_error`, `fek_powered_down` | `das_hw_error`, `fek_powered_down` | 9,756 | 8 | Q24; `fek_powered_down` 8,920, `das_hw_error` 836 |
| `pmr.coil` | hardware | `receivers_not_warm` | `receivers_not_warmed_up` | 6,989 | 8 | Q24 |
| `pmr.physio` | hardware | `physio_battery` | `battery_low` | 1,312 | 4 | ECG / PPU module battery; Q24 |
| `pmr.connectivity` | connectivity | `dicom_worklist`, `dicom_export`, `dicom_other` (E / W rows only) | `worklist`, `dicom_export`, `dicom_other` | 89,666 | 15 | Q24; `dicom_export` 79,448, `worklist` 10,210, `dicom_other` 8 |
| `pmr.magnet_event` | magnet | RMMU `rmmu_magnet` events, content-deduped (§8) | event name (`FLD_ON`, `FLD_OFF`, `PR_HI`, …) | §8 | §8 | rare: none but the monthly He / power triple since July (Q22) |
| `pmr.magnet_selftest` | magnet | STT `log.stt_magnet` MMU self-tests, content-deduped (§8) | the test key (`MMU_pressure`, …; fixed list) | §8 | §8 | value 1 = Error; Passed counted for coverage (Q23) |

Plus the **daily I / S totals by subsystem** (plan Q6: aggregated in the extract, never stored per line).

## 2. Watch list (not in v1)

| Candidate | Source | Why not v1 / what it needs |
|---|---|---|
| `pmr.prep_ms` | SCANNER `PREPDUR: <step>: took # msec` (rule `prep_dur`, 192,984 rows, 8 systems) | only the newer software logs it; a per-step duration series, use case (slow prep = coil / shim trouble?) needs field service |
| `pmr.shim` | SCANNER `SetShims: <axis> x mT/m`, `read shim[n] = x (<axis>)` (rule `shim`, 328,686 rows) | shim currents per scan; normal bands are a field-service question |
| `pmr.scanset` | oc-scan-engine `ScanSet ChangesState from Running to AcqCompleted` (rule `scanset_acq`, 7,981 rows) | only the 8 newer systems log it (Q16, Q18) |
| `pmr.recon_job` | RECON `Recon output in db` (rule `recon_output`, 437,714 rows) | one per image on the newer systems, one per scan on the others (§10): not comparable |
| `pmr.exam` | Examcards `[ExamCard ##,Completed` (ExamCardBroker / ScanValidator) | the marker repeats per validation pass; which line is one exam needs field service |
| `pmr.table_move` | patsup `Tabletop position update` | table movements; a use detail, no finding planned |
| `pmr.boot` | VxWorks console echo (`LinkReset done`, `Found link`, `Link thread started`), MRBootstrap | spectrometer / host restarts per day; which single line marks a boot needs field service (Q15) |
| magnet lines in the scanner log | SCANNER `MAGNET(MEU)` (MEU command chatter) | Magnet Health owns the magnet series (plan Q1) |
| numeric error codes inside messages | e.g. GYROVIEW `Error Code{n}`, `hr=<hex>` | the digits are masked in this inventory; MRI-2 could read them as a dim for a few families once field service says which matter |

## 3. Error, Warning and Fatal families (`pmr.error` / `pmr.warning` / `pmr.fatal`, dim = subsystem|family)

1,013 (type, subsystem, family) keys carry 442,324 E/W/F rows that count (continuation, console and ignored rows excluded). **553 keys are seen at 2+ sites and carry 87.2% of those rows**; 50 keys on half the systems or more carry 24.3%. Listed: every key at 2+ sites with 20+ rows, by rows. `net:?` = a .NET line whose namespace the mask turned into `<host>` (safe side; it is a DICOM export / format conversion namespace). *Rows* = rows that count (in brackets: all rows of the key, where some are dumps, continuation or ignored). *Templates* = distinct masked templates under the key; the example is the commonest counted template.

| Type | Subsystem | Family | Rows | Templates | Sys | Sites | Days | Example template (masked) |
|---|---|---|---|---|---|---|---|---|
| E | `scu` | `net:?` | 42,494 | 16 | 13 | 12 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; <host>: DICOM : ExportConversion …` |
| W | `scu` | `net:?` | 37,200 | 4 | 4 | 4 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; <host>: DICOM : FormatConversion …` |
| E | `examcards` | `ExamCardsUI(ExamCardBrowserLogic)` | 31,022 | 29 | 8 | 7 | 6 | `ExamCardsUI(ExamCardBrowserLogic): Invalid call for GetDtoListFromProcessingInp…` |
| W | `examcards` | `Deleted channel` | 15,360 | 1 | 8 | 8 | 6 | `Deleted channel that has not been flushed yet` |
| E | `scu` | `net:Services.SystemController.Utilities.PROCESSBR…` | 12,707 | 7 | 9 | 9 | 6 | `Oid = #; Eid = #; Tnm = PMSTransferPerformer; Services.SystemController.Utiliti…` |
| W | `examcards` | `MRCodeTable(DicomCodeAccess)` | 11,129 | 254 | 8 | 7 | 6 | `MRCodeTable(DicomCodeAccess): Failed to translate {#}.ABDOMEN AND PELVIS` |
| W | `examcardseditor` | `MRCodeTable(DicomCodeAccess)` | 11,129 | 254 | 8 | 7 | 6 | `MRCodeTable(DicomCodeAccess): Failed to translate {#}.ABDOMEN AND PELVIS` |
| W | `examcards` | `ExamCards(UIStateController)` | 8,841 | 2 | 8 | 7 | 6 | `ExamCards(UIStateController): UpdateScanSetList : List validation failed. Reset…` |
| W | `examcards` | `ScanSet(SingleScan)` | 7,974 | 1746 | 16 | 15 | 6 | `ScanSet(SingleScan): [SingleScan ##,Completed,SURVEY,S#%,R#%,SN#,STN-#,RN(#,-#,…` |
| W | `examcards` | `SLI requested` | 7,941 | 1 | 2 | 2 | 5 | `SLI requested <text>` |
| E | `launchpad` | `CA_RPDI_NewExamDialog::` | 7,684 | 17 | 8 | 7 | 6 | `CA_RPDI_NewExamDialog::GetSelectedWorklistObject getLong A_RPDI_STUDY_SPATIAL_G…` |
| W | `scanner` | `RX:` | 7,032 | 6 | 8 | 7 | 6 | `RX: WARNING: Some connected receivers NOT WARMED UP` |
| E | `planscanpackage` | `ResourceManagerAccess(ResourceManagerAccess)` | 6,057 | 2 | 8 | 7 | 6 | `ResourceManagerAccess(ResourceManagerAccess): Exception in RegisterResources():…` |
| W | `ipmslogging` | `net:Public.Viewing.Toolkit.ConnectionState` | 6,057 | 3 | 8 | 7 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Public.Viewing.Toolkit.Connection…` |
| W | `scanner` | `AQ::` | 6,010 | 1 | 8 | 7 | 6 | `AQ::phnav_#_ set_reduced_samples ignored, No dur defined` |
| E | `examcards` | `Could not` | 5,952 | 6 | 12 | 11 | 6 | `Could not get parameter blobs for prescan coil parameters. No of blobs: #` |
| W | `examcards` | `Options(events)` | 5,576 (of 22,402) | 2 | 8 | 7 | 6 | (1 site, not shown) |
| W | `xrui` | `H_PCSW_RS#_write:` | 5,566 | 9 | 8 | 7 | 6 | `H_PCSW_RS#_write: Command ignored! Writing while FEK is powered down: S#,fe` |
| E | `examcards` | `ExamCardsUI(PlanSession)` | 5,428 | 1 | 8 | 7 | 6 | `ExamCardsUI(PlanSession): PlanSession not Started...! - Scheduled scan is NULL …` |
| W | `launchpad` | `CA_RPDI_NewExamDialog::` | 5,392 | 8 | 8 | 7 | 6 | `CA_RPDI_NewExamDialog::FillExamFromTemplate IPMSString pointer is NULL` |
| W | `gyroview` | `CA_RPDI_NewExamDialog::` | 5,217 | 11 | 9 | 9 | 6 | `CA_RPDI_NewExamDialog::FillExamFromTemplate IPMSString pointer is NULL` |
| W | `scanner` | `RG:` | 4,709 | 1 | 8 | 7 | 6 | `RG: pack: #, locs: #` |
| W | `gyroview` | `DBDMI warning` | 4,120 | 1 | 9 | 9 | 6 | `DBDMI warning:: DBDMI_lock_series() failed, Gyroview tries to set a shared-read…` |
| W | `gyroview` | `CDMI_Series_Id` | 4,120 | 1 | 9 | 9 | 6 | `CDMI_Series_Id : lockObject : Failed in locking the given series object.` |
| W | `gyroview` | `CPMSDataRepositoryConnection` | 4,120 | 1 | 9 | 9 | 6 | `CPMSDataRepositoryConnection : versionReadLock : Failed : Object with the given…` |
| W | `xrui` | `Response received` | 3,354 | 19 | 8 | 7 | 6 | `Response received while FEK is powered down: msg[#]: s#,#` |
| W | `oc-scan-engine` | `Deleted channel` | 3,284 | 1 | 8 | 8 | 6 | `Deleted channel that has not been flushed yet` |
| E | `processingservice` | `net:Services.SystemController.Utilities.PROCESSBR…` | 3,219 | 4 | 9 | 9 | 6 | `Oid = #; Eid = #; Tnm = Performer; Services.SystemController.Utilities.PROCESSB…` |
| W | `scanner` | `AXMX(log)` | 3,110 | 2 | 6 | 5 | 6 | `AXMX(log): RF Door is now Closed` |
| E | `gyroview` | `net:Connectivity.Dicom.NativeModel.Network.DICOMF…` | 2,958 | 1 | 5 | 5 | 6 | `Oid = #; Eid = #; Tnm = main; Connectivity.Dicom.NativeModel.Network.DICOMFINDW…` |
| E | `w#wp` | `XMLSerialization(XMLReaderWriter)` | 2,597 | 3 | 2 | 2 | 6 | `XMLSerialization(XMLReaderWriter): Writing xml : G:\site\DataExportConfiguratio…` |
| W | `oc-scan-engine` | `ScanJobPositioner:` | 2,488 | 3 | 8 | 7 | 6 | `ScanJobPositioner: HandleEvent(EventMoveStopped): m_autoRepositioning = #,Patsu…` |
| E | `examcards` | `PDF Invalid` | 2,402 | 1 | 8 | 7 | 6 | `PDF Invalid client input: scandefinition_in.dyn_nr_scans = #` |
| E | `scu` | `<other>` | 2,275 (of 239,660) | 36 | 8 | 7 | 6 | (1 site, not shown) |
| E | `examcards` | `Logical()` | 2,270 | 1 | 2 | 2 | 6 | `Logical(): LogicalName <text>` |
| W | `examcards` | `Geometry(List)` | 2,115 | 1 | 10 | 9 | 6 | `Geometry(List): Dispose() not called for GeometryList ref #` |
| W | `ipmslogging` | `net:Services.SystemController.Configuration.CONFI…` | 2,008 | 1 | 8 | 7 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Services.SystemController.Configu…` |
| W | `scu` | `net:Connectivity.Dicom.Access.UNKNOWN` | 1,838 | 1 | 2 | 2 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Connectivity.Dicom.Access.UNKNOWN…` |
| E | `examcards` | `DefsnPDF(Timing)` | 1,744 | 2 | 8 | 7 | 6 | `DefsnPDF(Timing): ValidateStateless CPU Time Measurement Failed` |
| W | `gantryhostservice` | `Psa(PhysiologyDataManager)` | 1,626 | 2 | 4 | 3 | 6 | `Psa(PhysiologyDataManager): ECG/PPU Module battery state is low.` |
| W | `launchpad` | `Launchpad(SelectionTool)` | 1,499 | 2 | 8 | 7 | 6 | `Launchpad(SelectionTool): Exam start time is not in the expected format` |
| E | `stt` | `Enum tag` | 1,362 | 1 | 8 | 8 | 6 | `Enum tag value name <text>` |
| W | `autoview` | `net:Services.SystemController.Configuration.CONFI…` | 1,348 | 1 | 8 | 7 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Services.SystemController.Configu…` |
| E | `dbcleanupserver` | `<other>` | 1,277 | 2 | 5 | 5 | 6 | `(DBCleanupEngine) Could not delete un-referenced file D:\mrsybase\bulk\patientd…` |
| E | `gyroview` | `net:Services.SystemController.Utilities.PROCESSBR…` | 1,230 | 2 | 9 | 9 | 6 | `Oid = #; Eid = #; Tnm = main; Services.SystemController.Utilities.PROCESSBROKER…` |
| W | `systemui` | `net:Public.Viewing.Toolkit.ConnectionState` | 1,212 | 2 | 7 | 6 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Public.Viewing.Toolkit.Connection…` |
| E | `gyroview` | `check_code:` | 1,114 | 1 | 9 | 9 | 6 | `check_code: Failed to obtain Modify interface for code dataobject.` |
| W | `q_phdis` | `Battery state` | 1,085 | 2 | 4 | 3 | 6 | `Battery state OK.` |
| W | `systemui` | `PictorialIndex(PictorialIndex)` | 1,077 | 2 | 8 | 8 | 6 | `PictorialIndex(PictorialIndex): repAccessor cannot be disconnected because it i…` |
| W | `examcards` | `Failed to` | 1,065 | 1 | 16 | 15 | 6 | `Failed to get MPPSNode` |
| W | `xrui` | `Invalid message` | 1,055 | 15 | 8 | 7 | 6 | `Invalid message received from FEK - msg[#]: ?,#U` |
| W | `gyroview` | `CDMI_Exam` | 1,036 | 1 | 9 | 9 | 6 | `CDMI_Exam : getSeries : No Series Object is present for this Exam` |
| E | `examcards` | `SmartScan(SmartSpineGeometry)` | 1,029 | 13 | 4 | 3 | 6 | `SmartScan(SmartSpineGeometry): Derived empty vertebra ranges for scan with smar…` |
| E | `scanner` | `DAS(Device)` | 1,008 | 31 | 6 | 5 | 6 | `DAS(Device): wBTUDevice.No valid communication within the last # seconds. Is (c…` |
| W | `examcards` | `PMED(ParameterEditor)` | 979 | 1 | 15 | 14 | 6 | `PMED(ParameterEditor): Sending NewConflict` |
| W | `a_adui` | `CA_ADJC_JobComponent:` | 940 | 2 | 14 | 13 | 6 | `CA_ADJC_JobComponent: A_ADJC_getPresentationStates: No presentation state assoc…` |
| W | `examcards` | `MPGEO_max_allowed_table_offset:` | 919 | 2 | 5 | 4 | 4 | `MPGEO_max_allowed_table_offset: clipped to range [#.#,#.#] optmal changed #.# mm` |
| W | `scu` | `net:Connectivity.Dicom.Performer.IMAGETRANSFER` | 899 | 2 | 3 | 3 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Connectivity.Dicom.Performer.IMAG…` |
| E | `examcards` | `net:Viewing.Viewers.PiimViewer.CleanUp` | 894 | 1 | 4 | 3 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Viewing.Viewers.PiimViewer.CleanU…` |
| E | `processingservice` | `will search` | 881 | 2 | 3 | 3 | 4 | `will search for <w>'s in <q>` |
| W | `examcards` | `CDMI_Exam` | 870 | 1 | 9 | 9 | 6 | `CDMI_Exam : getSeries : No Series Object is present for this Exam` |
| E | `scu` | `ew an` | 852 | 2 | 2 | 2 | 5 | `ew an <w>>` |
| E | `scu` | `net:Connectivity.Dicom.Access.UNKNOWN` | 828 | 2 | 2 | 2 | 6 | `Oid = #; Eid = #; Tnm = ArchiveNetworkPerformer; Connectivity.Dicom.Access.UNKN…` |
| W | `scanner` | `Q_CM_DigitalDeviceReconstructor(General)` | 824 | 1 | 8 | 7 | 6 | `Q_CM_DigitalDeviceReconstructor(General): Default RXE # NC used for seqNr: # us…` |
| E | `scu` | `net:Connectivity.Dicom.Performer.IMAGETRANSFER` | 823 | 1 | 4 | 4 | 6 | `Oid = #; Eid = #; Tnm = ArchiveNetworkPerformer; Connectivity.Dicom.Performer.I…` |
| W | `systemui` | `net:Applications.Framework.Component` | 805 | 2 | 7 | 6 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Applications.Framework.Component …` |
| E | `<w>` | `<other>` | 789 (of 939) | 119 | 6 | 6 | 6 | `<w>::<w> : Empty dimension <w> for parameter = <w> <text>` |
| E | `oc-scan-engine` | `Waiting for` | 766 | 2 | 2 | 2 | 6 | `Waiting for Reconjob Completion took longer than # seconds; disconnecting recon…` |
| W | `examcards` | `Geometry(Scan)` | 702 | 1 | 7 | 6 | 6 | `Geometry(Scan): Dispose() not called for ScanGeometry name <text>` |
| E | `autoview` | `ExceptionHandling(MessagePumpMonitor)` | 680 | 5 | 8 | 7 | 6 | `ExceptionHandling(MessagePumpMonitor): changing state from Initializing to Runn…` |
| E | `planscanpackage` | `ExceptionHandling(MessagePumpMonitor)` | 673 | 1 | 8 | 7 | 6 | `ExceptionHandling(MessagePumpMonitor): changing state from Initializing to Runn…` |
| W | `launchpad` | `IDataQuery` | 657 | 1 | 8 | 7 | 6 | `IDataQuery : setSortAttributes : Failed` |
| E | `stt` | `MACOIL:` | 648 | 3 | 2 | 2 | 6 | `MACOIL: error object COIL::TEST#_RI Errors in Coil Archive` |
| E | `patsup` | `Status failure` | 639 | 2 | 2 | 2 | 2 | (1 site, not shown) |
| W | `stt` | `GGSYSTEM_get_text(tag:XNTPUA#, ...)` | 622 | 1 | 8 | 7 | 6 | `GGSYSTEM_get_text(tag:XNTPUA#, ...) failed` |
| E | `launchpad` | `CA_RPDI_DataObject::` | 618 | 1 | 8 | 7 | 6 | `CA_RPDI_DataObject::CreateCompositeExaminationThe dataobject is NULL` |
| E | `oc-scan-engine` | `Aborting ScanSet` | 615 | 1 | 17 | 16 | 6 | `Aborting ScanSet ID: #` |
| W | `pfserver` | `p_prfr_pfserver_administrator(general)` | 612 | 5 | 8 | 7 | 6 | `p_prfr_pfserver_administrator(general): Process # requested <text>` |
| W | `systemui` | `UIRM(Help)` | 610 | 4 | 10 | 9 | 6 | `UIRM(Help): ContextHelpManager.RegisterControl:` |
| E | `psaservice` | `Code` | 610 | 1 | 3 | 3 | 6 | `Code = <q>` |
| E | `psaservice` | `Desc` | 610 | 1 | 3 | 3 | 6 | `Desc = <q>` |
| E | `psaservice` | `Detail` | 610 | 1 | 3 | 3 | 6 | `Detail = <q><ip>:#<q>` |
| E | `psaservice` | `IpTransport::` | 610 | 1 | 3 | 3 | 6 | `IpTransport::Connect(): connect failed; errno=#.` |
| E | `psaservice` | `OCM Exception` | 610 | 1 | 3 | 3 | 6 | `OCM Exception:` |
| E | `psaservice` | `SslTransport::` | 610 | 1 | 3 | 3 | 6 | `SslTransport::Connect() failed, could not connect underlying transport` |
| W | `psaservice` | `OCM::` | 610 | 1 | 3 | 3 | 6 | `OCM:: SendReceive status:` |
| W | `psaservice` | `Operation` | 610 | 1 | 3 | 3 | 6 | `Operation = <q>` |
| W | `psaservice` | `Service` | 610 | 1 | 3 | 3 | 6 | `Service = <q>` |
| W | `psaservice` | `Status` | 610 | 1 | 3 | 3 | 6 | `Status = <q>` |
| E | `scanner` | `<other>` | 605 | 60 | 16 | 15 | 6 | `<w>(<w>): Cannot open serial device COM#, (#) Access is denied.` |
| W | `gyroview` | `IDataQuery` | 585 | 1 | 9 | 9 | 6 | `IDataQuery : setSortAttributes : Failed` |
| W | `a_adui` | `CA_COMPPersistentDataObject` | 574 | 5 | 8 | 8 | 6 | `CA_COMPPersistentDataObject : getROID : Failed in getting the ROID, HRESULT = #` |
| E | `dataexportservice` | `<other>` | 546 | 2 | 2 | 2 | 6 | (1 site, not shown) |
| W | `launchpad` | `PateintStatusArea(PhysiologyDataManager)` | 542 | 2 | 4 | 3 | 6 | `PateintStatusArea(PhysiologyDataManager): ECG/PPU Module battery state is low.` |
| E | `scanner` | `AEMXMN(log)` | 536 | 11 | 16 | 15 | 6 | `AEMXMN(log): #:#:#.#::mpex_main: Unhandled exception:BDPF:# Process ABORT msg r…` |
| W | `stt` | `MACOIL:` | 531 | 1 | 7 | 6 | 6 | `MACOIL: cannot find coil_fixed.dat; file find status = #` |
| W | `recon` | `[#]` | 529 | 7 | 2 | 2 | 5 | (1 site, not shown) |
| E | `scu` | `xception` | 498 | 1 | 2 | 2 | 6 | `xception.` |
| E | `a_adui` | `CA_ADJC_JobComponent::` | 486 | 2 | 6 | 6 | 6 | `CA_ADJC_JobComponent::A_ADJC_Delete) : Cannot get A_ADJC_EXAM_STATUS from Exam …` |
| E | `systemui` | `<other>` | 468 | 23 | 6 | 6 | 6 | `<w>` |
| W | `pfserver` | `p_prfr_pfserver_client_data_acce()` | 464 | 19 | 8 | 7 | 6 | `p_prfr_pfserver_client_data_acce(): > alias it started!` |
| E | `scu` | `at` | 419 | 22 | 7 | 6 | 5 | `MRLog(data): at <w>(<w>` |
| W | `launchpad` | `CA_COMPPersistentDataObject` | 402 | 3 | 5 | 4 | 6 | `CA_COMPPersistentDataObject : getDataObjectReadAccess : Attribute with the give…` |
| W | `examcards` | `ExamCards(CoilsObserver)` | 400 | 1 | 8 | 7 | 6 | `ExamCards(CoilsObserver): Unknown filter tag received.` |
| W | `scanner` | `PhysiologyDriver(Log)` | 397 | 4 | 12 | 11 | 6 | `PhysiologyDriver(Log): Retrieving new samples suspended.` |
| E | `scanner` | `OSIOSOC:` | 377 | 2 | 15 | 14 | 6 | `OSIOSOC: WSARecv() returned OK with length # while expecting #` |
| E | `examcards` | `write_data_received_from_LME_to_SGD_object enter` | 376 | 1 | 4 | 3 | 6 | `write_data_received_from_LME_to_SGD_object enter` |
| E | `recon` | `<other>` | 375 | 5 | 16 | 15 | 6 | `[---] OSIOSOC: WSARecv() returned OK with length # while expecting #` |
| W | `examcards` | `UGTXT:` | 366 | 27 | 8 | 7 | 6 | `UGTXT: key Please move table top to the outmost horizontal position in order to…` |
| W | `stt` | `GGSYSTEM_get_text(tag:XNTREF#, ...)` | 359 | 1 | 8 | 7 | 6 | `GGSYSTEM_get_text(tag:XNTREF#, ...) failed` |
| W | `philips.pmsmr.patientadministra` | `ReconDBProxy(ReconDBProxy)` | 347 | 1 | 7 | 6 | 6 | `ReconDBProxy(ReconDBProxy): GetImageObjectFromCache: Not able to find the image…` |
| W | `patcom` | `PATCOM:` | 336 | 5 | 8 | 8 | 6 | `PATCOM: Invalid message received from FEK - msg[#]: ?,<hex>` |
| E | `ipmslogging` | `at Philips` | 335 | 16 | 6 | 5 | 5 | `MRLog(data): at Philips.PmsMip.Private.Database.Modality.DataRepository.DbDataR…` |
| W | `datamonitoringviewer` | `DMV(Track)` | 332 | 2 | 11 | 10 | 6 | `DMV(Track): Track.EncapsulatedStreamedTrack(): Invalid newSignals.Length #` |
| F | `recon` | `[#]` | 324 | 119 | 2 | 2 | 3 | `[ #] reconstruction client disconnected during active job` |
| W | `stt` | `GGSYSTEM_get_text(tag:XNICRC_#, ...)` | 323 | 1 | 8 | 7 | 6 | `GGSYSTEM_get_text(tag:XNICRC_#, ...) failed` |
| W | `stt` | `GGSYSTEM_get_text(tag:XNTAEC#, ...)` | 323 | 1 | 8 | 7 | 6 | `GGSYSTEM_get_text(tag:XNTAEC#, ...) failed` |
| W | `stt` | `PARSFramework(ParameterGroup)` | 311 | 2 | 8 | 7 | 6 | `PARSFramework(ParameterGroup): Duplicated Parameter(RC_ad_hoc_int_array) in bra…` |
| W | `systemui` | `UIBackbone(View)` | 311 | 6 | 9 | 8 | 6 | `UIBackbone(View): Default implementation of OnSuspending called` |
| F | `postprocinfraservice` | `net:Base.Utilities.assemblyLoadTrace` | 294 | 12 | 5 | 4 | 3 | `MRLog(data): Oid = #; Eid = #; Tnm = @<ip>; Base.Utilities.assemblyLoadTrace: F…` |
| E | `scanner` | `Q_DS_ControllerDynamicRX(log)` | 288 | 3 | 5 | 4 | 6 | `Q_DS_ControllerDynamicRX(log): Handling <w> attention : Unknown attention source` |
| W | `healthviewercmd` | `Healthviewer(HealthViewerForm)` | 284 | 1 | 6 | 5 | 6 | `Healthviewer(HealthViewerForm): File: <q> could not be found. No information to…` |
| W | `permproc` | `permproc(general)` | 284 | 8 | 15 | 14 | 6 | `permproc(general): the <q> development tool has attached alias: psa` |
| W | `oc-scan-engine` | `Received invalid` | 280 | 1 | 5 | 5 | 6 | `Received invalid reference position [#.#, #.#]` |
| W | `a_adui` | `CA_ADUI_AdminConfiguration::` | 273 | 3 | 16 | 15 | 6 | `CA_ADUI_AdminConfiguration::StoreRepIDs() failed in getAttributeValue()` |
| F | `scanner` | `SUSPEND_MONITOR(DUMP)` | 272 (of 2,201) | 14 | 2 | 2 | 1 | `SUSPEND_MONITOR(DUMP): ========== Task MPEX (<hex>) is suspended, stack dump is…` |
| W | `stt` | `GGSYSTEM_get_text(tag:XNTREF# , ...)` | 263 | 1 | 7 | 6 | 6 | `GGSYSTEM_get_text(tag:XNTREF# , ...) failed` |
| E | `scanner` | `p_logserver_client_init(Dumping)` | 259 | 1 | 14 | 13 | 6 | `p_logserver_client_init(Dumping): Dump stream flushed in file:G:\log\cdas_#_#_d…` |
| W | `systemui` | `UIBackbone(Workspot)` | 258 | 1 | 14 | 13 | 6 | `UIBackbone(Workspot): Skipping base.WndProc() call as base has been disposed.` |
| E | `interactiveviewer` | `<other>` | 256 | 8 | 2 | 2 | 2 | `<w>::<w>() class: <w>` |
| E | `scu` | `Exception:` | 253 | 15 | 8 | 8 | 6 | `Exception: [<w>] : {Filtered, may <w> ePHI or patient <text>` |
| W | `datamonitoringviewer` | `PE(<id>)` | 251 | 2 | 14 | 13 | 6 | `PE(<id>): <id>(): # tracks in interactive <hex> frame detected. Taking #nd trac…` |
| W | `oc-scan-engine` | `AEROOM(Current)` | 248 | 4 | 2 | 2 | 6 | `AEROOM(Current): Indeterminate current tech room humidity` |
| E | `interactiveviewer` | `OSIOSOC:` | 232 | 1 | 5 | 4 | 6 | `OSIOSOC: WSARecv() returned OK with length # while expecting #` |
| E | `systemui` | `net:Services.SystemController.Utilities.PROCESSBR…` | 231 | 2 | 8 | 8 | 6 | `Oid = #; Eid = #; Tnm = Main; Services.SystemController.Utilities.PROCESSBROKER…` |
| E | `examcards` | `UIBackBone(PackageDetails)` | 220 | 1 | 8 | 7 | 6 | `UIBackBone(PackageDetails): Package Assembly/Class name <text>` |
| E | `ipmslogging` | `at System` | 210 | 11 | 6 | 5 | 5 | `MRLog(data): at System.Windows.Forms.UnsafeNativeMethods.DispatchMessageW(Syste…` |
| E | `scanner` | `Q_SCANACT(LOG)` | 207 | 9 | 9 | 9 | 6 | `Q_SCANACT(LOG): Timeout receiving messages. No messages received during #.# sec…` |
| E | `examcards` | `SS_AspGetMPR asp_get_plan` | 204 | 1 | 4 | 3 | 6 | `SS_AspGetMPR asp_get_plan` |
| E | `systemui` | `net:Public.Services.Foundation.Access.Creation` | 203 | 1 | 7 | 6 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Public.Services.Foundation.Access…` |
| E | `processingservice` | `n` | 202 | 1 | 2 | 2 | 6 | `n.` |
| W | `examcards` | `SmartScan(SmartPlanEngine)` | 201 | 1 | 4 | 3 | 6 | `SmartScan(SmartPlanEngine): RemoveECSubscriptions(): smartScout list not empty!` |
| E | `systemui` | `net:Applications.Utilities.Component` | 199 | 1 | 7 | 6 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Applications.Utilities.Component …` |
| W | `systemui` | `net:Applications.Framework.Task` | 199 | 1 | 7 | 6 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Applications.Framework.Task Contr…` |
| F | `processingservice` | `<other>` | 190 (of 1,785) | 182 | 3 | 3 | 4 | `=======<w> OF <w> ON <w> EXIT=========` |
| W | `pfserver` | `Connection(General)` | 190 | 2 | 7 | 6 | 6 | `Connection(General): Failed to write # bytes, error code: #` |
| W | `oc-scan-engine` | `Magnet(Status_Rmmu)` | 186 | 7 | 4 | 3 | 5 | `Magnet(Status_Rmmu): Battery state indeterminate` |
| E | `examcards` | `ReconPDF(Timing)` | 183 | 1 | 8 | 7 | 6 | `ReconPDF(Timing): ValidateStateless CPU Time Measurement Failed` |
| W | `scanner` | `DAS:` | 180 | 1 | 7 | 7 | 6 | `DAS: DAS response queue # not empty when cleared` |
| E | `examcards` | `net:Services.SystemController.Utilities.PROCESSBR…` | 177 | 2 | 8 | 8 | 6 | `Oid = #; Eid = #; Tnm = Main; Services.SystemController.Utilities.PROCESSBROKER…` |
| E | `launchpad` | `UIBackBone(PackageDetails)` | 176 | 1 | 8 | 7 | 6 | `UIBackBone(PackageDetails): Package Assembly/Class name <text>` |
| W | `gyroview` | `CA_COMPPersistentDataObject` | 176 | 5 | 6 | 6 | 6 | `CA_COMPPersistentDataObject : getDataObjectReadAccess : Attribute with the give…` |
| E | `patsup` | `OSIOSOC:` | 175 | 3 | 8 | 8 | 6 | `OSIOSOC: WSARecv() returned OK with length # while expecting #` |
| W | `systemui` | `CDMI_Exam` | 174 | 1 | 6 | 6 | 6 | `CDMI_Exam : getSeries : No Series Object is present for this Exam` |
| E | `patcom` | `OSIOSOC:` | 173 | 1 | 7 | 7 | 6 | `OSIOSOC: WSARecv() returned OK with length # while expecting #` |
| E | `launchpad` | `Launchpad(CSC)` | 172 | 2 | 8 | 7 | 6 | `Launchpad(CSC):` |
| E | `scanner` | `Q_SCANDASIO(LOG)` | 170 | 7 | 8 | 7 | 6 | `Q_SCANDASIO(LOG): start_receive_msg_cb: Unknown exception caught` |
| E | `p_qmui` | `<other>` | 168 | 7 | 11 | 10 | 6 | `...CoCreateInstance failed for APPWRAPPER_CONNECT_OBJECT.` |
| E | `patsup` | `<other>` | 166 | 51 | 9 | 8 | 6 | `<STATIST <w>(devstats): /PATSUP/Diamond_Controller:Error reported by the device…` |
| E | `examcards` | `ExamCards(ScanValidator)` | 164 | 10 | 8 | 7 | 6 | `ExamCards(ScanValidator): SingleScan with ScanID # not found in the examcard .` |
| E | `scu` | `net:Base.Job.Queue.job` | 162 | 12 | 3 | 3 | 2 | (1 site, not shown) |
| E | `ipmslogging` | `net:Services.SystemController.Utilities.PROCESSBR…` | 161 | 1 | 10 | 10 | 6 | `Oid = #; Eid = #; Tnm = (null); Services.SystemController.Utilities.PROCESSBROK…` |
| E | `scu` | `at Philips` | 161 | 26 | 7 | 6 | 4 | `MRLog(data): at Philips.PmsMip.Private.Base.Utilities.Threading.ThreadUtil+Thre…` |
| E | `scanner` | `AXMX(log)` | 155 | 22 | 11 | 10 | 6 | `AXMX(log): #:#:#.#::AXMX_recon_ready_for_scan: received in wrong state#` |
| E | `psaservice` | `A#BuXmlParse` | 153 | 1 | 3 | 3 | 6 | `A#BuXmlParse - Got junkAfterDocElement` |
| E | `psaservice` | `uXmlParser::` | 153 | 1 | 3 | 3 | 6 | `uXmlParser::Parse parse error on # bytes` |
| E | `sessioncontroller` | `SessionController(SessionController)` | 152 | 2 | 7 | 6 | 6 | `SessionController(SessionController): Access is denied exception while killing …` |
| E | `psacontrol` | `P_QST_MAIN()` | 152 | 2 | 3 | 3 | 6 | `P_QST_MAIN(): Philips Service Agent stopped unexpectedly. Attempt restarting.` |
| E | `psaservice` | `<other>` | 152 | 1 | 3 | 3 | 6 | `(empty)` |
| E | `psaservice` | `OCM::` | 152 | 1 | 3 | 3 | 6 | `OCM::SubmitBlocking Unable to send/receive message (blocking) or exception retu…` |
| E | `psaservice` | `qsaMain.exe:` | 152 | 1 | 3 | 3 | 6 | `qsaMain.exe: Unable to register assets.` |
| E | `psaservice` | `ServiceAgent::` | 152 | 1 | 3 | 3 | 6 | `ServiceAgent::RegisterAssets Unable to auto-reg service agent.` |
| E | `psaservice` | `VirtualAsset::` | 152 | 1 | 3 | 3 | 6 | `VirtualAsset::AutoRegister Non SECURITY_MISSING_CREDENTIAL error on get profile…` |
| E | `datmonsaver` | `Received frame` | 150 | 1 | 10 | 9 | 6 | `Received frame with new file name <text>` |
| W | `w#wp` | `PHIFiltering(PHIFiltering)` | 149 | 6 | 2 | 2 | 6 | `PHIFiltering(PHIFiltering): PHI patterns found and replaced in file: G:\temp\MR…` |
| W | `oc-scan-engine` | `Magnet(Status)` | 145 | 4 | 6 | 6 | 5 | `Magnet(Status): Battery state indeterminate` |
| E | `oc-scan-engine` | `Examination room` | 144 | 3 | 2 | 2 | 6 | `Examination room humidity too LOW (#%)` |
| E | `recon` | `[#]` | 142 | 7 | 3 | 3 | 4 | (1 site, not shown) |
| E | `examcardseditor` | `ECModel(ExamCard)` | 130 | 1 | 8 | 7 | 6 | `ECModel(ExamCard): CollectionChanged is not implemented` |
| W | `launchpad` | `UGTXT:` | 127 | 5 | 8 | 7 | 6 | `UGTXT: key Multiple PPU modules detected. Please make sure that only one of the…` |
| E | `p_qmui` | `RegOpenKeyEx` | 124 | 1 | 8 | 7 | 6 | `RegOpenKeyEx (root_key) failed` |
| E | `p_qmui` | `Performer not` | 124 | 1 | 8 | 7 | 6 | `Performer not found, with command: QMUI_JOBSTATUS` |
| E | `mrscheduler` | `<other>` | 123 | 1 | 7 | 6 | 4 | `#-#-# #:#:#.#` |
| E | `scu` | `net:Base.Job.Performer.performer` | 122 | 12 | 7 | 7 | 6 | `Oid = #; Eid = #; Tnm = PMSTransferPerformer; Base.Job.Performer.performer: PMS…` |
| E | `gyroview` | `Exception:` | 120 | 2 | 8 | 8 | 6 | `Exception: [FailException] :Host specified with hostname <q> and IPAddress <q> …` |
| W | `stt` | `STTServiceUILauncherProxy(Q_TT_SttServiceUILaunch…` | 118 | 1 | 5 | 4 | 6 | `STTServiceUILauncherProxy(Q_TT_SttServiceUILauncherProxy): Q_TT_SttServiceUILau…` |
| W | `p_qmui` | `Queue callback` | 118 | 2 | 8 | 8 | 6 | `Queue callback received (MIP_queue). Queues left (including this one): #` |
| E | `launchpad` | `LaunchpadUI(AppMenuProxy)` | 115 | 24 | 4 | 4 | 4 | `LaunchpadUI(AppMenuProxy):` |
| E | `scu` | `at System` | 114 | 4 | 7 | 6 | 4 | `MRLog(data): at System.Threading.ExecutionContext.Run(System.Threading.Executio…` |
| E | `mrbootstrap` | `<other>` | 113 | 25 | 6 | 6 | 6 | `<w>(desktop=<q>) failed: (#) The requested <text>` |
| E | `w#wp` | `<other>` | 110 | 1 | 2 | 2 | 3 | `<w>(<w>): Invalid section (# supplied` |
| E | `dataexportservice` | `DeviceRegistrationToolkit(DeviceRegistrationToolk…` | 109 | 2 | 2 | 2 | 1 | (1 site, not shown) |
| E | `stt` | `Magnet shimming` | 108 | 1 | 2 | 2 | 6 | `Magnet shimming MSL-data has not been read.` |
| F | `examcards` | `net:Base.Utilities.assemblyLoadTrace` | 106 | 4 | 6 | 5 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Base.Utilities.assemblyLoadTrace:…` |
| E | `p_vtem` | `Event` | 106 | 1 | 8 | 8 | 6 | `Event (P_VTEM_#(FFFFFFFF)_#(FFFFFFFE)) still present` |
| E | `examcards` | `Enum tag` | 104 | 1 | 7 | 7 | 6 | `Enum tag value name <text>` |
| E | `oc-scan-engine` | `Enum tag` | 104 | 1 | 7 | 7 | 6 | `Enum tag value name <text>` |
| W | `p_qmui` | `The UI` | 103 | 2 | 16 | 15 | 6 | `The UI will not display hardcopy queues.` |
| E | `ipmslogging` | `Roid:` | 102 | 1 | 6 | 5 | 5 | `MRLog(data): Roid: examcards_win_cs.exe` |
| W | `scannerstateserver` | `Connection(General)` | 100 | 3 | 8 | 7 | 6 | `Connection(General): Failed to write # bytes, error code: #` |
| E | `examcards` | `SmartScan(<w>)` | 100 | 4 | 3 | 3 | 3 | (1 site, not shown) |
| W | `<w>` | `net:Services.SystemController.Configuration.CONFI…` | 98 | 1 | 5 | 5 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Services.SystemController.Configu…` |
| W | `examcards` | `Geometry(Named)` | 96 | 3 | 8 | 7 | 6 | `Geometry(Named): Dispose() not called for NamedGeometry name <text>` |
| E | `remoteaccesslotsto` | `LOTS(RDPClientProxy)` | 94 | 1 | 8 | 7 | 6 | `LOTS(RDPClientProxy): RDPClientProxy::OnCommandExecutionCompletion Registry Upd…` |
| W | `scanner` | `Q_CM_DigitalDevice(General)` | 94 | 7 | 5 | 5 | 6 | `Q_CM_DigitalDevice(General): No parent module found for GPA pin BackPlane[#].PC…` |
| W | `examcards` | `Ipc(IpcAdmin)` | 94 | 7 | 13 | 12 | 6 | `Ipc(IpcAdmin): ScanEngine connection: Execution took #.#` |
| F | `examcardseditor` | `net:Base.Utilities.assemblyLoadTrace` | 93 | 3 | 6 | 5 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Base.Utilities.assemblyLoadTrace:…` |
| E | `oc-scan-engine` | `Technical room` | 93 | 2 | 4 | 4 | 6 | `Technical room temperature too LOW (#.# C)` |
| E | `interactiveviewer` | `Event` | 92 | 2 | 15 | 14 | 6 | `Event (interactiveviewer_#(FFFFFFFF)_#(FFFFFFFE)) still present` |
| E | `p_qmui` | `Event` | 92 | 2 | 15 | 14 | 6 | `Event (P_QMUI_#(FFFFFFFF)_#(FFFFFFFE)) still present` |
| E | `q_nadis` | `Event` | 92 | 2 | 15 | 14 | 6 | `Event (Q_NADIS_#(FFFFFFFF)_#(FFFFFFFE)) still present` |
| E | `q_phdis` | `Event` | 92 | 2 | 15 | 14 | 6 | `Event (Q_PHDIS_#(FFFFFFFF)_#(FFFFFFFE)) still present` |
| E | `gyroview` | `CA_RPDI_NewExamDialog::` | 91 | 4 | 6 | 6 | 6 | `CA_RPDI_NewExamDialog::GetSchedProcStepElementsgetString for A_RPDI_SCHPROC_STE…` |
| E | `examcardseditor` | `UIBackBone(PackageDetails)` | 88 | 1 | 8 | 7 | 6 | `UIBackBone(PackageDetails): Package Assembly/Class name <text>` |
| W | `a_adui` | `net:Services.SystemController.Configuration.CONFI…` | 88 | 1 | 8 | 7 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Services.SystemController.Configu…` |
| W | `applicationcontroller` | `net:Services.SystemController.Configuration.CONFI…` | 88 | 1 | 8 | 7 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Services.SystemController.Configu…` |
| W | `datamonitoringviewer` | `net:Services.SystemController.Configuration.CONFI…` | 88 | 1 | 8 | 7 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Services.SystemController.Configu…` |
| W | `examcards` | `net:Services.SystemController.Configuration.CONFI…` | 88 | 1 | 8 | 7 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Services.SystemController.Configu…` |
| W | `examcards` | `UIRM(Icon)` | 88 | 2 | 8 | 7 | 6 | `UIRM(Icon): GetIcon: icon.general.reset.draft --> Unknown icon` |
| W | `examcardseditor` | `net:Services.SystemController.Configuration.CONFI…` | 88 | 1 | 8 | 7 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Services.SystemController.Configu…` |
| W | `examcardseditor` | `UIRM(Icon)` | 88 | 2 | 8 | 7 | 6 | `UIRM(Icon): GetIcon: icon.general.reset.draft --> Unknown icon` |
| W | `launchpad` | `net:Services.SystemController.Configuration.CONFI…` | 88 | 1 | 8 | 7 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Services.SystemController.Configu…` |
| W | `p_qmui` | `net:Services.SystemController.Configuration.CONFI…` | 88 | 1 | 8 | 7 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Services.SystemController.Configu…` |
| W | `scuui` | `net:Services.SystemController.Configuration.CONFI…` | 88 | 1 | 8 | 7 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Services.SystemController.Configu…` |
| W | `systemtray` | `net:Services.SystemController.Configuration.CONFI…` | 88 | 1 | 8 | 7 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Services.SystemController.Configu…` |
| W | `systemui` | `net:Services.SystemController.Configuration.CONFI…` | 88 | 1 | 8 | 7 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Services.SystemController.Configu…` |
| E | `mrbootstrap` | `ActorStartStopObject Audit` | 86 | 1 | 8 | 7 | 6 | `ActorStartStopObject Audit trail message could not be sent` |
| W | `systemui` | `DataSelectionSaver(SelectionSaver)` | 86 | 2 | 6 | 6 | 6 | `DataSelectionSaver(SelectionSaver): Presentation states and images are not save…` |
| W | `datamonitoringviewer` | `PE(IPCFrameProvider)` | 85 | 1 | 14 | 13 | 6 | `PE(IPCFrameProvider): StopService(): PopupService stopped` |
| E | `oc-scan-engine` | `ScanEngineAccess Object` | 84 | 1 | 14 | 13 | 6 | `ScanEngineAccess Object identifier [#] not supported!` |
| W | `scuui` | `systemcontrolunitui_win_cs(ScuAdapterExtension)` | 84 | 2 | 8 | 7 | 6 | `systemcontrolunitui_win_cs(ScuAdapterExtension): Cannot call ScuAdapterExtensio…` |
| W | `autovoicesettings` | `net:Services.SystemController.Configuration.CONFI…` | 82 | 1 | 7 | 6 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Services.SystemController.Configu…` |
| W | `contrastadmin` | `net:Services.SystemController.Configuration.CONFI…` | 82 | 1 | 7 | 6 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Services.SystemController.Configu…` |
| W | `imageorientation` | `net:Services.SystemController.Configuration.CONFI…` | 82 | 1 | 7 | 6 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Services.SystemController.Configu…` |
| W | `scu` | `CDMI_Series` | 82 | 2 | 6 | 6 | 6 | `CDMI_Series : save : Failed in DBDMI_set_series. Modified Series Object is not …` |
| W | `gyroview` | `Procedure:` | 81 | 2 | 8 | 8 | 6 | `Procedure: create_patient_sp <text>` |
| W | `<w>` | `<other>` | 80 | 4 | 3 | 3 | 4 | `<id>:R# series not found` |
| W | `examcards` | `PARSFramework(ParameterGroup)` | 78 | 3 | 8 | 7 | 6 | `PARSFramework(ParameterGroup): Duplicated Parameter(IF_resp_trig_dur) in branch…` |
| W | `examcardseditor` | `PARSFramework(ParameterGroup)` | 78 | 3 | 8 | 7 | 6 | `PARSFramework(ParameterGroup): Duplicated Parameter(IF_resp_trig_dur) in branch…` |
| W | `oc-scan-engine` | `PARSFramework(ParameterGroup)` | 78 | 3 | 8 | 7 | 6 | `PARSFramework(ParameterGroup): Duplicated Parameter(IF_resp_trig_dur) in branch…` |
| E | `philips.pmsmr.patientadministra` | `ReconDBProxy(ReconDBProxy)` | 78 | 11 | 6 | 6 | 6 | `ReconDBProxy(ReconDBProxy): at Philips.PmsMR.PatientAdministration <text>` |
| W | `scannerstateserver` | `ScannerStateServer()` | 78 | 4 | 6 | 5 | 5 | `ScannerStateServer(): Ignored incomplete specification of substate: Substate#` |
| E | `<w>` | `CoilLogicFactory(general)` | 75 | 1 | 2 | 2 | 3 | `CoilLogicFactory(general): There were problems while reading coil combination f…` |
| W | `<w>` | `MACOIL:` | 75 | 1 | 2 | 2 | 3 | `MACOIL: cannot find coil_fixed.dat; file find status = #` |
| E | `scanner` | `TM:` | 74 | 1 | 3 | 3 | 5 | `TM: Maximum value of freq sweep not found within range.` |
| E | `autoview` | `Gatekeeper(Connection)` | 73 | 1 | 2 | 2 | 1 | `Gatekeeper(Connection): Unable to establish connection : No connection could be…` |
| E | `systemui` | `Mip(StaticInvoke)` | 73 | 25 | 2 | 2 | 1 | `Mip(StaticInvoke): at System.Delegate.DynamicInvokeImpl(Object[] args)` |
| E | `scanner` | `CDAS(Device)` | 71 | 17 | 7 | 7 | 6 | `CDAS(Device): LCC#.CheckReply(): Invalid reply detected` |
| E | `oc-scan-engine` | `MACOIL:` | 69 | 3 | 2 | 2 | 6 | `MACOIL: error object COIL::TEST#_RI Errors in Coil Archive` |
| W | `siteactivityservice_cs` | `siteactivityservice(DataStoreHandler)` | 69 | 11 | 6 | 5 | 5 | `siteactivityservice(DataStoreHandler): <w>::Execute, exception occured` |
| E | `ipmslogging` | `CallStack:` | 68 | 1 | 6 | 5 | 5 | `MRLog(data): CallStack:` |
| W | `oc-scan-engine` | `MACOIL:` | 66 | 1 | 7 | 6 | 6 | `MACOIL: cannot find coil_fixed.dat; file find status = #` |
| F | `<w>` | `net:Base.Utilities.assemblyLoadTrace` | 66 | 4 | 2 | 2 | 2 | `MRLog(data): Oid = #; Eid = #; Tnm = @<ip>; Base.Utilities.assemblyLoadTrace: F…` |
| E | `monitoringdisplay` | `Event` | 65 | 1 | 10 | 10 | 6 | `Event (monitoringdisplay_#(FFFFFFFF)_#(FFFFFFFE)) still present` |
| E | `systemui` | `UIBackbone(ExamcardPackageHandler)` | 65 | 9 | 3 | 2 | 3 | `UIBackbone(ExamcardPackageHandler): at Philips.PmsMR.ExamCards.ECModel.ExamCard…` |
| W | `xrui` | `UIM FR` | 63 | 1 | 3 | 2 | 4 | `UIM FR communication warning.` |
| W | `mr` | `<other>` | 62 | 2 | 5 | 4 | 6 | `# # MR Software Update(System): Dir I:\uswu\log not found` |
| E | `gyroview` | `CA_RPDI_NewExamDialo::` | 62 | 1 | 2 | 2 | 5 | `CA_RPDI_NewExamDialo::FillExamFromTemplateCA_RPDI_NewExamDialog:: FillExamFromT…` |
| E | `gyroview` | `net:Base.Audit.AUDITTRAIL` | 60 | 1 | 8 | 8 | 6 | `Oid = #; Eid = #; Tnm = main; Base.Audit.AUDITTRAIL: Unable to initialise the S…` |
| E | `remotesoftwareinstallation` | `net:Services.SystemController.Utilities.PROCESSBR…` | 60 | 1 | 8 | 8 | 6 | `Oid = #; Eid = #; Tnm = (null); Services.SystemController.Utilities.PROCESSBROK…` |
| E | `a_adui` | `net:Services.SystemController.Utilities.PROCESSBR…` | 59 | 1 | 8 | 8 | 6 | `Oid = #; Eid = #; Tnm = (null); Services.SystemController.Utilities.PROCESSBROK…` |
| E | `p_qmui` | `net:Services.SystemController.Utilities.PROCESSBR…` | 59 | 1 | 8 | 8 | 6 | `Oid = #; Eid = #; Tnm = (null); Services.SystemController.Utilities.PROCESSBROK…` |
| W | `p_qmui` | `AWQMIO_MSGID_GET_QUEUES message` | 59 | 1 | 8 | 8 | 6 | `AWQMIO_MSGID_GET_QUEUES message, # queues expected` |
| W | `examcards` | `GGSYSTEM_get_text(tag:XNICRC_#, ...)` | 57 | 1 | 8 | 7 | 6 | `GGSYSTEM_get_text(tag:XNICRC_#, ...) failed` |
| W | `examcardseditor` | `GGSYSTEM_get_text(tag:XNICRC_#, ...)` | 57 | 1 | 8 | 7 | 6 | `GGSYSTEM_get_text(tag:XNICRC_#, ...) failed` |
| E | `ipmslogging` | `Exception:` | 56 | 2 | 6 | 6 | 6 | `Exception: [FailException] :Host specified with hostname <q> and IPAddress <q> …` |
| W | `examcards` | `ExamCard(HtmlItemDescription)` | 55 | 6 | 7 | 6 | 6 | `ExamCard(HtmlItemDescription): .` |
| E | `examcards` | `ScanApp(CoilSelectionUi)` | 54 | 2 | 8 | 7 | 6 | `ScanApp(CoilSelectionUi): GetString(string.general.volume.reset)` |
| W | `examcards` | `ScanApp(CoilSelectionUi)` | 54 | 2 | 8 | 7 | 6 | `ScanApp(CoilSelectionUi): ICultureResources.GetString(string.general.volume.res…` |
| W | `monitoringdisplay` | `Parent window` | 52 | 1 | 9 | 9 | 6 | `Parent window not (yet?) available` |
| E | `scu` | `CallStack:` | 52 | 1 | 7 | 6 | 4 | `MRLog(data): CallStack:` |
| E | `datamonitoringviewer` | `net:Services.SystemController.Utilities.PROCESSBR…` | 52 | 1 | 7 | 7 | 6 | `Oid = #; Eid = #; Tnm = (null); Services.SystemController.Utilities.PROCESSBROK…` |
| W | `<w>` | `PARSFramework(ParameterGroup)` | 50 | 2 | 2 | 2 | 3 | `PARSFramework(ParameterGroup): Duplicated Parameter(IF_resp_trig_dur) in branch…` |
| E | `systemui` | `UIBackbone(PackageController)` | 50 | 6 | 4 | 3 | 6 | `UIBackbone(PackageController): Failed to start ImageView package. Data not suit…` |
| E | `q_scst` | `Event` | 50 | 1 | 7 | 7 | 6 | `Event (Q_SCST_#(FFFFFFFF)_#(FFFFFFFE)) still present` |
| E | `scu` | `CPMSOrderedCollection` | 50 | 3 | 2 | 2 | 3 | (1 site, not shown) |
| E | `v_av` | `Event` | 50 | 1 | 7 | 7 | 6 | `Event (V_AV_#(FFFFFFFF)_#(FFFFFFFE)) still present` |
| E | `v_packm` | `Event` | 50 | 1 | 7 | 7 | 6 | `Event (V_PACKM_#(FFFFFFFF)_#(FFFFFFFE)) still present` |
| E | `v_specd` | `Event` | 50 | 1 | 7 | 7 | 6 | `Event (V_SPECD_#(FFFFFFFF)_#(FFFFFFFE)) still present` |
| E | `oc-scan-engine` | `Stop()` | 49 | 1 | 7 | 6 | 6 | `Stop() was not accepted by ReconJob #` |
| E | `scanner` | `AGEXC(log_bdas)` | 48 | 3 | 7 | 7 | 6 | `AGEXC(log_bdas): MPFEX:# abort exception in FUNC:H#c#b#,ERR:H#c#b#, (H#,H#)` |
| E | `gyroview` | `Could not` | 47 | 1 | 4 | 4 | 5 | `Could not determine local host name <text>` |
| E | `scanner` | `N_MGDR_MEU(devstats)` | 46 | 11 | 5 | 5 | 4 | `N_MGDR_MEU(devstats): /MAGNET/MMU:If problems remains, check fibers and connect…` |
| F | `scanner` | `AGEXC(log_bdas)` | 46 | 5 | 5 | 4 | 6 | `AGEXC(log_bdas): BDRF:# Error in F_RFDR_Amplifier function in FUNC:H#,ERR:H#, (…` |
| E | `oc-scan-engine` | `DasProxyImpl::` | 46 | 7 | 10 | 9 | 6 | `DasProxyImpl::Finish(): Incorrect state: #` |
| E | `oc-scan-engine` | `DasProxy was` | 46 | 1 | 7 | 7 | 6 | `DasProxy was not disconnected; wrong state : #` |
| E | `scanner` | `Q_DNACFG(DC)` | 45 | 1 | 6 | 6 | 5 | `Q_DNACFG(DC): DeviceComponent: RXE# DeviceComponent Selector returned invalid i…` |
| E | `examcards` | `ExceptionHandling(MessagePumpMonitor)` | 44 | 1 | 8 | 7 | 6 | `ExceptionHandling(MessagePumpMonitor): changing state from Initializing to Runn…` |
| E | `examcards` | `ScannerContext::` | 44 | 1 | 8 | 7 | 6 | `ScannerContext::RestoreframeOfReference() not supported` |
| E | `examcardseditor` | `ExamCardsUI(ExamCardBrowserLogic)` | 44 | 1 | 8 | 7 | 6 | `ExamCardsUI(ExamCardBrowserLogic): CaptureReleased is not implemented` |
| E | `examcardseditor` | `ExceptionHandling(MessagePumpMonitor)` | 44 | 1 | 8 | 7 | 6 | `ExceptionHandling(MessagePumpMonitor): changing state from Initializing to Runn…` |
| E | `examcardseditor` | `ScanApp(CoilSelectionUi)` | 44 | 1 | 8 | 7 | 6 | `ScanApp(CoilSelectionUi): GetString(string.general.volume.reset)` |
| E | `launchpad` | `ExceptionHandling(MessagePumpMonitor)` | 44 | 1 | 8 | 7 | 6 | `ExceptionHandling(MessagePumpMonitor): changing state from Initializing to Runn…` |
| E | `p_qmui` | `AWQMMNGRIO_connect:` | 44 | 1 | 8 | 7 | 6 | `AWQMMNGRIO_connect: FAILED` |
| E | `p_qmui` | `Initializing wrapper_app` | 44 | 1 | 8 | 7 | 6 | `Initializing wrapper_app failed` |
| E | `p_qmui` | `IPIPCCOM_WNT:` | 44 | 1 | 8 | 7 | 6 | `IPIPCCOM_WNT: IPIPCCOM_client_init failed` |
| E | `p_qmui` | `P_QMUI_APP_CLASS::` | 44 | 1 | 8 | 7 | 6 | `P_QMUI_APP_CLASS::init_QMP_queues...` |
| E | `p_qmui` | `P_QMUI_APPWRAPPER_CLASS::` | 44 | 1 | 8 | 7 | 6 | `P_QMUI_APPWRAPPER_CLASS::initialize failed...` |
| E | `p_qmui` | `P_QMUI_ipc_functions::` | 44 | 1 | 8 | 7 | 6 | `P_QMUI_ipc_functions::initialize failed for QMP connect.` |
| E | `systemui` | `ExceptionHandling(MessagePumpMonitor)` | 44 | 1 | 8 | 7 | 6 | `ExceptionHandling(MessagePumpMonitor): changing state from Initializing to Runn…` |
| E | `systemui` | `UIBackBone(PackageDetails)` | 44 | 1 | 8 | 7 | 6 | `UIBackBone(PackageDetails): Package Assembly/Class name <text>` |
| W | `examcardseditor` | `ScanApp(CoilSelectionUi)` | 44 | 1 | 8 | 7 | 6 | `ScanApp(CoilSelectionUi): ICultureResources.GetString(string.general.volume.res…` |
| W | `siteactivityservice_cs` | `siteactivityservice(SiteActivityService)` | 44 | 4 | 6 | 5 | 3 | `siteactivityservice(SiteActivityService): Begin PF Registration` |
| E | `scanner` | `IPIPCSH_error:` | 44 | 1 | 2 | 2 | 4 | `IPIPCSH_error: connection = [scanner->phys] function = [<w>] action queue overf…` |
| E | `mrscheduler` | `Last run` | 44 | 1 | 7 | 6 | 4 | `Last run on #-#-# #:#:#.#, so forcing it to run now!` |
| W | `processingservice` | `VolumeView(BackgroundVolumeAnalyzer)` | 44 | 1 | 4 | 4 | 3 | `VolumeView(BackgroundVolumeAnalyzer): Could not get analyzer output` |
| E | `launchpad` | `CA_RPDI_WorkListDialog::` | 44 | 4 | 2 | 2 | 2 | (1 site, not shown) |
| E | `p_qmui` | `P_QMUI_QUEUE_CLASS::` | 43 | 1 | 8 | 7 | 6 | `P_QMUI_QUEUE_CLASS::unbind_interfaces...` |
| E | `alertservice` | `AlertService(AlertService)` | 42 (of 106,594) | 5 | 7 | 7 | 6 | `AlertService(AlertService): Email-ID configuration is empty. Hence, initializat…` |
| W | `examcardseditor` | `Geometry(Exam)` | 42 | 1 | 8 | 7 | 6 | `Geometry(Exam): Dispose() not called` |
| W | `examcardseditor` | `Geometry(Hold)` | 42 | 1 | 8 | 7 | 6 | `Geometry(Hold): Dispose() not called` |
| W | `examcardseditor` | `Geometry(List)` | 42 | 1 | 8 | 7 | 6 | `Geometry(List): Dispose() not called for GeometryList ref #` |
| W | `examcardseditor` | `PdfInterface(DefinePdf)` | 42 | 1 | 8 | 7 | 6 | `PdfInterface(DefinePdf): Dispose() was not called by # clients. Dispose has bee…` |
| W | `p_qmui` | `P_QMUI_APPWRAPPER_CLASS::` | 42 | 1 | 8 | 7 | 6 | `P_QMUI_APPWRAPPER_CLASS::deinitialize()...not initialized.` |
| W | `scu` | `Failed in` | 42 | 4 | 5 | 5 | 6 | `Failed in getting first Child from MODRepository Collection (hr=#)` |
| W | `systemui` | `CPMSPersistentDataObject` | 42 | 1 | 2 | 2 | 2 | `CPMSPersistentDataObject : setString : Failed in retrieving the attribute info …` |
| E | `examcards` | `CoilLogicFactory(general)` | 41 | 1 | 7 | 6 | 6 | `CoilLogicFactory(general): There were problems while reading coil combination f…` |
| E | `examcardseditor` | `CoilLogicFactory(general)` | 41 | 1 | 7 | 6 | 6 | `CoilLogicFactory(general): There were problems while reading coil combination f…` |
| E | `examcards` | `SmartScan(SmartAnatomyHandler)` | 41 | 2 | 4 | 3 | 6 | `SmartScan(SmartAnatomyHandler): SmartPlan Failed at #:#:# AM after #.# seconds` |
| E | `oc-scan-engine` | `Request Waiting` | 40 | 1 | 8 | 7 | 6 | `Request Waiting received but no request proceed` |
| F | `interactiveviewerparent` | `ProcessFrameworkRegistration(general)` | 39 | 1 | 7 | 6 | 6 | `ProcessFrameworkRegistration(general): Dispose() was not called` |
| F | `sessioncontroller` | `ProcessFrameworkDependency(general)` | 39 | 1 | 7 | 6 | 6 | `ProcessFrameworkDependency(general): Dispose() was not called` |
| E | `scanner` | `Magnet(Control)` | 39 | 5 | 9 | 9 | 6 | `Magnet(Control): Check Pressure Status communication problem` |
| W | `processingservice` | `net:Base.Job.Performer.performer` | 39 | 9 | 5 | 5 | 4 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Base.Job.Performer.performer: Per…` |
| W | `oc-scan-engine` | `Examination room` | 39 | 1 | 3 | 3 | 4 | `Examination room temperature measured <w> <w>: #.# C` |
| E | `oc-scan-engine` | `CoilLogicFactory(general)` | 38 | 1 | 7 | 6 | 6 | `CoilLogicFactory(general): There were problems while reading coil combination f…` |
| E | `psamerge` | `PSAMerge()` | 38 | 1 | 5 | 4 | 6 | `PSAMerge(): G:\site\PSAEnable.reg does not exists.` |
| W | `scanner` | `<other>` | 37 | 6 | 3 | 3 | 6 | (1 site, not shown) |
| W | `xrui` | `UIM FL` | 37 | 1 | 5 | 4 | 6 | `UIM FL communication warning.` |
| W | `processingservice` | `at Philips` | 36 | 5 | 4 | 4 | 3 | `MRLog(data): at Philips.PmsMip.Private.Base.Job.Performer.Performer.StateLoop()…` |
| E | `ipmslogging` | `Caller Information` | 34 | 1 | 6 | 5 | 5 | `MRLog(data): Caller Information [Thread Name <text>` |
| E | `ipmslogging` | `Database.Modality.Utilities.Util:` | 34 | 1 | 6 | 5 | 5 | `MRLog(data): Database.Modality.Utilities.Util: Input string was not in a correc…` |
| E | `ipmslogging` | `Exception Details` | 34 | 1 | 6 | 5 | 5 | `MRLog(data): Exception Details: [Philips.PmsMip.Public.Exceptions.FailException…` |
| E | `ipmslogging` | `No callstack` | 34 | 1 | 6 | 5 | 5 | `MRLog(data): No callstack information available` |
| E | `ipmslogging` | `net:Error` | 34 | 1 | 6 | 5 | 5 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Error report: Database.Modality.U…` |
| E | `scanner` | `Failed to` | 33 | 2 | 5 | 5 | 6 | `Failed to open ScannerState file [G:\persistent\SCANNERSTATE.DAT]` |
| W | `examcards` | `PdfInterface(DefinePdf)` | 31 | 1 | 8 | 7 | 6 | `PdfInterface(DefinePdf): Dispose() was not called by # clients. Dispose has bee…` |
| F | `datamonitoringviewer` | `net:Base.Utilities.assemblyLoadTrace` | 31 | 1 | 6 | 5 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Base.Utilities.assemblyLoadTrace:…` |
| F | `systemui` | `net:Base.Utilities.assemblyLoadTrace` | 31 | 1 | 6 | 5 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = @<ip>; Base.Utilities.assemblyLoadTrace: F…` |
| W | `oc-scan-engine` | `GGSYSTEM_get_text(tag:XNICRC_#, ...)` | 31 | 1 | 6 | 5 | 6 | `GGSYSTEM_get_text(tag:XNICRC_#, ...) failed` |
| E | `examcards` | `ECPlatform(EasySwitchUtil)` | 30 | 1 | 5 | 4 | 6 | `ECPlatform(EasySwitchUtil): Error in reading Magnet Ramp Counter value` |
| E | `examcards` | `STT(P_MRFFM_DevicePropertyLogger)` | 30 | 1 | 5 | 4 | 6 | `STT(P_MRFFM_DevicePropertyLogger): Error opening file G:\monitoring\monitor_Mag…` |
| F | `examcards` | `PdfInterface(ParameterArchive)` | 30 | 1 | 8 | 7 | 6 | `PdfInterface(ParameterArchive): Dispose() was not called by # clients` |
| F | `examcardseditor` | `PdfInterface(ParameterArchive)` | 30 | 1 | 7 | 6 | 6 | `PdfInterface(ParameterArchive): Dispose() was not called by # clients` |
| W | `recon` | `net:Services.SystemController.Configuration.CONFI…` | 30 | 1 | 7 | 6 | 5 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Services.SystemController.Configu…` |
| E | `scanner` | `BDRMMUSerialFactory(BDRMMUSerialFactory)` | 30 | 1 | 6 | 6 | 6 | `BDRMMUSerialFactory(BDRMMUSerialFactory): Instance of RMMU BDBaseUART already e…` |
| E | `scanner` | `BDSPPSSerialFactory(BDSPPSSerialFactory)` | 30 | 1 | 6 | 6 | 6 | `BDSPPSSerialFactory(BDSPPSSerialFactory): Instance of SPPS BDBaseUART already e…` |
| E | `ipmslogging` | `n` | 30 | 1 | 2 | 2 | 6 | `n.` |
| E | `gyroview` | `CDMI_Patient` | 30 | 1 | 6 | 6 | 6 | `CDMI_Patient <text>` |
| W | `systemui` | `net:Viewing.Volume.Base.unknown` | 29 | 1 | 6 | 5 | 6 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Viewing.Volume.Base.unknown: Reso…` |
| E | `ipmslogging` | `net:Base.Audit.AUDITTRAIL` | 28 | 1 | 6 | 6 | 6 | `Oid = #; Eid = #; Tnm = main; Base.Audit.AUDITTRAIL: Unable to initialise the S…` |
| E | `a_adui` | `Exception:` | 28 | 2 | 7 | 7 | 6 | `Exception: [FailException] :Host specified with hostname <q> and IPAddress <q> …` |
| E | `gyro` | `Enum tag` | 28 | 1 | 3 | 3 | 3 | `Enum tag value name <text>` |
| E | `scp` | `net:Services.SystemController.Utilities.PROCESSBR…` | 27 | 1 | 6 | 6 | 6 | `Oid = #; Eid = #; Tnm = (null); Services.SystemController.Utilities.PROCESSBROK…` |
| W | `examcards` | `GGSYSTEM_get_text(tag:XNTAEC#, ...)` | 26 | 1 | 2 | 2 | 6 | `GGSYSTEM_get_text(tag:XNTAEC#, ...) failed` |
| W | `examcardseditor` | `GGSYSTEM_get_text(tag:XNTAEC#, ...)` | 26 | 1 | 2 | 2 | 6 | `GGSYSTEM_get_text(tag:XNTAEC#, ...) failed` |
| W | `gantryhostservice` | `net:Services.SystemController.Configuration.CONFI…` | 26 | 1 | 6 | 5 | 5 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Services.SystemController.Configu…` |
| W | `processingservice` | `net:Services.SystemController.Configuration.CONFI…` | 26 | 1 | 6 | 5 | 5 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Services.SystemController.Configu…` |
| W | `scp` | `net:Services.SystemController.Configuration.CONFI…` | 26 | 1 | 6 | 5 | 5 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Services.SystemController.Configu…` |
| W | `scu` | `net:Services.SystemController.Configuration.CONFI…` | 26 | 1 | 6 | 5 | 5 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Services.SystemController.Configu…` |
| E | `scanner` | `TCPIOStream(Client)` | 26 | 3 | 4 | 4 | 5 | `TCPIOStream(Client): Client [spectrometer:#]: Read: Error occurred while readin…` |
| E | `spe` | `CSptMethodsBlob::` | 26 | 2 | 5 | 5 | 3 | `CSptMethodsBlob::FillSptBlobStruct - Failed get the blob data` |
| E | `ipmslogging` | `CoilLogicFactory(general)` | 25 | 1 | 2 | 2 | 3 | `CoilLogicFactory(general): There were problems while reading coil combination f…` |
| W | `<w>` | `GGSYSTEM_get_text(tag:XNICRC_#, ...)` | 25 | 1 | 2 | 2 | 3 | `GGSYSTEM_get_text(tag:XNICRC_#, ...) failed` |
| W | `scanner` | `PO:` | 25 | 1 | 4 | 3 | 4 | `PO: rf drive scale adjusted to margin (#.# -> #.#)` |
| E | `examcards` | `SmartScan(SpineHandler)` | 24 | 1 | 4 | 3 | 6 | `SmartScan(SpineHandler): Smartplan Spine Manual button pressed, smartplan will …` |
| E | `scu` | `Could not` | 24 | 1 | 6 | 6 | 6 | `Could not determine local host name <text>` |
| E | `mrscheduler` | `Task` | 24 | 2 | 5 | 5 | 4 | `Task <w> has missed the following run-times:` |
| E | `mipbs` | `Could not` | 24 | 1 | 5 | 5 | 5 | `Could not determine local host name <text>` |
| E | `mprbs` | `Could not` | 24 | 1 | 5 | 5 | 5 | `Could not determine local host name <text>` |
| E | `queue_manager_server` | `Could not` | 24 | 1 | 5 | 5 | 5 | `Could not determine local host name <text>` |
| E | `v_av` | `IPIPCCOM_WNT:` | 24 | 2 | 4 | 4 | 5 | `IPIPCCOM_WNT: IPIPCCOM_client_init failed` |
| E | `scu` | `Caller Information` | 23 | 1 | 7 | 6 | 4 | `MRLog(data): Caller Information [Thread Name <text>` |
| E | `examcards` | `extract_landmarks the` | 23 | 1 | 4 | 3 | 6 | `extract_landmarks the scout is an outlier.Ignore all smartplan results` |
| E | `patcom` | `CE_FRAME The` | 23 | 1 | 2 | 2 | 2 | `CE_FRAME The hardware detected a framing error.` |
| E | `patsup` | `Fault successfully` | 23 | 3 | 2 | 2 | 3 | `Fault successfully cleared on Diamond_Controller.` |
| F | `applicationcontroller` | `ProcessFrameworkRegistration(general)` | 22 | 1 | 8 | 7 | 6 | `ProcessFrameworkRegistration(general): Dispose() was not called` |
| W | `postprocinfraservice` | `net:Services.SystemController.Configuration.CONFI…` | 22 | 1 | 6 | 5 | 3 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Services.SystemController.Configu…` |
| E | `monitoringdisplay_phd` | `Event` | 22 | 1 | 4 | 4 | 5 | `Event (monitoringdisplay_phd_#(FFFFFFFF)_#(FFFFFFFE)) still present` |
| E | `patcom` | `clear_comm_error(<hex>,...)` | 22 | 1 | 2 | 2 | 2 | `clear_comm_error(<hex>,...) error_code=#` |
| E | `mrbootstrap` | `Process` | 22 | 4 | 3 | 3 | 6 | `Process <q> has crashed. MR_CCA_RESTART_CLIENT flag - atempting restart for the…` |
| E | `oc-scan-engine` | `ChoiceRequest with` | 21 | 1 | 2 | 2 | 6 | `ChoiceRequest with ID # already removed while getting response #` |
| E | `scu` | `net:Error` | 21 | 7 | 7 | 6 | 4 | `MRLog(data): Oid = #; Eid = #; Tnm = <email>; Error report: Base.Repository.Per…` |
| W | `launchpad` | `ImageInfoProvider(ImageInfoProvider)` | 20 | 4 | 2 | 2 | 3 | `ImageInfoProvider(ImageInfoProvider): at <w>(IDataObject image, ID` |
| E | `pfserver` | `Normal exiting` | 20 | 1 | 6 | 6 | 6 | `Normal exiting failed for process name <text>` |
| W | `scu` | `net:Base.Utilities.Config.missingConfig` | 20 | 2 | 2 | 2 | 1 | (1 site, not shown) |

Not listed: 627 keys with 58,081 rows (13.1%): 460 seen at one site only (their text is not printed), the rest under 20 rows. They count under the same rule; with the allow-list (Q19) a family seen at one site only gets dim `<subsystem>|other`.

## 4. Named rules (activity, hardware, connectivity, ignore, console)

Every rule in `mapping.js`, in order (first match wins). *Wording* is the fixed product text the rule tests.

| # | Rule | Class | Rows | Sys | Sites | Facts |
|---|---|---|---|---|---|---|
| 1 | `continuation` | continuation | 1,973,678 | 16 | 15 | — |
| 2 | `dicom_dump` | dump | 567,926 | 9 | 9 | — |
| 3 | `ign_resp_sensor` | ignore | 288,152 | 8 | 7 | — |
| 4 | `ign_alertservice_xml` | ignore | 106,552 | 6 | 6 | — |
| 5 | `ign_support_connect` | ignore | 792,929 | 2 | 2 | — |
| 6 | `ign_ipc_buffer` | ignore | 74,796 | 8 | 7 | — |
| 7 | `ign_sw_options` | ignore | 16,895 | 7 | 6 | — |
| 8 | `ign_am_button` | ignore | 12,779 | 8 | 7 | — |
| 9 | `vx_console` | console | 16,178 | 9 | 9 | — |
| 10 | `mpex_suspended` | fatal | 272 | 2 | 2 | `<severity of the row type>:<sub>\|<family>` (E / W / F rows only), `pmr.spectrometer:task_suspended` |
| 11 | `mpex_dump` | trace | 1,929 | 2 | 2 | — |
| 12 | `vx_exception` | error | 411 | 1 | 1 | `pmr.error:<sub>\|<family>,pmr.spectrometer:exception` |
| 13 | `das_hw_error` | hw | 836 | 5 | 4 | `pmr.error:<sub>\|<family>,pmr.hw:das_hw_error` |
| 14 | `fek_powered_down` | hw | 8,920 | 7 | 6 | `pmr.warning:<sub>\|<family>,pmr.hw:fek_powered_down` |
| 15 | `receivers_not_warm` | coil | 6,989 | 8 | 7 | `pmr.warning:<sub>\|<family>,pmr.coil:receivers_not_warmed_up` |
| 16 | `physio_battery` | physio | 1,312 | 4 | 3 | `pmr.warning:<sub>\|<family>,pmr.physio:battery_low` |
| 17 | `dicom_worklist` | connectivity | 10,210 | 8 | 7 | `pmr.error:<sub>\|<family>,pmr.connectivity:worklist` |
| 18 | `dicom_export` | connectivity | 79,448 | 7 | 6 | `pmr.error:<sub>\|<family>,pmr.connectivity:dicom_export`, `pmr.warning:<sub>\|<family>,pmr.connectivity:dicom_export` |
| 19 | `dicom_other` | connectivity | 8 | 3 | 3 | `pmr.error:<sub>\|<family>,pmr.connectivity:dicom_other` |
| 20 | `ewf` | ewf | 333,918 | 17 | 16 | `pmr.warning:<sub>\|<family>`, `pmr.error:<sub>\|<family>`, `pmr.fatal:<sub>\|<family>` |
| 21 | `scan_acq` | use | 13,294 | 17 | 16 | `pmr.scan` |
| 22 | `scan_aborted` | use | 979 | 9 | 9 | `pmr.scan_aborted` |
| 23 | `scanset_acq` | use | 7,981 | 8 | 7 | `pmr.scanset` |
| 24 | `recon_output` | recon | 437,714 | 18 | 17 | `pmr.recon_job` |
| 25 | `image_produced` | recon | 573,383 | 17 | 16 | `pmr.image` |
| 26 | `grad_temp` | thermal | 135,680 | 16 | 15 | `pmr.gradient_temp:hotspot` |
| 27 | `grad_load` | thermal | 220,736 | 17 | 16 | `pmr.gradient_load:max` |
| 28 | `prep_dur` | prep | 192,984 | 8 | 7 | `pmr.prep_ms:read_shims`, `pmr.prep_ms:recon_ready`, `pmr.prep_ms:other` |
| 29 | `shim` | shim | 328,686 | 8 | 7 | — |
| 30 | `magnet_meu` | magnet | 202,663 | 9 | 8 | — |
| 31 | `trace` | trace | 61,301,778 | 18 | 17 | — |

*Sys / Sites* here = the most for one template of the rule (a floor). The per-system use comparison is in §10.

## 5. Subsystems (normalised: lower case, `_win_cs.exe` / `.exe` dropped)

128 normalised subsystems. Listed: 69 seen at 2+ sites with 1,000+ rows (100.0% of rows). *Sys* is a floor (the most systems of one template).

| Subsystem | Rows | I | S | W | E | F | Sys | Sites |
|---|---|---|---|---|---|---|---|---|
| `examcards` | 22,027,353 | 19,420,096 | 2,396,142 | 157,517 | 52,786 | 812 | 17 | 16 |
| `recon` | 17,774,248 | 15,558,233 | 2,214,564 | 591 | 517 | 343 | 18 | 17 |
| `scanner` | 10,804,200 | 3,070,123 | 7,399,970 | 310,632 | 21,221 | 2,254 | 18 | 17 |
| `oc-scan-engine` | 7,442,450 | 5,697,589 | 1,735,404 | 7,052 | 2,405 | 0 | 17 | 16 |
| `scu` | 1,980,749 | 1,371,469 | 164,032 | 80,216 | 365,032 | 0 | 17 | 16 |
| `gantryhostservice` | 1,123,259 | 1,120,669 | 908 | 1,678 | 4 | 0 | 8 | 7 |
| `ipmslogging` | 1,043,660 | 937,901 | 87,502 | 16,185 | 2,072 | 0 | 16 | 15 |
| `processingservice` | 940,651 | 249,329 | 682,963 | 346 | 5,573 | 2,440 | 17 | 16 |
| `launchpad` | 687,275 | 605,829 | 63,722 | 8,868 | 8,856 | 0 | 8 | 7 |
| `philips.service.connectivitycli` | 611,043 | 516,725 | 0 | 94,318 | 0 | 0 | 2 | 2 |
| `systemui` | 521,170 | 459,211 | 34,281 | 7,270 | 2,001 | 18,407 | 16 | 15 |
| `philips.pmsmr.patientadministra` | 445,581 | 445,156 | 0 | 347 | 78 | 0 | 8 | 7 |
| `philips.remotetools.remoteservi` | 416,784 | 416,770 | 0 | 0 | 14 | 0 | 2 | 2 |
| `patsup` | 346,389 | 7,392 | 336,171 | 43 | 2,783 | 0 | 14 | 13 |
| `planscanpackage` | 276,043 | 269,313 | 0 | 0 | 6,730 | 0 | 8 | 7 |
| `dbcleanupserver` | 160,059 | 155,800 | 2,982 | 0 | 1,277 | 0 | 10 | 10 |
| `gyroview` | 111,858 | 78,371 | 3,558 | 24,033 | 5,896 | 0 | 9 | 9 |
| `stt` | 109,809 | 88,198 | 16,582 | 2,865 | 2,164 | 0 | 17 | 16 |
| `alertservice` | 107,055 | 404 | 48 | 0 | 106,600 | 3 | 6 | 6 |
| `autoview` | 106,780 | 56,292 | 46,989 | 2,699 | 800 | 0 | 8 | 7 |
| `xrui` | 90,185 | 79,778 | 286 | 10,098 | 23 | 0 | 8 | 7 |
| `<w>` | 73,537 | 59,664 | 10,853 | 527 | 1,574 | 919 | 6 | 6 |
| `a_adui` | 49,191 | 42,756 | 3,589 | 1,978 | 868 | 0 | 17 | 16 |
| `pfserver` | 42,642 | 41,331 | 6 | 1,266 | 39 | 0 | 10 | 10 |
| `examcardseditor` | 33,096 | 16,436 | 3,798 | 11,962 | 560 | 340 | 8 | 7 |
| `bootdvdburner` | 28,763 | 28,763 | 0 | 0 | 0 | 0 | 3 | 3 |
| `datamonitoringviewer` | 24,659 | 20,129 | 3,536 | 848 | 53 | 93 | 15 | 14 |
| `p_qmui` | 22,718 | 5,230 | 16,099 | 498 | 891 | 0 | 16 | 15 |
| `dataexportservice` | 18,762 | 18,107 | 0 | 0 | 655 | 0 | 2 | 2 |
| `q_phdis` | 17,476 | 13,756 | 2,524 | 1,085 | 111 | 0 | 16 | 15 |
| `patcom` | 17,436 | 3,512 | 484 | 377 | 13,051 | 12 | 10 | 10 |
| `ecplanscanhost` | 16,924 | 16,921 | 0 | 0 | 0 | 3 | 8 | 7 |
| `w#wp` | 16,701 | 13,797 | 0 | 174 | 2,730 | 0 | 2 | 2 |
| `interactiveviewerparent` | 15,820 | 15,781 | 0 | 0 | 0 | 39 | 7 | 6 |
| `datmonsaver` | 13,944 | 13,794 | 0 | 0 | 150 | 0 | 16 | 15 |
| `scp` | 12,645 | 8,177 | 4,220 | 210 | 38 | 0 | 12 | 11 |
| `aecontroller` | 12,446 | 484 | 0 | 6 | 11,956 | 0 | 8 | 7 |
| `psaservice` | 11,886 | 4,720 | 0 | 2,440 | 4,726 | 0 | 3 | 3 |
| `aswcheck` | 11,683 | 11,271 | 404 | 0 | 8 | 0 | 17 | 16 |
| `recenv` | 11,423 | 11,423 | 0 | 0 | 0 | 0 | 13 | 12 |
| `spe` | 11,212 | 6,564 | 4,472 | 0 | 176 | 0 | 8 | 8 |
| `sessioncontroller` | 9,004 | 8,813 | 0 | 0 | 152 | 39 | 7 | 6 |
| `scuui` | 7,709 | 4,282 | 3,167 | 260 | 0 | 0 | 8 | 7 |
| `centrallogutility` | 6,511 | 5,847 | 664 | 0 | 0 | 0 | 12 | 11 |
| `applicationcontroller` | 6,198 | 2,933 | 3,067 | 176 | 0 | 22 | 8 | 7 |
| `uiserver` | 5,989 | 5,861 | 0 | 0 | 0 | 128 | 8 | 7 |
| `v_av` | 5,299 | 389 | 4,836 | 0 | 74 | 0 | 9 | 9 |
| `autovoicesettings` | 5,090 | 2,069 | 2,857 | 164 | 0 | 0 | 7 | 6 |
| `mrbootstrap` | 4,645 | 3,581 | 823 | 0 | 241 | 0 | 16 | 15 |
| `psacontrol` | 4,413 | 1,309 | 0 | 0 | 3,104 | 0 | 7 | 7 |
| `systemtray` | 4,127 | 884 | 3,067 | 176 | 0 | 0 | 8 | 7 |
| `interactiveviewer` | 3,960 | 2,556 | 824 | 0 | 580 | 0 | 17 | 16 |
| `imageorientation` | 3,632 | 611 | 2,857 | 164 | 0 | 0 | 7 | 6 |
| `contrastadmin` | 3,554 | 533 | 2,857 | 164 | 0 | 0 | 7 | 6 |
| `remotesoftwareinstallation` | 3,162 | 2,630 | 464 | 0 | 68 | 0 | 8 | 8 |
| `scannerstateserver` | 2,882 | 2,692 | 0 | 178 | 12 | 0 | 8 | 7 |
| `gvhcserver` | 2,455 | 804 | 0 | 14 | 836 | 801 | 8 | 8 |
| `a_scup_acprocess` | 2,447 | 2,447 | 0 | 0 | 0 | 0 | 5 | 4 |
| `philips.service.remotetools.rem` | 2,302 | 2,302 | 0 | 0 | 0 | 0 | 2 | 2 |
| `postprocinfraservice` | 2,236 | 248 | 768 | 44 | 0 | 1,176 | 6 | 5 |
| `gyro` | 2,134 | 990 | 1,098 | 0 | 46 | 0 | 5 | 5 |
| `idlruntime` | 2,126 | 1,602 | 500 | 17 | 7 | 0 | 15 | 14 |
| `sc_serviceshost` | 1,938 | 1,938 | 0 | 0 | 0 | 0 | 8 | 7 |
| `p_vtem` | 1,701 | 1,547 | 0 | 48 | 106 | 0 | 9 | 9 |
| `sttservice` | 1,611 | 1,279 | 249 | 83 | 0 | 0 | 8 | 7 |
| `q_nadis` | 1,589 | 1,497 | 0 | 0 | 92 | 0 | 16 | 15 |
| `reconconfig` | 1,356 | 1,117 | 0 | 0 | 112 | 127 | 13 | 12 |
| `healthviewercmd` | 1,110 | 826 | 0 | 284 | 0 | 0 | 6 | 5 |
| `<w>.` | 1,098 | 1,095 | 0 | 0 | 0 | 3 | 2 | 2 |

## 6. The ignore list (Q14) and console echo (Q15): emit nothing

| Rule | Wording tested | Type | Rows | Sys | Sites | Share of E/W/F rows |
|---|---|---|---|---|---|---|
| `ign_resp_sensor` | `MAOBJSY_M(get_resp_samples): could not get any RESP samples` | W 288,152 | 288,152 | 8 | 7 | 20.5% |
| `ign_alertservice_xml` | AlertService `The root element is missing` | E 106,552 | 106,552 | 6 | 6 | 7.6% |
| `ign_support_connect` | `Philips Support Connect(Logs)` | I 698,575, W 94,333, E 21 | 792,929 | 2 | 2 | 6.7% |
| `ign_ipc_buffer` | `IPIPCMSG_get_string: string buffer is too small` | W 74,796 | 74,796 | 8 | 7 | 5.3% |
| `ign_sw_options` | `Options::SetOptions Warning: Input SW option vector empty` | W 16,895 | 16,895 | 7 | 6 | 1.2% |
| `ign_am_button` | `AIBo(H_PCSW_AIBO_EVENT_HANDLER_AM): Pressed / Released AM Button` | E 12,779 | 12,779 | 8 | 7 | 0.9% |
| `vx_console` | `VXWORKS(CONSOLE)` (E rows: spectrometer console echo) | E 16,142, I 36 | 16,178 | 9 | 9 | 1.1% |

Together: 43.3% of all E/W/F rows.

## 7. Totals by class

| Class | Rows | Share of rows | E/W/F rows | Share of E/W/F | Templates |
|---|---|---|---|---|---|
| trace | 61,303,707 | 90.54% | 1,929 | 0.1% | 109,042 |
| continuation | 1,973,678 | 2.91% | 108,023 | 7.7% | 3,291 |
| ignore | 1,292,103 | 1.91% | 593,528 | 42.2% | 168 |
| recon | 1,011,097 | 1.49% | 0 | 0.0% | 55 |
| dump | 567,926 | 0.84% | 245,122 | 17.4% | 869 |
| thermal | 356,416 | 0.53% | 0 | 0.0% | 4 |
| ewf | 333,918 | 0.49% | 333,918 | 23.7% | 5,567 |
| shim | 328,686 | 0.49% | 0 | 0.0% | 64 |
| magnet | 202,663 | 0.30% | 0 | 0.0% | 440 |
| prep | 192,984 | 0.29% | 0 | 0.0% | 30 |
| connectivity | 89,666 | 0.13% | 89,666 | 6.4% | 26 |
| use | 22,254 | 0.03% | 0 | 0.0% | 13 |
| console | 16,178 | 0.02% | 16,142 | 1.1% | 136 |
| hw | 9,756 | 0.01% | 9,756 | 0.7% | 33 |
| coil | 6,989 | 0.01% | 6,989 | 0.5% | 1 |
| physio | 1,312 | 0.00% | 1,312 | 0.1% | 2 |
| error | 411 | 0.00% | 411 | 0.0% | 3 |
| fatal | 272 | 0.00% | 272 | 0.0% | 2 |

**Mapped** (a row emits a fact): 2.99% of all rows, 31.4% of E/W/F rows. **Ignore + console:** 1.93% of rows. **Continuation:** 2.91%. **Trace / shim / magnet chatter** (I / S rows counted only in the daily subsystem totals): 91.32%.

## 8. Magnet event tables (`mag.philips_mri_rmmu_magnet`, `log.stt_magnet`)

Both tables re-read whole files on every capture (plan §1.4: 27 and 6.7 copies per row), so everything below is **content-deduped**: one event = one distinct (system, device time, fields). Hospital, serial and reference fields were never selected; STT `message` was never selected.

**RMMU magnet events** (`sql/21_rmmu_magnet_events.sql`, `sql/21b_rmmu_recent.sql`; rows captured 2026-07 → now):

| Event | Description | Deduped events | Sys | Sys-days | Device dates | Rule |
|---|---|---|---|---|---|---|
| 01 / 02 | `RT_ON` / `RT_OFF` | 19 / 19 | 4 | 9 / 8 | 2020-04 → 2026-02 | `pmr.magnet_event` |
| 03 / 04 | `HM_ON` / `HM_OFF` | 10 / 10 | 4 | 9 / 8 | 2020-04 → 2026-02 | `pmr.magnet_event` |
| 05 / 06 | `FLD_ON` / `FLD_OFF` (field ramp) | 5 / 12 | 4 / 3 | 5 / 7 | 2020-04 → 2026-02 | `pmr.magnet_event` |
| 07 / 08 | `PR_LO` / `PR_HI` (pressure) | 587 / 2,480 | 6 / 11 | 9 / 28 | 2020-02 → 2026-05 | `pmr.magnet_event` |
| 09 / 10 | `HB_ON` / `HB_OFF` | 1 / 1 | 1 | 1 | 2020-04 | `pmr.magnet_event` |
| 11 | `ERDU` | 2 | 1 | 1 | 2026-01 | `pmr.magnet_event` |
| 12 / 13 / 14 | `LHe1` / `LHe2` / `BH_PWR` (He level sensors 1 and 2, bath heater power: one triple per record) | 575 each | 13 | 546 | 2020-03 → 2026-12 | value series: Magnet Health owns He level (plan Q1); not a fact |

- The files hold the magnet's **history back to 2020**: the 531 k stored rows are 4,871 distinct events.
- **Since 2026-07-01 (device date) the only events are 54 `LHe1` / `LHe2` / `BH_PWR` triples on 13 systems** (about one per system-month). No field, pressure or heater event since 2026-05-19.
- So `pmr.magnet_event` is rare but the only field-ramp / pressure history (Q22). Event 12 vs 13 is answered by the description: two He level sensors (plan §5 item 2, in part).

**STT magnet self-tests** (`log.stt_magnet`; `sql/22_stt_vocab.sql`, `sql/22b_stt_failed.sql`):
- About 70 MMU tests (`header_1` label, `header_2` key, e.g. `MMU: Magnet pres. level [hPa]` / `MMU_pressure`, `MMU: Overpressure (DPS)` / `MMU_overpressure_result`, `MMU: Helium level [%]`), on 18 systems, device dates 2013-12 → 2026-12 (the file holds history too).
- `test_result` is `Passed` (242,006 deduped rows in the top 80 shapes) or `Error` (86 rows, 10 tests). **Since July: 38 `Error` rows** (`Pressure control mode` 25 on 1 system, `High magnet pressure` 8 on 3, `Compressor temperature` 4 on 4, `Overpressure (DPS)` 1).
- Magnet Health reads `mag.stt_magnet` (He level, pressure, boil-off values), not the test results, so `pmr.magnet_selftest` would be new (Q23).

## 9. `group_1` (an 8-character component tag)

Empty on 76.5% of rows. 61 values; it repeats the subsystem's own area (`CDAS` on SCANNER, `PARS_GRP` on oc-scan-engine, `EXAMCARD`, `USERLOG`, …), so it adds no key the family lacks. Not used in v1. Top values (2+ sites): `CDAS` 9,633,072 (17 sys), `PARS_GRP` 3,158,462 (17 sys), `Performa` 608,161 (18 sys), `SingleSc` 513,070 (17 sys), `EXAMCARD` 344,042 (8 sys), `CommandD` 329,443 (17 sys), `H_PASS_S` 303,038 (17 sys), `USERLOG` 253,344 (17 sys), `ScanEngi` 124,480 (17 sys), `ReconPro` 116,233 (8 sys), `DMI` 92,561 (9 sys), `DMICOM` 70,712 (9 sys), `H_PCSW_C` 58,204 (8 sys), `ReposDlg` 52,854 (17 sys), `DASPROXY` 41,422 (17 sys).

## 10. Checks

| Check | Result | File |
|---|---|---|
| Mask tests (synthetic names, MRNs, accession numbers, birth dates, DICOM names and UIDs, IPv4 / IPv6 / MAC, FQDNs, AE titles, UNC and user paths, serials, tokens) | 9 tests, 9 pass, 0 fail (48 synthetic cases) | `test_mask.js` |
| Classifier tests | 4 tests, all pass | `test_mapping.js` |
| Raw sample (2% of 12-09 12:00–18:00 captures, 87,580 rows, 13 systems): (a) the rule on the masked raw text = the rule on the masked SQL template | 0 differences | `out/25_validate_raw.txt` |
| … (a2) the cross-site guard changes a rule or a named fact | 4 rows, where a rule's word (`VXWORKS`, `Worklist`) was at one site in this 6-hour sample (in the full sample days these rules match at 7–9 sites, §4); on 39 more rows only the family label of a severity dim changes (Q19's `other`). The runtime has no guard: rules read raw rows in memory (Q21) | `out/25_validate_raw.txt` |
| … (b) SQL light mask = JavaScript `light()` | 0 differences | `out/25_validate_raw.txt` |
| … (c) residual sensitive value after `mask()` | 0 | `out/25_validate_raw.txt` |
| … (d) raw rows with a PHI-like pattern (quoted text, "patient", IPv4, DICOM UID, UNC / user path, e-mail): quoted 7,216, ipv4 2,266, dicom_uid 549, patient_word 2,742, unc_path 25, email 2, user_path 3; still matching after the mask | 0 | `out/25_validate_raw.txt` |
| Every stored template, subsystem, group and family in `out/10_*`, `out/11`, `out/13` (3,185,088 fields): residual sensitive values | 0 | `out/27_residual_scan.txt` |
| `pmr.scan` = one row per scan job: acquired-scan rows vs distinct `SingleScanJobID` per system, 12-09 | equal on 10 of 13 systems; 2–18% more rows on the 3 whose captures span two device days (a job id can repeat) | `out/23_scan_ids.tsv` |
| `pmr.scan` per system, 6 days | 17 of 18 systems (SME09713 near-silent); `ScanSet … AcqCompleted` only on the 8 newer systems; `Recon output in db` ≈ images on those 8 but ≈ scans on the other 9, so `pmr.recon_job` is not comparable (watch list) | `out/12_metrics_by_system.tsv` |
| Gradient values parse (12-09, all 13 systems) | 4 temperatures per `hotspot max temps` line (°C; line max 25.0–65.1, median 25.4–26.6), 3 loads per `max loads` line (%; line max 0–101.0) | `out/24_thermal_values.tsv` |
| E / W / F rows vs bursts (distinct system, subsystem, process, device second; 11-11 and 12-09) | E 115,479 rows = 57,062 bursts (2.0×); W 272,444 = 57,847 (4.7×); **F 7,104 = 418 (17×)** | `out/26_bursts.tsv` |
| Alert-processor log models on logcurrent (`alert.models`) | 4 phrases: `GRADDUMP`, `AESCSTATE: Insufficient Helium overpressure`, `AXHECON: Insufficient overpressure too LOW`, `Cryocompressor General fault still seen` (high; 35 systems enabled). In the sample only the cryocompressor phrase occurs (17 E rows, 2 systems, counted by `ewf`); insights do not alert on them (the alert processor does) | `out/20_alert_models.tsv` |
| Every rule matches rows | see §4 (rules with 0 rows: none) | `out/11_classified.tsv` |

## 11. Questions for MRI-2a (Q11–Q25) — AGREED 2026-12-28 (the recommendation in each)

Numbered after the plan's Q1–Q10 (§3 there). Counts are rows in the 6 sample days unless stated.

### Q11. The code key (settles plan Q4)
- `code_1` / `code_2` are **the Windows process id and thread id** of the writer, not a message code (§0): 684,050 of 684,050 (`out/01_code_shape.tsv`) of hex `code_1` values are multiples of 4; a subsystem keeps one id per process run and gets a new one after a restart (117 of 137 subsystems seen on 3 sample days changed id; `out/04_pid_stability.tsv`); the same value on two systems is chance.
- The message's own prefix is stable: 553 (type, subsystem, family) keys seen at 2+ sites carry 87.2% of the E/W/F rows that count; masked templates at 2+ sites carry 81.8%.

**Recommended: key = (normalised subsystem, family); the masked template only for drill-down in the viewer, never as a metric dim. `code_1` / `code_2` are never read by insights.**
- Not chosen: `code_1/code_2` as the key (process ids: per run, per system).
- Not chosen: the full masked template as the dim (5,634 templates, many carrying scan names, parameter values and site wording, so the dim set would grow without bound).
- Not chosen: `(subsystem, event_type)` only, the plan's interim rule: it cannot tell a DICOM export failure from a UI glitch in the same subsystem.

### Q12. Severity metrics
- E 630,619, W 748,488, F 27,961 rows. F rows come almost only from a few systems and are mostly multi-line dumps (§10, Q13).

**Recommended: three metrics, `pmr.error`, `pmr.warning`, `pmr.fatal`, dim = `<subsystem>|<family>`.** Findings read errors and fatals; warnings are shown, not alerted on.
- Not chosen: one metric with the type as a dim (chronic warnings would drown errors in a storm rule, as CV Q12).

### Q13. Multi-line messages and dumps: count lines or events?
- Continuation lines (`>` …, a wrapped message): 1,973,678 rows. Spectrometer dumps (`SUSPEND_MONITOR(DUMP)`) and .NET exception traces write one F / E row per line.
- DICOM dataset dumps (`<tag> <tag> <attribute> { value }`, braces, bare values; SCU and ProcessingService): 567,926 rows, 245 k of them typed E. They would be the largest "error" source, and their values are patient data.
- Sample days 11-11 and 12-09: E 115,479 rows are 57,062 process-second bursts (2.0×), W 272,444 are 57,847 (4.7×), **F 7,104 are 418 (17×)** (`out/26_bursts.tsv`) (§10).

**Recommended: continuation lines and DICOM dumps emit nothing (the head line counts; dump values are never read); a spectrometer dump counts once (its `Task … is suspended` line); other E / W / F rows count as lines, and derive adds a second count of bursts (distinct process × device second) for findings.**
- Not chosen: lines only (one dump of 270 lines would read as 270 fatals).
- Not chosen: bursts only in the extract (needs state across batches; derive can do it from facts).

### Q14. The ignore list
- `MAOBJSY_M(get_resp_samples): could not get any RESP samples from sensor` (W): 288,152 rows, 20.5% of E/W/F rows: the respiratory sensor is not connected, on every scan without it.
- AlertService `The root element is missing` (E, XML load failure, constant): 106,552.
- `Philips Support Connect(Logs)` (remote-service client chatter, W / I, 2 sites): 792,929.
- `IPIPCMSG_get_string: string buffer is too small` (W): 74,796; `Input SW option vector empty` (W): 16,895; AM button pressed / released logged as E: 12,779.

**Recommended: ignore all six (emit nothing) until field service says otherwise; the viewer lists them with counts so a change is visible.** Together with the console echo (Q15) they are 43.3% of E/W/F rows.
- Not chosen: keep them as errors / warnings (they would dominate `pmr.warning` and every storm rule).

### Q15. VxWorks console echo logged as E
- `VXWORKS(CONSOLE)` rows are the spectrometer's console (boot, link and DMA messages, most say `INFO`), written with type E: 16,178 rows on 9+ systems.

**Recommended: emit nothing; `VXWORKS(EXCEPTION)` stays an error and feeds `pmr.spectrometer:exception`. A boot count from the console stays on the watch list.**
- Not chosen: count them as errors (they are not).

### Q16. What counts as use
- `SingleScan ChangesState from Measuring to AcqCompleted` (oc-scan-engine, S) is on 17 of 18 systems, both generations (13,294 rows), one row per scan job id (equal to distinct job ids on 10 of 13 systems on 12-09, `out/23_scan_ids.tsv`, §10).
- `ScanSet ChangesState … AcqCompleted` exists only on the 8 newer systems; `Recon output in db` is one per image there but one per scan on the other 9 (§10), so neither compares across the fleet. `Image produced` (RECON) is on every system.

**Recommended: v1 use = `pmr.scan` (acquired scans), `pmr.scan_aborted` and `pmr.image` (reconstructed images).** `pmr.scanset`, `pmr.recon_job` and exams stay on the watch list.
- Not chosen: `Recon progress` or `Scan progress` lines (several per scan).
- Not chosen: `pmr.scanset` / `pmr.recon_job` in v1 (one generation only, or a different meaning per generation).

### Q17. Gradient thermal load
- `hotspot max temps[n]: x deg …` and `max loads[n]: x% …` (oc-scan-engine, I) on every system: 135,680 / 220,736 rows; the numbers parse (4 temperatures and 3 loads per line on all 13 systems on 12-09; line max 25.0–65.1 °C and 0–101.0%, `out/24_thermal_values.tsv`, §10).

**Recommended: two value series, `pmr.gradient_temp` (°C, the line's max) and `pmr.gradient_load` (%, the line's max); derive keeps the daily max and p95.** Normal bands are a field-service question.
- Not chosen: count lines only (the value is the signal).

### Q18. Software generations
- Two generations log partly different families: 8 INGENIA systems have `GantryHostService` and `ScanSet` lines; 9 systems (INTERA, ACHIEVA, PANORAMA, one INGENIA) do not (§0). Many §3 families show "8 systems / 7 sites" for that reason. `Recon output in db` means one image on the first group and one scan on the second.

**Recommended: v1 metrics use only markers present on every generation (oc-scan-engine, RECON, SCANNER, the severity metrics); the viewer marks a system's generation (it has / has not the Examcards layer) so missing Examcards counts are not read as silence.**

### Q19. Family dims: a guard against free text
- Families come from message text. 1,013 severity keys, 553 at 2+ sites.

**Recommended: an allow-list generated from this inventory (families seen at 2+ sites), stored in `rules.js`; anything else gets dim `<subsystem>|other`, and the viewer lists `other` counts so the list can grow by review.** The dim is a family, never a template.
- Not chosen: families derived live (a typed name in a message's first words would become a dim).

### Q20. Information and Status rows (plan Q6)
- I + S are 97.9% of rows.

**Recommended: the extract stores per day only `(subsystem, event_type) → rows` for I / S; named I / S rules (§4) emit facts. No template counts are stored.**
- Not chosen: per-day template counts (a large, text-derived dim set; Q19).

### Q21. The mask in the runtime
- `mask.js` (tested on synthetic PHI) plus the cross-site guard are what make this inventory safe to print.

**Recommended: the runtime never stores or prints text; rules test raw rows in memory and emit fixed dims. `mask.js` is kept for tooling (the viewer's drill-down of allow-listed templates and future inventories).**
- Not chosen: store masked templates in `insight.*` (a mask is a filter, not a guarantee).

### Q22. RMMU magnet events (plan Q1, Q2)
- Deduped, `rmmu_magnet` holds 4,871 distinct events back to 2020 (§8). Since 2026-07-01 (device date) only 54 `LHe1` / `LHe2` / `BH_PWR` triples (monthly, 13 systems); the last field (`FLD_ON` / `FLD_OFF`) event is 2026-02-02, the last `PR_HI` 2026-05-19.

**Recommended: `pmr.magnet_event`, dim = the event name (01–11; the 12/13/14 triple is a value record Magnet Health already covers), from content-deduped rows, including the history back to 2020 on the first run.** Rare, but the only field-ramp and pressure history; findings (CV-4 style) can name a ramp or a pressure-high episode. Units and thresholds are plan §5 field-service questions.
- Not chosen: wait for the parser fix (the content is intact, only repeated).
- Not chosen: leave RMMU out of v1 (no other source has the ramp history).

### Q23. STT magnet self-tests (`log.stt_magnet`)
- About 70 MMU self-tests per run, each `Passed` or `Error`, on 18 systems (§8). Since July: 38 `Error` rows (`Pressure control mode` 25 on 1 system, `High magnet pressure` 8 on 3, `Compressor temperature` 4 on 4, `Overpressure (DPS)` 1). Magnet Health reads the STT values, not the results.

**Recommended: `pmr.magnet_selftest` in v1, dim = the test key (`header_2`, a fixed list of about 70 product keys), value 1 per `Error`, from content-deduped rows; `Passed` runs are counted per day for coverage.** It is small and names the failing test.
- Not chosen: leave STT to Magnet Health (it reads the values, not the pass / fail results).

### Q24. Hardware, coil, physiology and connectivity facts
- `DAS(Device) … Hardware Error` 836; `FEK is powered down` 8,920; `receivers NOT WARMED UP` 6,989; ECG / PPU battery low 1,312; worklist 10,210, DICOM export 79,448, other DICOM failures 8.

**Recommended: keep them as named facts on top of the severity metric (§1), so findings can name the cause.** Their meaning (FEK, DAS) is a field-service question.

### Q25. The v1 list as a whole
**Recommended: accept §1 as v1 and §2 as the watch list.** Mapped rows (a fact is emitted): 2.99% of all rows, 31.4% of E/W/F rows.

## 12. For the main plan
- **Q4** is answered by Q11 here (the key is `(subsystem, family)`; `code_1` / `code_2` are process / thread ids).
- **Q6** is refined by Q20; **Q5** by Q19 and Q21.
- Field-service list (plan §5) gains: the ignore list (Q14), FEK / DAS / receiver warm-up meaning (Q24), gradient temperature and load bands (Q17), which console line marks a spectrometer boot (Q15).

