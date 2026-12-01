# Migration 010 Philips CV review

Reviewed 2026-12-01, following this repo's pointer handoff and the full handoff in
`/home/matt-teixeira/hep3/hhm_rpp_ge/REVIEW-010-PHILIPS-CV-HANDOFF.md`.
GE branch `dev` and `HEAD` both resolve to
**`dfd5dea7e48e2a232f33340e8e1adbf0ed9166d8`**, the requested commit.
Inspected `git log --oneline -3`, `git show dfd5dea`, and the relevant migration,
runner, catalog, loader, verifier, stage and API-view sources. Those source paths
below are relative to the GE repo. The design and earlier design reviews are in
this Philips repo.

**Result: no P1, P2 or P3 findings. No defect found in this commit blocks applying
010 on production once the existing release prerequisites are satisfied.** This
does not waive the five clean days, completed backfill, prior C1 deployment, or
owner-run production steps in the plan. This is the requested single review
round, against the agreed design rather than a reopening of its counting policy.

## P1

None.

## P2

None.

## P3

None.

## Basis and disposition of the six judgement calls

1. **Catalog categories and consumers.** The 17 inserted keys match the codes
   plan's v1 list. Their categories, value kinds, units, visibility, model flags
   and versions match §8.2 with the agreed Q39 mapping. In particular, temperature
   is an environment gauge in °C, counters are tube counters, and inventory is
   text inventory. `philips_cv_codes.viewer_group` can hold the separate viewer
   grouping. The inspected GE API views join catalog entries to their own daily
   or capability rows by metric key; inserting a `pcv.*` catalog row alone does
   not create a GE viewer row. CT's catalog checks use its positive key-family
   selectors; GE CV/MRI checks select their own prefixes. No category-driven
   consumer in the reviewed GE sources misclassifies these new rows as GE data.

2. **Shared catalog ownership.** `insight/load.js:118` constructs catalog DML
   from the supplied registry, with `ON CONFLICT (metric_key)` updates limited
   to those inserted keys. CV and MRI pass their own registries. The inspected
   writers contain no catalog-wide deletion or update that rewrites the Philips
   rows. MRI's stale-fact pruning acts on `ge_mri_facts`, not the shared catalog.
   The existing writer grant permits catalog DML, so Philips ownership is a code
   convention, as acknowledged in the handoff. The migration's plain INSERT
   also refuses a pre-existing conflicting key rather than adopting it; its
   transaction rolls back the preceding DDL on that failure.

3. **Facts, rebuilds, reports and wall time.**
   `migrations/010_philips_cv_schema.sql:25` includes `dim` in the unique key,
   retains occurrence multiplicity, and permits all five Q36 statuses. Different
   dimensions from one memo report and different numbered reports can coexist.
   There is no uniqueness constraint on the source pointer and no inbound FK
   preventing fact replacement. DELETE followed by INSERT in the same transaction
   can replace a changed value/status under the same key. The 32 contiguous
   monthly partitions cover `[2026-05-01, 2029-01-01)` without a default; a rebuild
   spanning a month boundary can address both partitions. The auxiliary tables
   hold per-stretch coverage and source-ID ranges, export reconciliation state,
   per-day accuracy and frozen-touch state, and daily aggregates as specified.
   The export-spans FK requires deleting/replacing spans in the appropriate
   order when an export row is replaced; it does not make the planned rebuild
   impossible. `timestamp` preserves the agreed device wall clock. Repeated
   fall-back seconds can occupy different occurrence numbers; the schema does
   not collapse them through a UTC conversion. Distinguishing their source
   views and assigning counts remains the extract's Q36–Q38 responsibility.

4. **C1 gate and the executing checkout.**
   `migrations/lib/philips_gate.js:8` resolves all three verifier modules relative
   to that module, independent of the shell's current directory. Only boolean
   `true` passes; a missing export or failed module load refuses 010. The call in
   `migrations/run.js:260` occurs after the plan is printed and before the
   object-existence checks or migration execution. It covers both `up` and
   `roundtrip`, since both construct `ups`; down does not require C1. The gate
   does not precede all state reads: `readState()` already checks migration
   history/checksums before the plan. That ordering does not insert catalog rows
   or bypass the gate.

   The GE entry point loads the insight stage through relative imports from the
   same checkout, consistent with applying from `/home/prod/hhm_rpp_ge` under
   §8.3. **The gate attests files in its process, not other running processes.**
   It can pass while another checkout or an already-loaded pre-C1 Node process
   still has older code. The prescribed prior C1 deployment and owner verification
   remain necessary; the handoff says C1 is already deployed. I did not inspect
   the production checkout, crontab or process state, and do not independently
   certify those deployment facts. No defect in the specified checkout gate was
   found.

5. **Down, foreign keys and contention.**
   `migrations/010_philips_cv_schema.down.sql:8` drops spans before exports, drops
   facts/daily before deleting their 17 referenced catalog keys, and relies on
   partition/owned-sequence dependencies for their removal. It uses no CASCADE
   and deletes no other catalog keys. Existing GE writers do not produce facts
   referencing those keys. Dropping populated Philips tables is the requested
   schema rollback, not preservation of extracted Philips data.

   Do not interpret the rehearsal's “no protected locks” as “locks only on new
   tables”: the FKs involve shared `insight.metric_catalog`, and down deletes
   rows there. GE catalog operations can contend with migration work. That table
   is inside the runner's permitted scope; the protected-lock check addresses
   objects outside that scope. The runner's five-second lock timeout and single
   transaction provide clean refusal/rollback on unresolved contention. The
   supplied evidence demonstrates restoration in the local rehearsal, not an
   absence of production concurrency. No concrete incorrect restoration or
   unavoidable GE-stage failure was found.

6. **PHI boundary.** The new tables have no description, memo, message,
   value-text or attrs payload column, and 010 inserts only fixed reviewed
   catalog text. There are no Philips API views in this migration. The text
   columns for codes, dimensions, categories, groups and labels, and the
   `exports.skipped` JSONB column, are not database-enforced allow-lists. Thus
   “no text column” means no raw source-text payload in the agreed contract,
   not that PostgreSQL would reject every arbitrary string. The planned extract
   must enforce reviewed/generic labels, typed dimensions and counts-only skip
   reports. This migration contains no source-reading writer that routes patient
   text into them; their ability to hold strings alone is not a demonstrated
   disclosure. Event hashes and source pointers remain internal under §8.6.

## Validation and limits

- **47/47 tests passed**, comprising all four files in `migrations/test/` and
  `insight/test/ct_scope.test.js`, including all eight migration-010 tests.
  They ran in one Node process from stdin. Before loading the suites, the
  harness substituted a no-op dotenv loader, refused environment-file reads,
  and blocked socket connections. The real verifier modules were used for the
  gate and C1 scope tests. No test files or harness files were written.
- Inspected the supplied `rehearse.sh`, `rehearse.log` and `stubs.sql` under
  `/home/matt-teixeira/philips_cv_evidence/cv12/m010/`; **did not execute them**.
  The log records the pre-C1 refusal, roundtrip restoration of 519 catalog
  objects, up `+145 -0 ~0`, 25 passing writer behavior checks, and populated down
  `+0 -145 ~0` leaving zero Philips catalog rows and relations. These are
  recorded PG14 results, not a fresh PG16 or production rehearsal. Catalog
  fingerprints describe object definitions, not a general checksum of table
  contents; the explicit DML and final row counts were also inspected.
- Verified the reviewed GE source paths have no diff from `dfd5dea` and that
  GE `dev`/`HEAD` still match the requested commit. The migration suite checks
  001–009 against the supplied applied-checksum constants; no new production
  checksum query was made. The handoff's broader 27-file test claim was not
  independently rerun.

No database, Redis or device connection; no `.env`, evidence `src/`, or
`out/db_*.json` read. No production number was needed to establish a finding,
so no additional production SQL is requested. Only this review file was written;
no commit.
