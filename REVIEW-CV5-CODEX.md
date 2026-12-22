# CV-5 Codex review — 2026-12-02

Reviewed `5c010d9` — `CV-5: Philips CV insight stage + PHILIPS_CV hook (plan §10)` — against parent
`b805511`, on branch `cv5`, following the unchanged `REVIEW-CV5-HANDOFF.md`.

**Result: three P2 findings.** No implementation changes, commit, checkout change, or database / Redis /
device connection. The agreed Q47–Q58 scope is retained; the logging finding identifies a concrete case
where Q54's assumption does not hold.

## P1

None.

## P2

### P2-1 — Connection error messages expose the database host / IP in stage logs

**Location:** `insight/philips_cv/index.js:30` (passes the raw logger to the wrapper), and
`insight/philips_cv/index.js:35` (outer error logging).

The caller forwards `addLogEvent` unchanged. The vendor wrapper forwards connection errors, and the real
Philips logger stores their `stack`, including their **message**. Ignoring PostgreSQL `detail`, `where`
and `query` does not sanitize the message. Real DNS / socket failures include the target hostname or IP:
for example, `getaddrinfo ENOTFOUND <masked-host>` or `connect ECONNREFUSED <masked-IP>:<port>`.
This violates the standing masking rule and §10.7's claim that the stage's logged fields are safe.

**Concrete synthetic reproduction:** enable the caller, supply its `connect` dependency with a function
that throws an `ENOTFOUND` Error containing a synthetic hostname, and use the real `addLogEvent` with
its DB imports stubbed. The resulting ERROR event's `err_msg` contains that hostname. The review probe
reported `contains_synthetic_host: true`. No connection was attempted.

The existing PHI test (`test/stage.test.js:488`) puts its secrets in the properties the logger already
ignores, while deliberately keeping the message safe. It cannot detect this route. Raw messages also
flow through rehearsal records / CLI failure output; the new reconciliation failure record copies
`e.message` at `load.js:559`.

**Proposed fix:** keep the vendor byte-identical. At the Philips boundary, pass safe error diagnostics
to the logger, retaining fixed reason / step / allow-listed error code and masking connection targets.
Use that same safe error serialization for the outer catch and the new rehearsal / persisted failure
paths. A small shared formatter is sufficient; do not change ingest logging or copy raw error objects.
Add regressions with the sensitive token in `message` / `stack`, including a realistic DNS / socket
failure, rather than only in `detail` / `query`. Assert both logs and failure outputs are safe.

### P2-2 — A failed manual reconciliation can suppress retries for the rest of the UTC date

**Location:** `insight/philips_cv/load.js:524`, with preservation of the old marker at `:541` and the
failure record at `:559`.

`reconcile_is_due` checks only `done_on === today`; it ignores both the last run's status and any
remaining work. A later failed manual `reconcile --apply` preserves a previous same-day `done_on`,
so the next scheduled stage skips reconciliation despite the failed repair. This disagrees with
§10.5's successful-run condition and the promised retry of unfinished reconciliation.

**Concrete synthetic input:**

1. The morning reconciliation succeeded with `done_on = '2026-12-02'`.
2. A late commit introduces a difference below the extract watermark.
3. At noon, manual `reconcile --apply` finds it, but its repair throws `statement timeout`.
4. `reconcile_step` writes `last_run_status = 'error'` while retaining `done_on = '2026-12-02'`.
5. At 12:48, `reconcile_is_due(row, '2026-12-02')` returns **false**. The regular extract cannot
   see that below-watermark commit, so it stays stale until the next date rather than retrying next run.

Reproduced using the real `reconcile_step` with an in-memory connection / failing apply dependency:
`status: error`, `done_on: 2026-12-02`, `next_run_due: false`.

**Proposed fix:** consider a reconciliation satisfied only when its row has status `ok`, its completion
date is today, and no repairs remain. Retaining the previous completed date for history is fine; it
must not override a later error / unfinished run. Add same-date-success → failed-manual-repair →
scheduled-retry coverage, alongside the existing previous-date failure tests.

### P2-3 — Stage rehearsal can PASS while its forced reconciliation still has repairs left

**Location:** `insight/philips_cv/stage.js:213` and `:258`.

The rehearsal's `caught_up` flag checks only ordinary extract backlog. Its forced reconciliation can
return `left > 0` after the agreed one repair batch, then the final run explicitly turns reconciliation
off. Neither the transition to verification nor the final `ok` predicate checks reconciliation debt.
Because fact verification is limited to touched systems, remaining differences on another system need
not make any verifier fail. Full derive equality also cannot reveal source facts that have not yet
been repaired into the facts table.

**Concrete synthetic input:** the ordinary frontier is caught up, but two different systems each have
an oversized differing export below the watermark. The forced reconciliation repairs system A's
group, returning `{ differ: 2, repaired: 1, left: 1, systems: ['SME00001'] }`. System B is untouched;
the next no-new-rows run skips reconciliation. With valid derived rows for the currently stored facts,
the rehearsal returns PASS and `caught_up: true` while one source repair remains.

Reproduced by running the real `rehearse_stage` with the existing DB-free rehearsal fake and that
reconciliation result: `ok: true`, `caught_up: true`, `reconcile_left: 1`, with only system A verified.

**Proposed fix:** fail the bounded rehearsal explicitly as incomplete when the forced reconciliation
leaves repairs, or continue bounded reconciliation runs until it drains within the rehearsal's cap.
The simpler fix is an explicit incomplete result with `left` reported, rollback, and no PASS. Keep
the live stage's one-repair-batch policy unchanged. Add a two-system, more-than-one-repair-batch
regression so a clean ordinary extract / derive cannot conceal reconciliation debt.

## P3

None.

## Validation and limits

All execution used Node **16.20.2**. A temporary preload outside the repository replaced dotenv loading
with a no-op and blocked network connections. No `.env` was read, no CLI / job was executed against
an environment, and `rehearse5.sh` was inspected but not run.

| Check | Result |
|---|---|
| Vendored wrapper | SHA-256 matches the pinned digest and GE file byte-for-byte |
| `node --test processing/ jobs/` | 12/12 test files PASS |
| `node --test insight/philips_cv/test/` | 5/6 test files PASS; the stage file has 26/27 cases PASS |
| Remaining stage test | Fresh-process test cannot capture child output: sandbox `spawnSync /usr/bin/node EPERM`; reproduced with an unrelated hello-only child, independently of the preload |
| Equivalent off test | Launched directly from the shell in a fresh Node process: disabled result, zero further modules, zero events — PASS |
| Hook comparison | Reran in a temporary copy, after checking its two index snapshots equal this commit and its parent; differences match the documented caller require / stage events; CT identical; flush / exit preserved |
| Targeted edge probes | Reproduced all three findings above using real functions and in-memory dependencies; emitted only safe aggregate results |
| Existing rehearsal evidence | Read `rehearse5.sh`, `rehearse5.log`, `stage_run.js` and the hook harness / recorded comparison; the recorded local replay, deadline recovery and lock cases pass |
| Existing prod evidence | Read SQL / aggregate outputs 93–95 only; did not rerun them or any other prod query |

The two-lock ordering / normal cleanup, pending recovery and stored derive watermark follow the agreed
design. I found no additional defect in the core split / frontier change for one-system, override,
no-candidate or interleaved-group cases. The hook harness supports the stated isolation boundary; it
does not itself execute real ingest or establish production timing. The agreed prod timing check,
off/on observations and CV-5 five-day watch remain future deployment requirements.

Only this review file was added. No finding reopens the accepted CV-2 / CV-3 algorithms or asks for
a new wrapper protocol, partition work, an extra review round, or a commit.
