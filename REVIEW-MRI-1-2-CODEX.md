# Philips MRI review · MRI-1b, Q10, migration 013 and MRI-2

**Request changes before deployment.** Two paths can lose source records or disclose free text in run logs. The verification totals also cover fewer metrics than the exit criterion requires.

Reviewed Philips `e444ddd..a45a025` on `DEV` and GE `2b44d41..67b2986` on `dev`. Both required commit subjects match. Examples below use synthetic inputs or refer to fixtures by position. Paths under `migrations/` refer to GE. Evidence scripts are under `mri1b/integrity/scripts/`.

## P1

### 1. RMMU acknowledges unread files and can lose the only copy of a record

`jobs/Philips/MRI/rmmu_magnet.js:80–90,173–191,219–228`, `rmmu_{short,long}_cryogenic.js:79–89,182–189,217–225`

I ran the magnet job with four files in order. A and D were valid, B threw a transient `EIO` on read, and C was empty. There were two inserts and the cache advanced through **A, B, C, D**. If B holds the last available copy of a record absent from A and already aged out of D, fixing the read error will never recover it through normal capture.

`storing` is true only around `db.any`. A rejection there correctly stops the loop. Reads, mapping and SQL construction all run with it false and are treated as parse failures. Even a completely unmatched file passes because `matchAll` returns a truthy iterator. A malformed header, a partially copied file or a dropped invalid date can also cost a unique record.

Stop and retry operational failures, including preparation of the insert. Allow progress past confirmed bad input only with a durable record of rejects and a replay path. Count zero matches separately. After catch-up, compare the missing content keys again. Test read and SQL-construction failures in all three jobs.

### 2. A malformed logcurrent row can still put message text in the run log

`parse/parsers.js:29`, `jobs/Philips/MRI/logcurrent.js:17–18,129,183–184,208–216`, `utils/logger/log.js:40–63,81–87`

I passed the real job a single dated D/I row with a one-token subsystem, two hyphens in place of the numeric codes, a punctuation-delimited synthetic marker and four word tokens. The parser expanded its unrestricted subsystem capture until it found two word tokens it could use as codes. **The marker appeared in the success note's first-row subsystem.** The same projection is used for the last row and invalid dates. Remove the raw subsystem from notes or project only reviewed values. Test the serialized events with malformed fields.

The ordinary MRI message and CV memo/description fields are excluded from the new projections. CV's rejected-record head stops after the first three fields. Two other paths still bypass that protection.

- The MRI catch above and `jobs/Philips/CV/{eventlog.js:243–246,lod_eventlog.js:299–301}` forward errors unchanged. A database rejection whose primary message quotes a synthetic marker retains it in the serialized stack, which I reproduced with the logger. A stackless object with a query is retained whole. A separate PostgreSQL detail or query property alone is ordinarily absent from a standard stack. Use an operation name, validated error code and row position for these errors. Avoid printing the raw error too.
- `jobs/Philips/MRI/stt.js:54–68,93–106` stores any unmatched nonblank line, or the entire line and groups for a bad date. One arbitrary malformed line suffices. Normal self-test content gives no guarantee about rejected input. Use length, line number and validated fields here too.

## P2

### 1. A raw prefilter can discard a valid masked match

`insight/philips_mri/{mask.js:74–77,rules.js:167–179,load.js:65–69,extract.js:58}`

Insert one unmatched double quote after the second letter of the needle in the S-type physiology fixture in `test/rules.test.js:116–120`. I got a `pmr.physio` fact from direct classification and false from `passes_prefilter`. The raw SQL substring is also absent. Masking removes the quote and rejoins the word. Both filters need a conservative fallback for inputs that normalization can join. Test the implication from a kept fact to SQL selection and JS acceptance. Searching a rule's source code for its needle misses this case. SQL space trimming and JS whitespace trimming also differ for a tab-padded E.

### 2. The suspension rule breaks the severity identity on an existing fixture

`insight/philips_mri/{rules.js:74–75,verify.js:40–44,80–90,107–119}`

Use just the I-type suspension fixture from `test/rules.test.js:118` in one dated group. It emits both `pmr.fatal` and `pmr.spectrometer`. Verification counts one severity source against zero E/W/F rows. A W variant also becomes fatal. Keep the spectrometer event and gate severity by source type, or explicitly define and independently count the intended override. Resolve this in the agreed mapping and its evidence together.

### 3. Gradient maxima include unrelated numbers

`insight/philips_mri/{rules.js:156–161,verify.js:19,25–26}`

Append a separate numeric annotation of 999 to the positive gradient fixtures. Both maxima changed from 3 to 999. Every number after the first delimiter competes, including an unrelated identifier. SQL uses the same broad maximum, so agreement can preserve the error. Parse only the expected channels and units, reject incomplete or ambiguous payloads into `gradient_unparsed`, and test extra numeric suffixes, partial lists and decimals independently.

### 4. Verification misses entire metrics, and can also report false differences

`insight/philips_mri/verify.js:11–29,62–90,107–119`, `test/verify.test.js:9–25,41–47`

For one E worklist source, delete its connectivity fact and replace its error with a fatal in a different family. The distinct severity count stays one. I confirmed the remaining fatal cell produces zero comparisons and the identity passes. A second severity on the same source also disappears under `DISTINCT`. The eight named pairs plus trace omit all severity dimensions, connectivity, spectrometer and the DAS hardware dimension. The saved 528-group run contains connectivity, so the 766 matching cells cannot certify all its output.

Conversely, change the positive scan fixture to E. The classifier takes the earlier severity rule and returns only an error. The SQL scan predicate still counts a scan. The independent predicates need first-match exclusions. Compare the full expected and actual key union, test mutations per metric and dimension, and check severity membership and multiplicity per source. Report any remaining unverified scope explicitly. SQL never calls the JS classifier, but importing the time bounds from `extract.js` loads rules and mask transitively and shares any range bug. Pin the expected boundaries independently.

### 5. Verification differences return a successful process status

`insight/philips_mri/cli.js:102–109`

With one expected scan and an empty stored result, stubbed `verify` printed one difference and returned 0. The dry run does the same. Automation checking the exit code accepts a failed comparison. Preserve the report and return nonzero for cell or identity differences. Test both commands with a mismatch in each check.

### 6. The STT constraint accepts a missing test outcome

`migrations/013_philips_mri_schema.sql:164–166`, `migrations/test/m013.test.js:144`

Take a valid STT magnet fact with a fresh 32-byte hash, `source = 'stt_magnet'` and `metric_key = 'pmr.magnet_selftest'`. Set `value_num` to NULL. The RMMU branch is false and the STT branch evaluates to unknown. PostgreSQL accepts unknown in a CHECK. Require `value_num IS NOT NULL` in the STT branch. Exercise NULL, 0, 1 and 2 against the database. The string assertion currently pins the faulty expression.

### 7. A batch can commit conflicting views of the same group

`insight/philips_mri/load.js:158–161,254–258`

At the default READ COMMITTED isolation level, let one I image row be visible to the aggregate query and commit a second between the two reads. Feeding these results to `build_group` produced one row read, one trace and two images. This inconsistent result can commit with the watermark. A later pass can repair it if the group is rediscovered. Use one repeatable-read snapshot per write batch and test a concurrent chunk commit between statements.

### 8. Late commits age out of the only repair window

`insight/philips_mri/load.js:37–41,53–56,274–286`, plan §§8.1, 9.2–9.3

Start at 99. Transaction A holds id 100 while B commits 101. A normal pass can reach 101 before A commits. If reconciliation next succeeds four days later, A is below the watermark and outside the three-day capture window. Even a short initial delay suffices. A timely daily reconciliation repairs this case, but ordinary capture lag does not bound outages. Track the last successful coverage and extend the next scan after a gap, with a manual historical repair option.

The planned magnet reader has the same problem even without an outage. Append one STT result with id 100, let 101 commit first, then append only new data. STT reads a byte delta, and RMMU advances by filename. Neither guarantees another copy. Include reconciliation or a bounded replay with coverage checks in that future reader.

### 9. Limiting batches still plans the entire backlog and can crash

`insight/philips_mri/load.js:37–51,87–99,242–246`

I supplied 150,000 one-row groups with increasing ids, `batch_rows = 1` and `max_batches = 1`. The first `Math.min(...rest.map(...))` threw `RangeError`. Repeated suffix copies also make planning quadratic for small batches. The candidates are sorted, so use the next candidate's minimum directly. On an empty watermark even `--batches 1` lists, recounts and looks up the full history first. Bound discovery as well, or guard initial use until the throttled backfill has established coverage.

### 10. A NUL inside the cached timestamp still breaks the pointer

`data_acquisition/Philips_MRI_Monitor.js:78–119,129–148,163–180`, `read/sh/get_monitor_delta.sh:8–10`, `jobs/Philips/MRI/insert_jsonb_data.js:75–87`

I ran the shell reader on two synthetic timestamps. With a clean first timestamp it returned one line. With a NUL between the minute digits of that timestamp it returned zero. Redis, tail and note strings are cleaned, but awk compares against the original bytes. The null-delta branch then caches the second line without ingesting it. Normalize the comparison on both sides and distinguish a missing anchor from a matched end of file. Remove the second hard-coded historical awk search, which can append a second unrelated suffix.

### 11. The integrity evidence does not establish full file equality

Plan §§7.1–7.2 and the evidence scripts

| Check | Input that passes despite a gap | Scope or correction |
|---|---|---|
| `lc_file_hours.js:13–29`, `lc_compare.js:14–28`, `lc_tail.js:23–38` | File A,B and DB A,A in one complete hour | The union catches missing hours, but equal counts can conceal substitution. The tail ends at the stored maximum. Compare record multiplicities through an independently known file boundary. Late starts in DB alone cannot establish device shutdown. |
| `mon_cmp.js:21–37` | File A,B in time order, DB A only | The multiset comparison ends at A. An empty stored window can even yield zero against zero. Use an independent capture boundary and flag absent pairs. The script reads `mag.philips_mri_json`. The aggregate table named at plan line 304 cannot support the stated comparison. |
| `rmmu_cmp.js:38–64` | Files A,A,B and DB A,B,B | Distinct membership and the copy histogram agree. Per-key copies differ. Compare counts per key over matching scopes before claiming one DB copy per file. The file-to-DB direction uses scoped files and the reverse uses all available files. |

`stt_cmp.js:24–65` checks scoped file content against log keys, DB keys against available files and the three derived fields against the log projection. These are distinct-content checks. The narrow-key counts support the proposed keys in this sample, with the documented truncated STT exception. Two records differing only in free text would intentionally collapse under the proposed STT hash. That is reasonable for Q23 outcomes if result fields remain in the key and future conflicts are counted. Excluding history is justified by the wrapping minute counter and 7,001 observed narrow-key conflicts.

### 12. Per-file notes are overwritten during catch-up

`jobs/Philips/MRI/rmmu_magnet.js:24,151–163,196–210` and both cryogenic loops, `utils/logger/log.js:50–63,81–87`

In the A–D run above, the initial note and every ordinary per-file note ended up naming D with one row, including empty C. The logger holds references until serialization. The test stub copies selected properties immediately. Emit a fresh compact object per event. Omit full header-bearing first and last rows, aggregate routine successes and bound files per capture. Hundreds of sequential reads, inserts, cache updates and full notes currently have no work or log-size bound.

### 13. Catalog preflight accepts visibility drift

`insight/philips_mri/load.js:179–204`, plan §8.3

I changed only `customer_visible` on the fatal catalog entry to true. `catalog_diff` returned success. All 16 metrics are designated internal. Compare that flag and fail apply if the facts relation is missing even when the reported schema version is 13. Currently that combination bypasses catalog comparison entirely.

## P3

### 1. Existing size and retry assumptions still allow loss or duplication

`data_acquisition/Philips_MRI_Logcurrent.js:163–175,205–217,275–301`, `redis/redisHelpers.js:38–50`, `jobs/Philips/MRI/{logcurrent.js:157–199,stt.js:36–43,160–173}`

- A quiet or recently restarted device can end a day with 100 bytes and write 150 after midnight before the next half-hour poll. Only the last 50 bytes are read. An equal-size replacement yields none. Both jobs share this path. An append from 150 to 180 after reading but before the Redis re-stat also acknowledges 30 unread bytes. Track file generation and the exact completed offset.
- With 1,000,002 logcurrent rows, let the first half commit and the second fail. A retry inserts the first 500,001 again with new source ids. The insight key cannot dedupe those. STT likewise has separate inserts, and a delta containing only self-tests with no derived readings attempts an empty second insert before either query runs. Use a transaction for related inserts and skip empty optional sets.

### 2. Missing RMMU cache names cause replay

`data_acquisition/Philips_MRI_Rmmu.js:95–97,119–148`, `redis/philips_monitoring.js:52–66`

With cached B removed and A,C on disk, `indexOf` gives −1 and both files are read, including previously stored A. A failed final cache write can also replay the last insert. This is pre-existing and nonblocking. Make a missing anchor observable and reconcile before broad replay.

### 3. Rollback after ingestion can leave a stale watermark

`migrations/013_philips_mri_schema.down.sql:8–15`, `insight/philips_mri/load.js:207–215,235–245`

Apply through id 500, roll down to 012, then reapply 013. Empty destination tables coexist with watermark 500 in shared job state. Ordinary apply skips the old history. Document a coordinated rebuild and watermark reset or refuse this state in preflight. The clean catalog round trip does not exercise populated job state.

### 4. Zone-free CLI times have two interpretations

`insight/philips_mri/cli.js:21,45–48`, `load.js:42–46`

With Node on Eastern time in December, `--to 2026-12-28T12:00` produced a default start of 15:00 UTC. A UTC database reads the end as 12:00 UTC, so the range is empty. Require a zone or normalize both endpoints to UTC before validation and SQL binding.

### 5. Existing public plans retain real identifiers

`PLAN-PHILIPS-MRI-INSIGHTS.md:19,84,164,180,186–187,193,251,282`, `PLAN-PHILIPS-MRI-INSIGHTS-CODES.md:42,672`

A device-id pattern scan found 15 and four occurrences respectively, already present at the base revision. The codes plan also contains example text. Replace identifying references with stable synthetic labels and review historical exposure separately. I found no confirmed new real identifier, site, serial or endpoint in the added lines. The rule fixtures contain message-shaped examples. A pattern scan cannot certify their provenance.

## Checks that held

- **57 targeted tests passed** across 11 files, including the MRI extract and parser tests, both changed CV loops and GE migration tests 012–013. Both diffs passed whitespace checks. The mapping block matches evidence lines 10–99 byte for byte, and the mask matches from the declaration of `function light(s)` onward.
- RMMU clears data per iteration and builds a fresh mapped array. With one valid new file the per-file cache lands on the same name as before. Null or zero previous size and shrinkage select the full-file branch. With a positive previous size and zero delta, logcurrent exits early and STT gets no data.
- Migration 013 declares 43 objects, 16 catalog entries and the scoped grants. Metric placement, gradient nullability and the 30 contiguous monthly partitions agree with the registry and the exclusive 2029-01-01 boundary. The extractor counts out-of-range aggregates as skipped and rejects out-of-range detail rows. All 24 up/down checksums for 001–012 matched the saved production ledger. The saved clean rehearsal supports catalog restoration.
- For a fixed set of visible append-only rows, the next unread minimum handles interleaving. Unchanged groups skip, rereads replace tallies and the fact key suppresses identical replays while allowing multiple metrics. A normal second apply still updates job state. The batch transaction includes its watermark, so a statement failure rolls back that batch while preserving earlier commits. System-only and reconciliation runs preserve the shared watermark.
- Apply requires both confirmations, takes a session advisory lock and checks the configured non-superuser and minimum version. I found no default write path. Dry run and verify use read-only repeatable-read transactions. Successful callbacks commit the read-only transaction, despite the plan's rollback wording.

This was an offline review with synthetic probes and saved evidence. I did not connect to production, run migrations or exercise live transaction failures. The saved 24-group and 528-group results show zero reported differences within the coverage described above.
