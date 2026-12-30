# Review handoff, round 9: Philips MRI round-8 fixes

**Repo:** `/home/matt-teixeira/hep3/hhm_rpp_philips`, **branch `DEV`**. Under review: the commit "Philips MRI: Codex
round-8 fixes …" and the commits after it; diff `5357eb9..DEV`. No `hhm_rpp_ge` change and no insight code change.

If `git log --oneline 5357eb9..DEV` shows no "Codex round-8 fixes" commit, say so and stop. Write your findings to
**`/home/matt-teixeira/hep3/hhm_rpp_philips/REVIEW-MRI-ROUND9-CODEX.md`**: P1 / P2 / P3, each with a concrete failing
input, and for every round-8 finding one line: closed / still open (why). Edit nothing else. No commit. Read-only
against prod: no writes to the DB, Redis, `/home/prod` or the collector folders. Never print device-log message text,
patient data, hosts, IPs or serials (the GitHub remote is public, and so is your report).

## Context

Round 8 (`REVIEW-MRI-ROUND8-CODEX.md`: 1 P1, 2 P2, 1 P3) closed 6 of the 9 round-7 findings. **Plan §9.14 maps each
finding to its change.** Two parts of the design changed, not only patches:

- **The mark proves the bytes before it.** The mark is `{pos, start, h, p}`, where `p` is the sha1 of file bytes
  [0, pos). The mark holds only when:
  - bytes [start, pos) are the cached line, starting a line and ending in its newline; and
  - bytes [0, pos) hash to `p`.

  A mark that does not hold reads the whole file, and that read's checkpoint replaces the mark. The round-7 reset step
  is gone: a mark proven wrong cannot hold again, whatever happens to Redis in between.
- **No mark** (the old reader's cache, at cutover): the read starts at the first complete line dated on or after the
  cached line's **date**. The whole cached day is read again.
  - ISO and day-first dates are compared as dates.
  - The month is a name of any case or a number.
  - A date-shaped token that cannot be read starts the read.
  - No readable date in the cached line reads the whole file.
- **The dry-run trace** names systems only through `note_systems`, which `index.js` calls with the run's system list.
  `tooling/parity_check.js` reads only those lines.
- **The conditional write** compares raw bytes. The read is one `MGET` with `returnBuffers`, and the presence tag is
  prefixed to the bytes.

**Scope, to close the review:**
- Report findings in code that round 8 changed, or that round 8 broke.
- Behaviour that predates this work and that round 8 did not touch goes in a short "pre-existing, noted" list, not as
  findings. This includes the old display aggregation (`processing/phil_mri_monitor_data/*`) and the two items already
  noted in round 8.
- Duplicates are accepted by design. A reading lost, read partly, or disclosed is a finding.
- **This is the last round planned.** P3s are fixed and the review is closed. A P1 or P2 is fixed and re-checked on that
  finding only.

## What to check

1. **The prefix hash** (`data_acquisition/monitor_read.js` `mark_holds`, `hash_prefix`, `read_monitor`).
   - Can any change to bytes [0, pos) still let an old mark hold?
   - Is the hash carried from a marked read over exactly the bytes up to the new `pos`? Is it computed over the right
     buffer on whole, lost and since reads?
   - Can a short read, or a file that grows during the read, produce a `prefix` that does not match the stored `pos`?
2. **The date cutover** (`date_key`, `not_before`, `from_date`, `ANCHOR`).
   - Can a reading that the old reader had not consumed sit before the start point in a format the parsers accept?
3. **Raw bytes** (`redis/philips_monitoring.js` `getRedisLine`, `enc`, `parse_mark`, `cas_monitor_line`).
   - Does every reply node-redis 4 can give for these keys compare correctly in the script?
4. **The checkpoint inputs** (`data_acquisition/Philips_MRI_Monitor.js` `get_redis_line`, `update_redis_monitor_line`;
   `jobs/Philips/MRI/insert_jsonb_data.js`, `monitoring/type_1.js`).
   - Can a checkpoint be written without the read's prefix, or with another read's prefix?
5. **The dry-run systems** (`util/dry_run.js` `recordPg`, `note_systems`, `systems_of`; `index.js`;
   `tooling/parity_check.js`).
   - Can any device value reach the trace or the parity filter?

## How it was checked

- **Tests:** all 41 test files pass. Each of your round-8 inputs is a test:
  - **The prefix hash:**
    - B, B, A with A marked, shrunk to a header, to B, or to empty, with no write, then regrown with X, A, Y;
    - an append holds;
    - an in-place rewrite before the mark is refused;
    - a chain of marked reads keeps holding.
  - **The cutover:**
    - helium 80 cached, then 79 on the same day and 78 the next;
    - `Dec` / `DEC` / `dec` and a numeric month;
    - an unreadable month, in the file and in the cached line;
    - ISO mixed with day-first.
  - **Raw bytes:** a `0xff` mark is replaced by the next checkpoint, and the decoded expectation is refused.
  - **Dry run:** a payload token in bound JSON and in a `pgp.helpers.insert` description reaches neither the trace nor
    `systems_of`; `note_systems` writes nothing outside a dry run.
- **Real Redis:** `~/philips_mri_evidence/mri2/review8/redis_cas.js` with `.out`, run against a throwaway local Redis
  6.0 through node-redis 4. It covers:
  - `0xff` values;
  - interleaving and empty versus absent, with Buffers;
  - `read_monitor` over a real file with real checkpoints, through an append and a same-length rewrite;
  - a Buffer EVAL under the dry-run guard.
- **Mutations:** 20 of 21 caught (`review8/mutate.js`, `.out`). The one left is equivalent: the check that `p` is a
  non-empty string only saves hashing.

## Accepted edges and not done

- **Accepted:**
  - The cutover re-reads each file's cached day.
  - A mark that does not hold replays the whole file.
  - A non-string key under the mark name makes checkpoints fail (logged) until it is removed.
  - Readings dated before the cached day placed before it in a replaced file are not read at cutover (the device writes
    in date order).
  - A reading with no LF yet waits.
  - Hashing each file's prefix every run (90 MB in all on prod, the largest file 4.2 MB).
  - Lua scripting on the Redis server.
- **Not done:**
  - magnet-verify of provenance;
  - MRI-4, MRI-5 and MRI-6;
  - any prod apply.
