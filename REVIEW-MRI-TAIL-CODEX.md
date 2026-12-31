# Philips MRI monitor tail review

**Request changes on `bfb419d`.** I reproduced two ways to checkpoint past a reading that never reached the insert. The parent commit `c932f6b` recovered both readings. One case requires only a trim and appends if the trim occurs during a marked read.

All examples use synthetic data. For the job cases, use the `monitor_Spikes_NoisePower` parser, six fixed non-reading lines and equal-width, LF-terminated readings. Let `R1…R20` be consecutive seconds on one day with values 101 through 120. `D` is the only reading on the previous day and has the same byte length. Start each case with an empty cache unless specified.

## P1

None found.

## P2

### 1. A trim during a marked read can put an unread row in the next tail

`data_acquisition/monitor_read.js:192–193, 219–225, 238–248`

1. Checkpoint `D, R1…R16`. Append `R17, R18`.
2. Let `mark_holds` finish. Immediately before the read at `begin`, remove `D` in place on the same open file. The file now contains `R1…R18`.
3. Finish the capture, append `R19`, capture again, then retry unchanged.

The old offset now points to `R18`. The job inserts only `R18` on step 2. Its prefix hash continues from the original bytes, but line 247 reads the bytes before `begin` a second time from the trimmed file. I verified that the saved tail hashes `R3…R18`, including **unread R17**. The next capture rejects the prefix, accepts that tail and inserts only `R19`. The retry holds at EOF. The parent also missed `R17` on step 2, then recovered it in `lost` mode on step 3.

Keep the final 64 KiB plus one boundary byte from the chunks used to verify the prefix. Build the tail from those bytes and the captured delta. If the verified bytes are unavailable, omit the tail or retry the read. Add a test that changes the bytes behind the open handle at step 2.

### 2. A matching tail leaves all earlier retained readings unchecked

`data_acquisition/monitor_read.js:169–175, 219–225, 244`

1. Checkpoint `D, R1, R3…R18`. The 16-line tail is `R3…R18`.
2. Drop `D`, fill the gap with `R2` and append `R19`. The file now contains `R1…R19` in order, with exactly one copy of the tail.
3. Capture, append `R20` and capture again.

The job went `whole → moved → mark`. It inserted `R19` and `R20` on the last two captures and never inserted **R2**. The new prefix already covers that row. Dropping two previous-day rows instead of one produced the same failure even though the tail moved to an earlier offset. I also reproduced this without a trim by changing the value of the first of 17 rows and appending an 18th. All three inputs replayed on the parent.

Taking the first match protects rows between copies. It gives no evidence about the bytes before the first copy. A stable trim that preserves the old tail and only appends is safe under that assumption. The reader also accepts replacements and backfills. Require evidence that the entire retained data through the candidate was previously read, for example by comparing saved per-day lengths and hashes after excluding the header. Fall back to `lost` when the retained range cannot be verified.

## P3

### 1. An exact 64 KiB fit drops a complete line

`data_acquisition/monitor_read.js:149–164`

Give `tail_of` three complete lines of 2, 65,510 and 26 bytes including LF, with `start = 65512` and `pos = 65538`. The last two lines fit exactly. I got `wn = 26` instead of `65536`. With a 2-byte first line followed by sixteen 4,096-byte lines, I got 15 lines. This can reduce a two-line match to the cached line alone.

When `from > 0`, the byte proving that `from` starts a line lies just outside the buffer. Inspect that preceding byte and include the line at `from` when it is LF. Keep the lookbehind byte out of the hash and byte count.

### 2. The reader accepts a tail shorter than the cached line

`redis/philips_monitoring.js:25–32, 106–109`, `data_acquisition/monitor_read.js:179, 219–225`

Seed the cache with `R1` and a mark for a single 25-byte CRLF version of that row, `start = 0`, `pos = 25`, and correct `h` and `p`. Give it `wn = 24` and `w` for the LF version. Supply an earlier unseen row followed by `R1, R2`, all with LF. The writer would reject this mark, but `parse_mark` retained the tail. The job took `moved` and inserted only `R2`. Dropping the malformed tail would preserve the base mark and force replay on prefix failure.

I also passed `pos = 65537, start = 65513, wn = 65537` with a 32-hex-digit `w`. Both CAS and parsing accepted a tail over the cap for a 24-byte last line. Share the length checks across parsing, reading and writing. Require `pos - start <= wn <= pos` and allow `wn > 65536` only when `wn === pos - start`.

### 3. The monitor wrapper silently writes a checkpoint when given a partial tail

`data_acquisition/Philips_MRI_Monitor.js:162–165`

Call `update_redis_monitor_line` with a valid 24-byte reading, `pos = 24`, `start = 0`, its prefix, an absent expected pair and `tail = { w: "f".repeat(32) }`. I got `"ok"` and a mark without either tail field. Supplying only `wn` or a string length also succeeded. The wrapper discards the malformed input before CAS can refuse it, so the next trim can replay the file.

Allow a missing or null tail for legacy callers. For a supplied object, validate both fields and return `"failed"` without writing if either is missing or invalid.

## Verification

All 50 tests in the three changed suites passed with in-memory fixtures. The job probes used the real reader, parser, checkpoint helper and `type_1` with simulated files, fake Redis and stubbed persistence and aggregation. I compared both P2 cases against the parent using the same harness. Across 35 stable append cases, including tails crossing `begin` and prefixes over 1 MiB, the stored prefix, tail hash and length matched the expected bytes. Short files and a final line over 64 KiB also behaved as specified.

`git diff --check bfb419d^ bfb419d` passed. I did not access production, collector files or live services. The frequency of these conditions in production is unknown.
