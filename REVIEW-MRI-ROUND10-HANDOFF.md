# Review handoff, round 10: re-check of the round-9 P2s only

**Repo:** `/home/matt-teixeira/hep3/hhm_rpp_philips`, **branch `DEV`**. Under review: the commit "Philips MRI: Codex
round-9 fixes …"; diff `57ff56c..DEV`. No `hhm_rpp_ge` change and no insight code change.

If `git log --oneline 57ff56c..DEV` shows no "Codex round-9 fixes" commit, say so and stop. Write your findings to
**`/home/matt-teixeira/hep3/hhm_rpp_philips/REVIEW-MRI-ROUND10-CODEX.md`**. Edit nothing else. No commit. Read-only
against prod: no writes to the DB, Redis, `/home/prod` or the collector folders. Never print device-log message text,
patient data, hosts, IPs or serials (the GitHub remote is public, and so is your report).

## Scope

As round 9's handoff set out, this round re-checks **only** the round-9 P2 fixes and the P3 changes made with them.
For each of the four round-9 findings, give one line: closed / still open (why). Report a new finding only if it is in
code this commit changed and it loses, partly reads or discloses a reading. A P3 found here is fixed without another
round.

Plan §9.15 maps each finding to its change. The rule (`data_acquisition/monitor_read.js` `date_key`, `calendar`,
`month_of`):
- A line's date is read from every date-shaped token in it.
- If every token is a calendar date and all give the same date, that is the line's date.
- Otherwise (an impossible date, or two different dates) the date is **unknown**.
- An unknown cached date reads the whole file. An unknown file line starts the cutover read.

## What to check

1. **P2-1 and P2-2:** can an unmarked cache still start the read after a reading the old reader had not consumed, in a
   format the parsers accept? Use your round-9 inputs and their neighbours.
2. **P3-1:** `redis/philips_monitoring.js` `complete_mark`. Is any mark that reaches EVAL one that `parse_mark` reads
   back?
3. **P3-2:** `util/dry_run.js` `out`, `RUN_SYSTEMS`, `systems_of`; `tooling/parity_check.js`. Can a value start a
   record of its own, and does parity refuse a trace without a run list?

## How it was checked

- All 42 test files pass. Your round-9 inputs are tests:
  - month 13, 32 December, 29 Feb in a non-leap year, `JanX`, 31 November, day 00;
  - a trailing second date on an incoming line, and on the cached line;
  - an incomplete mark at the exported writer;
  - a key carrying LF / CR / U+2028 and a systems header;
  - an old-format trace given to parity (child process, pool stubbed).
- The round-8 real-Redis check still passes (`~/philips_mri_evidence/mri2/review9/redis_cas_rerun.out`).
- Mutations: 15 of 15 caught (`~/philips_mri_evidence/mri2/review9/mutate.js`, `.out`).

## Accepted

- A date-shaped token that is not the reading's date (for example, in a scan name) can start the cutover read earlier.
  This causes duplicates only.
- Everything accepted in plan §9.14.
