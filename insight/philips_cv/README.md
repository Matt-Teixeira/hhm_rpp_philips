# Philips CV insight extract (CV-2)

Design: `PLAN-PHILIPS-CV-INSIGHTS.md` §8.4–§8.6 (counting rule Q36–Q38). Schema: `hhm_rpp_ge` migration 010.
No stage hook: nothing in the `PHILIPS_CV` job loads this folder until CV-5.

| File | What |
|---|---|
| `rules.js` | `cv2a/mapping.js` verbatim (Q12–Q24), plus the 17-key registry, closed dims, fail-closed labels, the memo codes |
| `labels_reviewed.js`, `verify_lists.js` | Generated from `PLAN-PHILIPS-CV-INSIGHTS-CODES.md` by `tools/build_labels.js`, `tools/build_verify_lists.js` |
| `procedure_allow.js`, `mask.js` | From `cv2a/` as agreed (Q23 allow-list; the template mask) |
| `identity.js` | `norm`, `event_hash`, memo reports (pure) |
| `count.js` | Stretches, views, statuses, counts, occurrences (pure) |
| `extract.js` | A group's spans and skips; a system-day's facts; the fact diff (pure) |
| `load.js` | Batches and watermark, exports / spans, rebuild per day, frozen days, locks, sw_version, dry run |
| `verify.js` | The independent SQL (from `~/philips_cv_evidence/sql/65`) |
| `cli.js` | The commands below |
| `../db.js` | `hhm_rpp_ge/insight/db.js`, byte-identical (checksum test) |

```
node insight/philips_cv/cli.js [--from YYYY-MM-DD --to YYYY-MM-DD] [--system S]   # dry run (default), read-only
node insight/philips_cv/cli.js --apply [--system S] [--batches N]                 # writes, as insight_writer, asks first
node insight/philips_cv/cli.js verify [--system S]                                # read-only
node insight/philips_cv/cli.js reconcile [--apply] [--system S]                   # read-only without --apply
node --test insight/philips_cv/test/                                              # unit tests (Node 16)
```

PHI (Q6, Q31, Q35): memo is selected only for codes 10000012 / 10000013 / 10000015 on the Information path;
description and message are hashed and classified in memory and never stored; dims come from closed
vocabularies (`rules.js` `DIMS`, checked on every fact); labels are the codes plan's or `<group> code <n>`.
