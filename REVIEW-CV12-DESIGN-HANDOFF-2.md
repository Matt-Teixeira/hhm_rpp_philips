# Review handoff: Philips CV-1 / CV-2 design, round 2 (narrow)

Round 1 (`REVIEW-CV12-DESIGN-CODEX.md`, of `e021b72`) found P1-1 and P2-1…P2-7. All eight were
accepted. The answers are in `PLAN-PHILIPS-CV-INSIGHTS.md` **§8.9**, and the §8 body was rewritten to
match at commit **`965d2ec`** (`git diff e021b72 965d2ec -- PLAN-PHILIPS-CV-INSIGHTS.md`). The owner
AGREED Q32–Q35 and the corrected Q26 on 2026-11-30.

Please review **the revised design only**. Write findings to `REVIEW-CV12-DESIGN-CODEX-2.md`, as
P1 / P2 / P3, each with a concrete failure (input or sequence → wrong count, lost fact, broken GE
stage, exposed PHI) and the § it concerns. Say whether each must change the design before the build
or can be settled in the build. **This is not a confirmation round:** don't restate round-1 findings
that the revision answers. Report a round-1 finding again only if the revision doesn't answer it,
and say why.

## Scope (what changed)

| § | Change | Round-1 finding |
|---|---|---|
| 8.2 | facts key `(system_id, host_local, event_hash, occurrence, metric_key, dim)` | P1-1 |
| 8.4 "Event identity" | Q32: the field list; `num_1`, `channel_id`, `norm(message)` for uncoded rows, the typed memo-output digest for the 3 memo codes; out: raw memo, `subsystem_number`, `thread_name` | P2-1, P2-2 |
| 8.4 "Stretches, views and counting" | Q33: stretches cut at every rise; edge vs whole seconds; the copy test at **whole shared seconds**; sum over non-copies, max over copies, max across groups; the accuracy contract (exact where some view holds a second whole, lower bound and counted where edge-only); the documented limit | P2-2, P2-3 |
| 8.2 spans table, 8.4 | `insight.philips_cv_export_spans`: coverage from the union of spans; edge-only seconds derived from spans | P2-6 |
| 8.4 "Batches and watermark" | watermark = lowest visible unread id − 1 | P2-4 |
| 8.4 "Late commits" | Q34: the extract holds the backfill tool's advisory lock; daily per-group reconciliation | P2-5 |
| 8.2 codes, 8.4 "Classification", 8.6 | Q35: labels fail closed; dims checked by closed vocabularies / formats | P2-7 |
| 8.1, 8.3, 8.8 Q26 | fingerprint claim corrected; the runner refuses 010 unless its checkout's three CT verifiers export `PHILIPS_AWARE = true` | handoff Q5 |
| 8.4 "Inventory software version" | key `(system_id, host_datetime, value)` (Query B: 51,974 rows, 30,278 distinct) | handoff Q10 |
| 8.5 | the counterexamples as acceptance tests; the accuracy measurement before `--apply` | all |

## What to read

- `PLAN-PHILIPS-CV-INSIGHTS.md` §8 at `965d2ec` (8.1–8.9), and your round-1 file.
- `~/philips_cv_evidence/out/64_review_queries.tsv` (your Queries A and B, run read-only), with
  `out/60`, `out/61` as before.
- As needed: `tooling/cv_backfill.js` (its advisory lock and transaction), `jobs/Philips/CV/eventlog.js`,
  `decode.js`, `parse/parsers.js`; in `~/hep3/hhm_rpp_ge`: `migrations/run.js`, the three CT verifiers,
  `insight/cv/load.js`.

## Questions we'd most like challenged

1. **The copy test at whole shared seconds (Q33).** Can a real copy fail it, or a non-copy pass it,
   in a way the tests in §8.5 miss? Consider: two copies whose shared span is only edges; a copy
   where the device appended rows between the two halves; the old/new parser mix inside one group
   (the backfill writes old-capture groups with the new parser).
2. **"All whole views of a second are copies of one snapshot."** The exact-count claim rests on it
   across exports. Where does it break (a device that rewrites its log, I1-recovered rows vs an old
   copy without them, the day-2 masking), and is "measured, not assumed" (§8.5 accuracy row) enough?
3. **Identity fields (Q32).** Is every field in the tuple set the same by both parsers on every row
   shape, including `num_1`, `channel_id`, `line` and `message` (uncoded rows), given I2's loss
   after the memo? The design says this is verified by fixtures before it is relied on: is that the
   right gate?
4. **Monotonic growth.** Occurrences only ever grow. Can any later view legitimately need a *lower*
   count than one already stored (a copy first classified as "not a copy" when its partner arrives
   later in another group, or out of order across batches)?
5. **The late-commit contract (Q34).** Is holding the backfill lock enough for the backfill tool as
   written (`tooling/cv_backfill.js`), and is a daily reconciliation on attached months enough for
   everything else?
6. **The runner check for C1 (Q26).** Is a check in `migrations/run.js` reading its own checkout's
   modules sound, given who runs the runner and from where?

## Rules (as round 1)

- Read-only. No database, Redis or device connection; don't read any `.env`. Edit nothing except
  `REVIEW-CV12-DESIGN-CODEX-2.md`. No commit.
- If a finding needs a number the evidence doesn't have, write the SQL and why; don't run it.
- PHI: don't open `~/philips_cv_evidence/src/` or any `out/db_*.json`. Never quote memo text,
  patient / exam / series IDs or names; mask IPs, hosts and serials.
- Partitions in `log.*` belong to another team: state an effect on the design as a fact, never
  propose partition work.
