# CLAUDE.md

> **Migrated to the fleet dev/release paradigm 2026-08-26.** Conventions:
> `data_acquisition/docs/migration_CLAUDE.md` Part 1. Dev clone:
> `~/apps/hhm_rpp_philips`; `/opt/apps/hhm_rpp_philips` is build output
> produced ONLY by `build-release.sh`. Cutover verified over a full day of
> cron cycles (2026-08-26 13:45 → 2026-08-27 13:15 UTC, `util.app_run_logs`):
> all 18 families at unchanged cadence (48 runs/family, delete_old_files 47),
> every run `svc | RELEASE_SHA=534ad92`, zero `dev-tree`, zero failed;
> outcome mix and warn band match the pre-cutover baseline (partial ratio
> 27.8% both eras, avg warn/err per success run 10.4 both eras).

**hhm_rpp_philips** is a Node.js parser: it incrementally reads Philips
equipment log files (fetched to `/opt/resources/acqu_files/<SME>/` by
data_acquisition every 30 min), parses new content since the last run, and
bulk-inserts to PostgreSQL. CT/CV jobs also archive raw machine files as gzip
blobs into `log.saved_files` (~381 kB/row), which this app itself purges on a
48-hour retention (`delete_old_files` — see audit DB-05). Run-once by design —
triggered on a schedule, not a long-running service.

## Run arguments (job families)

| argv | what it does | status |
| --- | --- | --- |
| `PHILIPS_CT` | CT `.csv` parser (PCT-1b): spool → one transaction per snapshot (rows + `log.saved_files` receipt) | **live** — `:22/:52` |
| `PHILIPS_CV` | CV eventlog parsing (CV-1b) + the Philips CV insight stage (off by default) | **live** — `:22/:52` |
| `PHILIPS_MRI_MONITOR_1`–`5` | MRI monitor deltas (Redis size cursor) | **live** — `:23/:53` |
| `PHILIPS_MRI_RMMU_1`–`5` | MRI rmmu history/magnet/cryogenic | **live** — `:24/:54` |
| `PHILIPS_MRI_LOG_1`–`5` | MRI logcurrent (cron: `--max-old-space-size=2048`); a missing cursor is seeded, never a whole-file read | **live**: `_1` `:26/:56`, `_3` `:27/:57` (since 2026-12-22), `_4` `:27/:57`, `_5` `:28/:58`. `_2` is **commented out** (see Schedule) |
| `delete_old_files` | `log.saved_files` 48 h batched retention (advisory-locked) | **live** — `:05/:35` |
| `PHILIPS_CT_REPLAY <dir>` | re-ingest a retained CT snapshot (`/state/retained/philips_ct/<SME>/<folder>`) | operator only — never scheduled |
| `file_dt` | update file datetimes | **dead** — no cron entry, no runs in record; stays dead (standing decision) |
| `reset_daily_system_totals` | daily totals reset | **live**: `0 0 * * *` in svc's crontab, nightly. Kept by owner decision 2026-12-22 (this page used to call it dead) |

The `_1`–`_5` suffixes are run groups from `data_acquisition/on_boot_queries.js`
(each family's boot query selects its systems). Incremental mechanism: Redis
keys per `<SME>.<file>` hold the last-read cursor (file size or line), advanced
**after** a successful insert — overlapping runs of the same family would
double-process, so cron entries must use `flock -n`.

## Schedule (svc's crontab)

The schedule lives in **svc's crontab**, not matt-teixeira's user crontab
(this section said otherwise until 2026-12-22). Only svc and root can read the
crontab itself. ops-dashboard publishes a copy, refreshed every 5 minutes, at
`/opt/run-logs/ops-dashboard/schedule/svc.crontab` (group docker); its
"HHM_RPP_PHILIPS" blocks are the source of truth. Each entry `cd`s into
`/opt/apps/hhm_rpp_philips` and runs `flock -n … docker compose run --rm -T
app_tools …`, sending its output to `/opt/run-logs/hhm_rpp_philips/cron.*`.

| minutes (UTC) | entries (sleep offset) |
| --- | --- |
| `05,35` | `delete_old_files` |
| `22,52` | `PHILIPS_CT` (0 s), `PHILIPS_CV` (30 s) |
| `23,53` | `PHILIPS_MRI_MONITOR_1`–`5` (0/12/24/36/48 s) |
| `24,54` | `PHILIPS_MRI_RMMU_1`–`5` (0/12/24/36/48 s) |
| `26,56` / `27,57` / `28,58` | `PHILIPS_MRI_LOG_1` (0 s), `#LOG_2` (30 s) / `LOG_3` (0 s), `LOG_4` (30 s) / `LOG_5` (0 s) |
| `0 0 * * *` | `reset_daily_system_totals` |

The run log agrees. Over the 7 days to 2026-12-22, every live read family
ran 48 times a day, `USER_ID=svc`, at these minutes. The schedule has been in
place since at least 2026-12-07 21:22 UTC; `util.app_run_logs` keeps about a
month.

- **LOG families: 2 GB heap, two per minute.** The crontab runs them with
  `--max-old-space-size=2048`. The `npm run philips_mri_log_*` scripts in
  `package.json` still say 4096, and cron doesn't use them.
- **`PHILIPS_MRI_LOG_2` is commented out; `_3` is live again (2026-12-22).**
  Both were commented out on 2026-09-21 15:10 UTC: their first run on this
  host had to parse SME01404 (245 MB) and SME01405 (214 MB) whole. LOG_2 ran
  out of heap at 2 GB, and LOG_3 used up host memory and was killed. The
  cursor fix (see "Logcurrent cursors" below) was released as `3baf8e5` and
  both lines were uncommented for the 19:56 tick on 2026-12-22.
  - LOG_3: success, 0 errors, 14 warnings (missing files). SME15805 had
    rotated, so its whole file was read in one go: 50,517 rows.
  - LOG_2: SME18368 had rotated too, and by then its file had grown to
    about 21 MB, about 98k rows. The rows go to Postgres as one insert. At
    19:58:41 the kernel OOM killer (host down to about 520 MB free of 7.9 GB)
    killed the Postgres process running it, and Postgres restarted all its
    connections: the shared DB was unavailable for about 5 s. LOG_2 then
    crashed on the connection error without a `run_outcome` (no row in
    `util.app_run_logs` and no JSON run log; the record is only in
    `cron.philips_mri_log_2.out`). Nothing from SME18368 was written.
  - The owner commented the LOG_2 line out again before the 20:26 tick, and
    decided not to fix it, because the trigger is specific to this host: a
    family left disabled while a rotated file kept growing, and very little
    free memory. A new server's fresh Redis seeds cursors, and a rotation
    noticed within 30 min reads a small file.
  - If LOG_2 is re-enabled here, it will make the same read. SME18368's
    cursor (22,860,310) is still past the end of its file, so its first run
    reads the whole file as a single insert. Batching that insert would
    remove the risk; it was not done.

**Logcurrent cursors** (`data_acquisition/Philips_MRI_Logcurrent.js`
`getFileData`; Redis key `<SME>.<file>` = bytes already read). The same class
reads `logcurrent.log` for the LOG families and `STT_MAGNET.txt` for the RMMU
families' `stt_magnet` step:

| cursor | action |
| --- | --- |
| absent (Redis returns `null`) | `STT_MAGNET.txt`: the whole file is read (small; unchanged). `logcurrent.log`: **seed** it at the size measured this run (`SET NX`, never overwrites), read nothing, one WARN (`seedCursor`). Content before that offset is not ingested on this host. A fresh Redis (a new server) therefore starts at "now" with no whole-file reads and no duplicate history. |
| Redis read failed | nothing is read or seeded; next run retries |
| `0`, or larger than the file (rotated / replaced) | the whole file is read. Its lines are streamed, but every parsed row is held in memory and sent to Postgres as one insert, so memory (node's and the Postgres process's) grows with the file (see LOG_2 above). Before 2026-12-22 a rotation also ran the delta read, which replaced this with the last \|delta\| bytes (`tail -c-N`): a mid-line tail, and the start of the new file lost. That happened on 69 runs in the 7 days to 2026-12-22: LOG_4 13, LOG_5 35, RMMU_3 19, RMMU_4 2. |
| behind the size | only the delta is read. Note: the delta is buffered whole in memory (`tail -c` into a string), so a cursor left far behind (a family disabled for months) can still be a large read. |

**Cron locks.** Each job runs under `flock -n /tmp/hhm_rpp_philips.<job>.lock`
(lowercase npm-script name, e.g. `philips_ct`, `delete_old_db_files`). The
locks are `svc:svc 664` in sticky `/tmp`. As another user, plain `flock -n
<file> cmd` fails with "Permission denied" (exit 66) and the command never
runs. To hold a lock for a dev smoke run, open it read-only on a file
descriptor:

```bash
( flock -n 9 || exit 75
  RUN_USER=<you> docker compose run --rm -T -e DRY_RUN=1 app_tools node index.js PHILIPS_CV
) 9< /tmp/hhm_rpp_philips.philips_cv.lock
```

Run smoke tests clear of the minutes above, and check them in
`util.app_run_logs` first, since they can change.

## KNOWN WARTS (deliberate — do not "fix" casually)

- **Shared image.** Compose runs `image: hhm_rpp:${IMAGE_TAG}` — owned and
  built by **hhm_rpp_ge** (`hhm_rpp_ge/docker/Dockerfile`); philips and siemens
  have no Dockerfile on purpose. Do NOT retag or rebuild it from this repo.
  Since ge's migration (2026-08-26): ge dev trees build `hhm_rpp:<username>`,
  ge's release builds `hhm_rpp:svc`. This app runs `IMAGE_TAG=svc`. Once
  philips is cut over, no consumer needs the legacy `staging` alias — retiring
  it is ge-repo follow-up.
- **No entrypoint log-dir repair.** The gosu entrypoint is baked into ge's
  image and only drops privileges — it cannot `mkdir`/chown the log dir.
  Substitute: `build.sh` and `preflight-check.sh` create `./utils/logger/logs`
  host-side so Docker never creates the bind source root-owned.
  `/opt/run-logs/hhm_rpp_philips` is pre-created `svc:docker 2775` on the host.
- `index.js` references a `DESIGN.md` (run_outcome/v1 contract) that was never
  committed. The contract's authority is the comments in `index.js` itself;
  ops-dashboard and incident-engine consume the exit codes and the
  `run_outcome` event — **never regress to exit-0-on-failure, and never
  reshape event 0's `note.argv`** (ops-dashboard derives the job label from
  `verbose_log->0->'note'->'argv'->>2`).
- **Legacy Azure + VNS3 credentials kept in `.env`** (owner decision
  2026-08-26, keep-and-document): the commented `PG_*` Azure block and the
  `VNS3_*` lines are inert — `utils/db/pg-pool.js` prefers the `PGHOST` family
  and nothing reads `VNS3_*`. They stay as an operator reference. Do not
  uncomment the `PG_*` block: with `PGHOST` unset, pg-pool's fallback would
  silently point runs at the Azure host.
- **No more `:15/:45` container pileup.** Under the old user-crontab
  schedule, CT, CV and the five MONITOR jobs all started at second 0 of the
  minute. The svc schedule starts jobs one at a time, about 12 s apart (see
  Schedule).
- Museum code retained pending post-cutover cleanup (deferred by decision,
  needs per-item sign-off): `utils/vpn/`, `utils/config-processor/`,
  `utils/units/`, non-philips SQL under `utils/db/sql/`,
  `utils/db/pg-pool copy.js`, `read/exec-move_to_archive.js` +
  `read/sh/move_to_archive.sh` (only caller is commented out),
  `TUNNEL_RESET_APP` (points at a script that does not exist), the `pm2`
  dependency, and raw `console.log` debug dumps in job files that bypass
  `LOGGER_MODE`. NOT museum: `util/gzip_file.js` (`gzip_n_save`) is live —
  CV and MRI jobs write `log.saved_files` through it. CT no longer does: its
  receipt is inserted inside the ingest transaction (`jobs/Philips/CT/save.js`).

## Pre-docker DEV merged (S4, 2026-12-22)

The pre-docker `DEV` branch was merged ONCE at the owner-agreed cut-off
`4b21c55`; `DEV` is frozen from there and new Philips work lands on
DEV_docker first (`PROD`/`STAGING` stay at `b12f28c`). Design records for
what came in live in the repo root: `PLAN-PHILIPS-CT-INSIGHTS.md` (PCT-1b),
`PLAN-PHILIPS-CV-INSIGHTS.md` (CV-1b … CV-6), `PLAN-PHILIPS-MRI-*` (drafts);
code comments cite their sections. Adaptations made at the merge: the docker
wiring below, ge's `insight/db.js` + `utils/db/pg-env.js` (PGHOST family,
fail-closed TLS), and DEV's `index.js` / `utils/` / redis ^4 NOT taken.

- **Philips CT state (`/state`).** PCT-1b keeps durable pending work
  (`spool/`, bad input `retained/`, `replayed/`, audit copies `done/`) under
  `PHILIPS_CT_STATE_ROOT`, which compose sets to the container path `/state`.
  The host side is `PHILIPS_CT_STATE_DIR` (LOG_DIR-style): dev `./state`
  (gitignored, created by `build.sh`), release
  `/opt/resources/state/hhm_rpp_philips` (owner pre-creates it
  `svc:docker 2775`). It must stay OUTSIDE `/opt/apps` — `build-release.sh`
  wipes the release dir; `preflight-check.sh` refuses a state dir there.
  Dev and release have separate spools; both share the Redis done-hashes
  (`<SME>.<file>`), and ingest's rule P diffs against the DB, so a snapshot
  ingested by one is matched, not duplicated, by the other.
- **Order with data_acquisition (PCT-C).** `config.log` already names
  `EALInfo.csv` / `Events.csv`. The csv parser skips a system silently while
  those files don't exist. data_acquisition may start publishing them (PCT-C)
  only AFTER this parser is released: the old byte-offset parser would have
  misread a whole-file csv snapshot.
- **Philips CV insight stage** (`insight/philips_cv`, hooked after the
  PHILIPS_CV system loop). Off unless `INSIGHT_PHILIPS_CV_ENABLED=true`; off,
  it loads nothing and logs nothing. Prerequisites before turning it on:
  hhm_rpp_ge's migrations 010–012 on the DB, the `insight_writer` login in
  `INSIGHT_PG_USER` / `INSIGHT_PG_PW`. Findings (CV-4) have their own switch,
  `INSIGHT_PHILIPS_CV_FINDINGS_ENABLED`. `insight/stage_wrapper.js` is vendored
  byte-identical from hhm_rpp_ge — change it there, then copy.
- **Testing aids** (never in a scheduled `.env`): `DRY_RUN=1` (reads only;
  writes recorded to `./dry_run_output/`), `ONLY_SME=SME…,SME…`.
- **Tests:** `node:test`, run in the shared image with no network:
  `docker run --rm --network none -u $(id -u):$(id -g) -e HOME=/tmp -v "$PWD":/workspace -w /workspace --entrypoint node hhm_rpp:svc --test $(git ls-files '*.test.js')`

## Running

```bash
bash preflight-check.sh          # expect ZERO warnings
bash build.sh                    # deps in-tree + dev log dir + image check

# Development — from the dev tree (~/apps/hhm_rpp_philips), as yourself
RUN_USER=<you> docker compose run --rm app_tools node index.js PHILIPS_CT
# LOG families keep their heap flag:
RUN_USER=<you> docker compose run --rm app_tools node --max-old-space-size=4096 index.js PHILIPS_MRI_LOG_1

# Production — from the release copy, RUN_USER omitted (entrypoint defaults to svc)
cd /opt/apps/hhm_rpp_philips && docker compose run --rm app_tools node index.js PHILIPS_CT

# Release
bash build-release.sh            # refuses on a dirty tree; stamps RELEASE_SHA + RELEASE_AT
```

`build-release.sh` stamps `RELEASE_SHA=<commit>` and `RELEASE_AT=<UTC time>`
(`YYYY-MM-DDTHH:MM:SSZ`, for the orchestrator's release-drift view) into the
**deployed** `.env` only, in one idempotent "Injected by build-release.sh"
block — never set either by hand; a dev tree has neither (boot note logs
`dev-tree`). `preflight-check.sh` warns, from both the dev tree and the release
copy, when the release `.env` has `RELEASE_SHA` but no `RELEASE_AT` (released
before the stamp existed — re-release) or a malformed one.

Run logs: dev → `./utils/logger/logs/`, release → `/opt/run-logs/hhm_rpp_philips/`
(`<app>-log.<USER_ID>.<New York stamp>.json`; read with `cat`, never open in an editor).
A dev run is a REAL run — same staging DB, same Redis cursors, same source
files as production. Running a read family off-schedule consumes that family's
delta, so the next cron tick logs "not grown" for those systems (normal,
self-heals on the following capture).

### Dev-phase verification (2026-08-26, pre-cutover)

- `preflight-check.sh`: 45 ok, **0 warnings**, 0 errors on the dev clone.
- Dev round-trip: `delete_old_files` and `PHILIPS_MRI_MONITOR_3` as
  matt-teixeira — logs landed in `./utils/logger/logs/` tagged
  `.matt-teixeira.`, boot note recorded `RELEASE_SHA=dev-tree`, honest
  `run_outcome` (`success exit=0`), rows in `util.app_run_logs`; nothing new
  in `/opt/run-logs/hhm_rpp_philips`.
- Clean-tree guard negative test: untracked file → refused, exit 1, release
  dir untouched (guard sits above the wipe).
- Tar excludes verified by `tar -tf` diff: zero tracked files dropped;
  `package.json`/`package-lock.json` ship.
- Kill test (`SIGTERM` mid-run, `PHILIPS_MRI_MONITOR_1`): handler flushed both
  sinks once and exited honestly — `run_outcome failed exit=1`, DB row carries
  `fatal.code=E_SIGNAL`, compose exit 1. **Test-harness caveat worth keeping:**
  ge's entrypoint `exec`s gosu so node is PID 1, and PID 1 silently IGNORES a
  signal that arrives before `process.on()` registration (module-load phase,
  first ~0.5 s) — two early attempts "passed" the TERM into that window and the
  runs completed untouched. A real kill test must wait for node's own output
  before signalling.

## Environment / secrets

- `.env` is gitignored; `.env.example` is the tracked record of required keys.
- PostgreSQL: the app connects as its own role `hhm_rpp_philips_rw` (member of the
  shared group `apps_rw`, not a superuser; server runbook 4.0.4). Its password lives
  in root-only `/root/hhm_rpp_philips_rw_pw`. `pg_manage_v2/db/roles/apply-app-role.sh
  hhm_rpp_philips` writes `PGUSER`/`PGPASSWORD` into the clone's `.env` (`--rotate`
  for a new password, `--rollback` to go back to `postgres`); `build-release.sh`
  carries them to `/opt/apps/hhm_rpp_philips/.env`. Never paste the password by hand.
- Redis: the password is in root-only `/opt/resources/secrets/redis_auth.conf` and is
  pasted into the clone's `.env` by hand. There is no rotation script on the dev
  server; after any secret change, update the clone and release so both copies match.
- Pre-migration `.env` backup: `~/env-backups/hhm_rpp_philips.env.pre-migration-2026-08-26`.
