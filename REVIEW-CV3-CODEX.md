# Philips CV-3 review

Reviewed `DEV` at **`a4d9376f19ba97bf95c73e208998be3421d7b499`**
(“CV-3: Philips CV derive”), following `REVIEW-CV3-HANDOFF.md`.
This is the requested single design/code review round against plan §9 and
Q40–Q46. CV-2 counting was not reopened; its existing output was used to check
the new codes aggregation's assumptions.

**Result: three P2 findings; no P1 or P3.** P2-1 affects stored codes counts.
P2-2 and P2-3 affect the read-only derived queries and should be fixed before
their results are accepted or consumed by CV-4/CV-6.

## P1

None.

## P2

### P2-1 — The codes event key merges separate biplane reports

**Locations:** [derive.js:91](/home/matt-teixeira/hep3/hhm_rpp_philips/insight/philips_cv/derive.js:91),
[verify_derive.js:144](/home/matt-teixeira/hep3/hhm_rpp_philips/insight/philips_cv/verify_derive.js:144).

`CODES_ROWS_SQL` counts distinct `(code_key, system_id, host_local, event_hash,
occurrence, error_type)` tuples. However, CV-2's `occurrence` is numbered per
`(identity, metric, dim)`, not globally per counted report. Different reports
with disjoint dimensions can therefore have the same tuple after `dim` is
removed.

Concrete input: in one export, put two Information 10000015 reports at
`2026-11-03 10:00:05`, with identical identity fields and different synthetic
unit serials. Populate all 19 counters for both units, with nonzero values.
Place other events before and after that second so the reports are whole.
The agreed A2 behavior keeps the two units as separate reports.

The existing pure pipeline produced **38 facts, two unit prefixes, and
`occurrence=1` on every fact**. Projecting those facts onto the new SQL DISTINCT
columns leaves one tuple, and `build_codes()` receives/stores **n=1 instead of
two counted events**. This is not the legitimate collapse of 19 dimensions
from one report: two reports have been merged. Similar collisions are possible
for inventory reports whose values occupy different dimensions.

The DISTINCT formula described in §9.5 is implemented, but its claim to count
events cannot hold with the committed per-dimension occurrence contract.
Check B repeats the exact same projection, so its agreement does not establish
the correct event total.

**Proposed fix:** use a report-aware counted-event discriminator, shared by all
facts emitted by one counted event, for codes aggregation. Persist that
discriminator or explicit counted-event totals when the information is still
available; do not infer global event identity from the per-dimension ordinal.
Keep CV-2's agreed dimensional counting behavior. Add acceptance fixtures for
one 19-counter report → n=1, two different units → n=2, and repeated copies →
unchanged n, with the expected event totals specified independently of the
DISTINCT expression. Resolve this before accepting populated codes counts.

### P2-2 — A software upgrade leaves the old version marked current for the rest of its last observed day

**Locations:** [derived_sql.js:51](/home/matt-teixeira/hep3/hhm_rpp_philips/insight/philips_cv/derived_sql.js:51),
[verify_derive.js:106](/home/matt-teixeira/hep3/hhm_rpp_philips/insight/philips_cv/verify_derive.js:106).

The inventory query compares `last_seen::date` with the field's latest date.
That rule, introduced to retain multiple biplane serials, also applies to the
single-valued `sw_version` field.

Concrete daily rows for one system:

| Dimension | First/last observation | n |
|---|---|---:|
| `sw_version=1.0` | `2026-12-01T09:00:00` | 1 |
| `sw_version=2.0` | `2026-12-01T15:00:00` | 1 |

After the upgrade, both rows return **`current=true`**. The timestamps already
establish which software version was last observed; dropping the time component
loses that distinction. With no observation on a later day, the old version
remains current indefinitely. This does not provide §9.1's current software
version.

`inventory_js()` reproduced both current flags and uses the same latest-day
assumption as SQL. Check D consequently accepts this wrong result. The existing
biplane fixture does not contain a same-day software change.

**Proposed fix:** select software currentness by the latest observation time,
with an explicit tie/ambiguity rule if different versions share that time.
Apply any multi-component policy specifically to hardware fields rather than
to every inventory field. Preserve the historical version rows. Add the
two-row upgrade fixture with the old version explicitly expected to be false.

### P2-3 — Coverage can report today's day as full before it has ended

**Locations:** [derived_sql.js:25](/home/matt-teixeira/hep3/hhm_rpp_philips/insight/philips_cv/derived_sql.js:25),
[verify_derive.js:68](/home/matt-teixeira/hep3/hhm_rpp_philips/insight/philips_cv/verify_derive.js:68).

Q41 explicitly requires today's day to remain partial until it ends. Both
implementations classify coverage solely from the union's length, with no
as-of day/time input or current-day guard.

Concrete fixture: system S uses UTC, the evaluation time is
`2026-12-01T23:59:59.500Z`, and a span covers device times
`2026-12-01T00:00:00` through `2026-12-01T23:59:59`. All source timestamps can
already have arrived, but the day has not ended. The reproduced JS result is
**86,400 covered seconds, state `full`**; the SQL CASE chooses the same result.
A future-clock outlier widening a stretch can trigger this earlier in the day
as well. The union calculation itself is not the problem; the promised
current-day qualification is missing.

Check D shares the omission. Its historical full-day fixture and the November
rehearsal sample cannot distinguish the implemented rule from Q41.

**Proposed fix:** supply an explicit per-system as-of local day/time to coverage
and keep an unfinished day partial even when its span union reaches 86,400
seconds. This needs no clock table. Test the same full-span fixture immediately
before and after the day boundary, with fixed evaluation times, independently
on the SQL and JS sides.

## P3

None.

## Other handoff checks

- **Pending protocol:** no lost-work failure found. Fact inserts, updates and
  deletes record changed days through the batch's store/transaction. Re-read old
  days and reconcile use that same path. `run_meta()` records inserted days on
  its transaction connection, and `run_apply()` wraps it in `conn.tx()`.
  An unchanged re-read correctly records no new daily work. The per-system
  derive transaction rebuilds daily before clearing that system's entry and
  setting `codes_pending`. Codes replacement and marker removal are one
  transaction; the error-status update preserves pending state. This matches
  the relevant GE protocol. The supplied rehearsal records a failed codes
  rebuild retaining its marker and succeeding on retry.
- **Daily:** no separate finding in device-day grouping, n, value aggregates,
  Q44's `host_local / occurrence / event_hash` last-value order, or per-day
  delete/insert versus full-system scope. The order is complete within the
  facts' unique key for one system/metric/dimension. Check A compares all
  semantic daily columns in both directions, using multisets and the stated
  six-decimal comparison for sums.
- **Categories and labels:** sharing the reviewed category map, GROUP and
  label registry is not, by itself, an additional demonstrated defect. They
  are canonical reviewed inputs; B independently applies their lookup/fallback
  and aggregation rules. It would not independently detect an incorrect
  canonical map entry. The generator restricts categories to the known map
  vocabulary/`other`, and the test verifies the committed 891-entry artifact
  against regeneration from CV-2a. Generic labels contain code keys or closed
  OS sources, not new source wording. The concrete independence gap in event
  counting is P2-1.
- **Derived queries:** the union handles overlapping/nested spans, adjacent
  seconds, midnight splitting and intervening `no_data` days; capabilities
  aggregate daily rows as specified. No additional failure found there.
  Check D compares multisets, but P2-2/P2-3 show why independent implementations
  still need independently specified expected behaviors.
- **PHI:** no demonstrated new disclosure route from source text. Daily copies
  the extract's validated dimensions; code categories are generated from a
  closed vocabulary and labels are reviewed or generic. Derive does not read
  raw event descriptions/messages/memos. Its logs and CLI summaries do not
  introduce such payloads. These conclusions assume facts written through the
  reviewed extract, rather than arbitrary manual writes to permissive columns.

## Validation and limits

**65/65 existing unit tests passed, none skipped.** The suites were loaded from
stdin with dotenv configuration suppressed, environment-file reads refused,
and socket connections blocked. Tests import CLI argument helpers; the CLI
entry point was not run. Additional probes used synthetic rows in memory and
the real pure functions. The codes probe emulated the DISTINCT projection on
those generated facts; SQL results above were traced from source, not executed
against PostgreSQL. No production frequency is asserted or required for the
findings.

Read the requested plan sections, implementation/diffs, schema, GE precedents
and the CV-3 rehearsal README, script and log. The recorded PG14 rehearsal
passed its sample checks; it was not rerun. No database, Redis or device
connection, no `.env`, evidence `src/` or `out/db_*.json` read, and no sample
rows printed. No production query is needed to establish these failures.
Only `REVIEW-CV3-CODEX.md` was written; no implementation edit or commit.
