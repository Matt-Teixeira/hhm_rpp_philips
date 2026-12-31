# Philips MRI monitor tail: re-check of the tail review fixes

Repo `hhm_rpp_philips`, branch `DEV`. Diff to review: `git diff 4a29dd9..ad1e4d4 -- data_acquisition redis`.
Your previous report: `REVIEW-MRI-TAIL-CODEX.md`. Plan: `PLAN-PHILIPS-MRI-INSIGHTS.md` §9.17.

**Scope:** re-check only the findings below, on the changed code. Do not reopen P2-2: it is accepted as a design
assumption (§9.17 gives the reasons). Report a P1 or P2 only for a reading that is skipped, or a mark that is
stored wrong. Anything else goes in a short "noted" list.

| Finding | What changed | Where |
|---|---|---|
| P2-1 race between the check and the read | `read_monitor` reads the whole file once (`read_whole`: stat, read, stat). The mark check, the rows, `prefix` and `tail` all come from that buffer. If the file shrank during the read, it is read once more; if it shrinks again, mode `busy`: no rows and no new mark | `monitor_read.js` `read_whole`, `read_monitor`; test "P2-1" in `philips_mri_monitor_delta.test.js` (rewrites the file behind the open handle) |
| P3-1 exact 64 KiB fit | `tail_of` keeps a line that starts exactly at `pos − TAIL_MAX` | `tail_of`; test with your inputs |
| P3-2 one tail rule | `tail_ok(m)`: `w` is 32 hex; `pos − start ≤ wn ≤ pos`; `wn ≤ TAIL_MAX` unless `wn === pos − start`. Used by the reader, `parse_mark` (an invalid tail is dropped) and `complete_mark` | `monitor_read.js`, `redis/philips_monitoring.js` |
| P3-3 partial tail in the wrapper | `update_redis_monitor_line` returns `"failed"` and writes nothing if a given tail fails `tail_ok`; `null` means a mark without a tail | `Philips_MRI_Monitor.js` |

**Checks already run:** all 42 test files pass. The read-only replay over the 621 prod monitor files is unchanged
(599 resume exactly, 14 tiny files replay whole, 8 with no line or one day). Mutations: 14 of 16 caught. The 2
survivors are safety-equivalent: the hash covers the cached line, and a copy that does not start a line holds bytes
already read.

Run the tests:
`for f in $(git ls-files -co --exclude-standard | grep -E '(__tests__/.*\.test\.js|/test/.*\.test\.js)$'); do node --test "$f" || echo FAIL $f; done`

Write the result to `REVIEW-MRI-TAIL-RECHECK-CODEX.md`.
