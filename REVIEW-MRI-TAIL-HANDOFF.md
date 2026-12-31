# Review handoff: Philips MRI monitor, the mark's tail (nightly rewrite)

**Repo:** `/home/matt-teixeira/hep3/hhm_rpp_philips`, **branch `DEV`**. Under review: commit `bfb419d` only
(`git show bfb419d`). Write findings to **`/home/matt-teixeira/hep3/hhm_rpp_philips/REVIEW-MRI-TAIL-CODEX.md`**:
P1 / P2 / P3, each with a concrete failing input. Edit nothing else. No commit. Read-only against prod: no writes
to the DB, Redis, `/home/prod` or the collector folders. Never print device-log text, monitor file headers (they
name sites), hosts, IPs or serials (the GitHub remote is public, and so is your report).

## Why

The reader went live on 2026-12-30 (plan §9.10–§9.16). On 2026-12-31 prod showed that **every night the device
rewrites each monitor file without its oldest day**: a 6-line header, then a rolling window of readings (about 100
days or one year). The bytes before the mark change, so the prefix hash failed daily and every file was read whole:
about 1.1 M duplicate readings a day. Nothing was lost.

## The change

- The mark is now `{pos, start, h, p, w, wn}`. The tail is bytes `[pos - wn, pos)`, the last 16 complete lines up to
  `pos`. It is at most 64 KiB, unless the last line alone is longer, and it always starts a line. `w` is its hash.
- When the mark does not hold and it has a tail, the reader reads the file. It looks for the first place where `wn`
  bytes start a line, end with the cached line and its newline, and hash to `w`. If found (mode `moved`), the read
  starts there. If not, the whole file is read, as before (mode `lost`).
- The tail is computed from the bytes this read saw. On a marked read, the bytes before `begin` come from the file,
  just after the prefix hash proved them.
- The tail is optional: marks written before this commit have none, and are handled as before.
- `parse_mark` keeps a well-formed tail and drops a malformed one; the mark itself stays valid. The writer refuses a
  malformed tail, or one shorter than the cached line.

## What to check

1. Can a `moved` read skip a reading that was never stored? The claim: only bytes that were already read can match
   the tail, and the read starts after their first copy.
2. Is the tail computed correctly at the edges (`monitor_read.js` `tail_of`)? The edges are: fewer than 16 lines in
   the file, the 64 KiB cap, a line longer than the cap, and a marked read whose tail starts before `begin`.
3. Are `w` / `wn` carried consistently through `insert_jsonb_data` → `type_1` → `update_redis_monitor_line` →
   `cas_monitor_line`?

## How it was checked

- All 42 test files pass. The new tests cover:
  - a trim with the header kept, and with the header changed;
  - a trim with no new lines yet;
  - a trim that cuts into the tail;
  - a tail line rewritten;
  - a mark without a tail;
  - the tail appearing twice in the file;
  - the `tail_of` edges;
  - the job end to end;
  - the helper's tail parsing and refusals.
- **Read-only replay over the 621 monitor files on the prod disk**
  (`~/philips_mri_evidence/mri2/firstrun/trim_sim.js` and `.out`): drop the oldest day, keep the header, add 2 lines.
  599 files resume exactly, reading the 2 lines. 14 tiny files (6–14 readings) read whole, because the tail reaches
  into the dropped line. 8 have no line or only one day.
- Mutations: 9 of 11 caught (`~/philips_mri_evidence/mri2/tail/`). The 2 left are safety-equivalent (see the `.out`).

## Accepted

- Tiny files replay whole each night: about 10 duplicate lines a file.
- A file whose mark predates this commit, and that gets no new line before its next rewrite, replays whole once.
