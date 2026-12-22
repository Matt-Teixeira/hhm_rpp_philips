#!/usr/bin/env node
"use strict";
// Manual Philips CV extract commands (PLAN-PHILIPS-CV-INSIGHTS.md §8.4, §8.5). The live stage (CV-5, §10) runs from the PHILIPS_CV job via ./index.js; here: the manual commands and its rehearsal.
//   node insight/philips_cv/cli.js [--dry-run] [--from YYYY-MM-DD --to YYYY-MM-DD] [--system S]
//       DEFAULT. READ-ONLY. Extracts the export groups captured in [from, to) (default: the previous
//       calendar month, UTC) in memory, as if nothing were extracted, and compares every (system, metric,
//       dim) and every (system, day, status) with the independent SQL (verify.js). Prints the accuracy
//       numbers (seconds per status, the worst day, rows read per row extracted). Writes nothing.
//   node insight/philips_cv/cli.js --apply [--system S] [--batches N]
//       Asks for the database name, then APPLY. As insight_writer: from the watermark, one transaction per
//       batch (exports, spans, rebuilt days, watermark), then the software-version facts. --system extracts
//       one system and leaves the shared watermark where it is. Run `verify` after.
//   node insight/philips_cv/cli.js verify [--system S]
//       READ-ONLY. Stored facts and day statuses against the independent SQL.
//   node insight/philips_cv/cli.js reconcile [--apply] [--system S]
//       READ-ONLY without --apply: the groups of the attached months whose source (rows, max id) differs
//       from their exports row (Q34). With --apply (confirmation as above, all systems): re-reads them and
//       records the UTC date in job_state 'philips_cv_reconcile' when none is left (plan §10.5).
//   node insight/philips_cv/cli.js stage --rehearse
//       CV-5 (§10.8). As insight_writer, asks for the database name. The stage as the PHILIPS_CV job would run
//       it (one batch a run, until caught up; a forced reconciliation; a run with no new rows), in ONE
//       REPEATABLE READ transaction that is rolled back, with the checks on the uncommitted state.
//   node insight/philips_cv/cli.js derive [--apply [--full]]
//       CV-3 (§9). As insight_writer. Without --apply: a rehearsal in ONE transaction that is rolled back
//       (full rebuild twice, the pending-days path, verify-derive on the uncommitted rows); asks for the
//       database name. With --apply (database name, then APPLY): the days the extract recorded as pending
//       (or every system with --full), then the codes if owed.
//   node insight/philips_cv/cli.js verify-derive
//       READ-ONLY. Daily, codes, the leak check and the derived queries against independent SQL / JS.
//   node insight/philips_cv/cli.js findings [--apply]
//       CV-4 (§12). As insight_writer; every run replays every system (Q79). Without --apply: a rehearsal in ONE
//       transaction that is rolled back (two passes, a truncated pass then a full one, a pass from empty,
//       verify-findings on the uncommitted rows); asks for the database name; prints the findings. With --apply
//       (database name, then APPLY): one transaction per system, then job_state 'philips_cv_findings'.
//   node insight/philips_cv/cli.js verify-findings
//       READ-ONLY. Stored findings against the independent SQL, the pcv_* catalog, invariants, the evidence check.
// Output: counts, system ids, metric keys and closed-vocabulary dims only (§8.6).
const crypto = require("crypto");
const readline = require("readline");

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function prev_month(now = new Date()) {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const from = new Date(Date.UTC(m === 0 ? y - 1 : y, m === 0 ? 11 : m - 1, 1)).toISOString().slice(0, 10);
  const to = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
  return { from, to };
}

function args(argv, now = new Date()) {
  const a = { cmd: "dry-run", apply: false, full: false, rehearse: false, system: null, batches: null, from: null, to: null };
  let i = 0;
  if (["verify", "reconcile", "derive", "verify-derive", "stage", "findings", "verify-findings"].includes(argv[0])) { a.cmd = argv[0]; i = 1; }
  const val = (k) => { const v = argv[++i]; if (v === undefined) throw new Error(`${k} needs a value`); return v; };
  for (; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--dry-run") { if (a.cmd !== "dry-run") throw new Error("--dry-run is the default command only"); }
    else if (k === "--apply") a.apply = true;
    else if (k === "--full") a.full = true;
    else if (k === "--rehearse") a.rehearse = true;
    else if (k === "--system") { a.system = val(k); if (!/^[A-Z0-9_]+$/.test(a.system)) throw new Error("--system needs a system id"); }
    else if (k === "--batches") { const v = val(k); if (!/^[1-9]\d*$/.test(v)) throw new Error("--batches needs a positive integer"); a.batches = Number(v); }
    else if (k === "--from") { a.from = val(k); if (!DAY.test(a.from)) throw new Error("--from needs YYYY-MM-DD"); }
    else if (k === "--to") { a.to = val(k); if (!DAY.test(a.to)) throw new Error("--to needs YYYY-MM-DD"); }
    else throw new Error(`unknown argument ${k}`);
  }
  if (a.cmd === "stage" && (argv.length !== 2 || !a.rehearse)) throw new Error("stage takes exactly --rehearse (the live stage runs only from the PHILIPS_CV job)");
  if (a.rehearse && a.cmd !== "stage") throw new Error("--rehearse is only for stage");
  if (a.full && a.cmd !== "derive") throw new Error("--full is only for derive");
  if (a.cmd === "derive" && (a.system || a.batches || a.from || a.to)) throw new Error("derive takes only --apply and --full");
  if (a.cmd === "derive" && a.full && !a.apply) throw new Error("--full needs --apply (the rehearsal always rebuilds in full)");
  if (a.cmd === "verify-derive" && argv.length > 1) throw new Error("verify-derive takes no options");
  if (a.cmd === "verify-findings" && argv.length > 1) throw new Error("verify-findings takes no options");
  if (a.cmd === "findings" && (a.system || a.batches || a.from || a.to)) throw new Error("findings takes only --apply (every run replays every system, Q79)");
  if (a.cmd === "dry-run" && a.apply) a.cmd = "apply";
  if (argv.includes("--dry-run") && a.apply) throw new Error("--dry-run and --apply exclude each other");
  if (a.cmd === "verify" && (a.apply || a.batches || a.from || a.to)) throw new Error("verify takes only --system");
  if (a.cmd === "reconcile" && (a.batches || a.from || a.to)) throw new Error("reconcile takes only --apply and --system");
  if (a.cmd === "reconcile" && a.apply && a.system) throw new Error("reconcile --apply works on every system (it records the day, plan §10.5)");
  if (a.cmd === "apply" && (a.from || a.to)) throw new Error("--apply works from the watermark: no --from / --to");
  if (a.cmd === "dry-run") {
    if (a.batches) throw new Error("--batches is only for --apply");
    const d = prev_month(now);
    a.from = a.from || d.from;
    a.to = a.to || d.to;
    if (a.from >= a.to) throw new Error("--from must be before --to");
  }
  return a;
}

async function assert_read_only(db) {
  if ((await db.one("SHOW default_transaction_read_only")).default_transaction_read_only !== "on") throw new Error("not a read-only session");
}

// READ-ONLY dry run + independent SQL.
async function dry_run(db, { from, to, system = null, log = () => {} }) {
  const { run_dry, LIST_RANGE_SQL } = require("./load");
  const { expected, compare } = require("./verify");
  await assert_read_only(db);
  return db.task(async (c) => {
    const t0 = Date.now();
    const r = await run_dry(c, { from, to, system, log });
    const t1 = Date.now();
    const groups = await c.any(LIST_RANGE_SQL, [from, to, system]);
    const want = await expected(c, { groups });
    const status = new Map();
    for (const x of r.day_rows) for (const s of ["exact", "resolved", "added", "split", "edge"]) if (x[`n_${s}`]) status.set(`${x.system_id}|${x.local_day}|${s}`, x[`n_${s}`]);
    const facts = compare(r.cells, want.facts);
    const st = compare(status, want.status);
    const sec = r.seconds;
    const all = sec.n_exact + sec.n_resolved + sec.n_added + sec.n_split + sec.n_edge;
    return {
      range: { from, to, system }, groups: r.plan.groups, batches: r.plan.batches, days: r.days, ms: { extract: t1 - t0, sql: Date.now() - t1 },
      stats: r.stats,
      accuracy: { seconds: sec, not_exact_share: all ? 1 - sec.n_exact / all : 0, worst_day: r.worst_day,
        rows_read_per_row: r.stats.rows ? r.stats.rows_read_for_days / r.stats.rows : 0 },
      facts: { total: [...r.cells.values()].reduce((s, n) => s + n, 0), cells: facts.cells, n_diffs: facts.diffs.length, diffs: facts.diffs.slice(0, 30) },
      status: { cells: st.cells, n_diffs: st.diffs.length, diffs: st.diffs.slice(0, 30) },
      multi_output_seconds: want.multi_output_seconds,
      ok: !facts.diffs.length && !st.diffs.length,
    };
  });
}

// Typed confirmation before any writer run (as GE's insight CLIs).
async function confirm(db, { what = "EXTRACT", apply = true, input = process.stdin, out = (s) => process.stdout.write(s) } = {}) {
  const t = await db.one("SELECT current_database() AS db, current_user AS usr");
  out(`target: database=${t.db} host=${process.env.PGHOST || process.env.PG_HOST} user=${t.usr} — Philips CV ${what} ${apply ? "APPLY (writes)" : "REHEARSAL (rolled back)"}\n`);
  const rl = readline.createInterface({ input, terminal: false });
  const it = rl[Symbol.asyncIterator]();
  const ask = async (q) => {
    out(q);
    const { value, done } = await it.next();
    if (done) throw new Error("no input: aborted");
    if (!input.isTTY) out(`${value}\n`);
    return value.trim();
  };
  try {
    if ((await ask("Type the database name to continue: ")) !== t.db) throw new Error("database name mismatch: aborted");
    if (apply && (await ask("Type APPLY to write: ")) !== "APPLY") throw new Error("not confirmed: aborted");
  } finally {
    rl.close();
  }
}

const print = (o) => console.log(JSON.stringify(o, null, 2));

async function main() {
  const a = args(process.argv.slice(2));
  const { connect, pgp } = require("../db");
  const load = require("./load");
  const ro = a.cmd === "dry-run" || a.cmd === "verify" || a.cmd === "verify-derive" || a.cmd === "verify-findings" || (a.cmd === "reconcile" && !a.apply);
  const db = connect(ro ? "readonly" : "writer", { statementTimeoutMs: 1800000, applicationName: "insight_philips_cv" });
  try {
    if (a.cmd === "dry-run") {
      const r = await dry_run(db, { ...a, log: (s) => console.error(s) });
      print(r);
      console.log(`dry run (read-only): ${r.ok ? "PASS: extract = independent SQL" : "FAIL"}`);
      if (!r.ok) process.exitCode = 1;
      return;
    }
    if (a.cmd === "verify") {
      await assert_read_only(db);
      const r = await db.task((c) => require("./verify").verify_stored(c, { system: a.system }));
      print(r);
      console.log(`verify (read-only): ${r.ok ? "PASS" : "FAIL"}`);
      if (!r.ok) process.exitCode = 1;
      return;
    }
    if (a.cmd === "verify-derive") {
      await assert_read_only(db);
      const r = await db.task((c) => require("./verify_derive").verify_derive(c));
      print(r);
      console.log(`verify-derive (read-only): ${r.ok ? "PASS" : "FAIL"}`);
      if (!r.ok) process.exitCode = 1;
      return;
    }
    if (a.cmd === "derive") {
      const { run_derive } = require("./derive");
      const { verify_derive } = require("./verify_derive");
      await confirm(db, { what: "DERIVE", apply: a.apply });
      const r = await run_derive(db, { mode: a.apply ? "apply" : "rehearse", full: a.full, run_id: crypto.randomUUID(), verify: verify_derive,
        log: (s) => console.log(s) });
      print(r);
      if (r.skipped) process.exitCode = 1;
      else if (!a.apply) {
        const ok = r.second_pass_identical && r.pending_days_identical && r.verified && r.verified.ok;
        console.log(`derive rehearsal (rolled back): ${ok ? "PASS" : "FAIL"}`);
        if (!ok) process.exitCode = 1;
      }
      return;
    }
    if (a.cmd === "verify-findings") {
      await assert_read_only(db);
      // One read-only snapshot: a stage run committing meanwhile cannot make the reads disagree.
      const mode = new pgp.txMode.TransactionMode({ tiLevel: pgp.txMode.isolationLevel.repeatableRead, readOnly: true });
      const r = await db.tx({ mode }, (c) => require("./findings/verify").run_verify(c, { log: (s) => console.log(s) }));
      console.log(`verify-findings (read-only): ${r.ok ? "PASS" : "FAIL"}`);
      if (!r.ok) process.exitCode = 1;
      return;
    }
    if (a.cmd === "findings") {
      const { run_findings } = require("./findings/run");
      await confirm(db, { what: "FINDINGS", apply: a.apply });
      const r = await run_findings(db, { mode: a.apply ? "apply" : "rehearse", run_id: crypto.randomUUID(), log: (s) => console.log(s) });
      if (r.skipped) { print(r); process.exitCode = 1; return; }
      if (r.rows) print_findings(r.rows);
      const { rows, ...rest } = r;
      print(rest);
      if (!a.apply) {
        console.log(`findings rehearsal (rolled back): ${r.ok ? "PASS" : "FAIL"}`);
        if (!r.ok) process.exitCode = 1;
      }
      return;
    }
    if (a.cmd === "stage") {
      const { rehearse_stage } = require("./stage");
      await confirm(db, { what: "STAGE", apply: false });
      const r = await rehearse_stage(db, { log: (s) => console.log(s) });
      print(r);
      if (r.skipped) { process.exitCode = 1; return; }
      console.log(`stage rehearsal (rolled back): ${r.ok ? "PASS" : "FAIL"}`);
      if (!r.ok) process.exitCode = 1;
      return;
    }
    if (a.cmd === "reconcile" && !a.apply) {
      await assert_read_only(db);
      const r = await db.task((c) => load.reconcile_plan(c, { system: a.system }));
      print({ watermark: r.watermark, groups: r.groups, differ: r.differ.length, sample: r.differ.slice(0, 20) });
      return;
    }
    await confirm(db, { what: a.cmd === "reconcile" ? "RECONCILE" : "EXTRACT" });
    const run_id = crypto.randomUUID();
    let r;
    if (a.cmd === "reconcile") {
      r = await load.run_reconcile(db, { run_id, log: (s) => console.log(s) });
    } else {
      r = await load.run_apply(db, { run_id, system: a.system, max_batches: a.batches, log: (s) => console.log(s) });
    }
    print(r);
    if (r.skipped) process.exitCode = 1;
  } finally {
    db.$pool.end();
  }
}

if (require.main === module) main().catch((e) => { console.error(`FAILED: ${require("./safe_error").safe_message(e)}`); process.exitCode = 2; });

// One line per finding: system, key, severity, opened day, status / resolved day, data_through, observed.
function print_findings(rows) {
  const xs = [...rows].sort((a, b) => (a.system_id + a.finding_key + a.opened_at).localeCompare(b.system_id + b.finding_key + b.opened_at));
  console.log("system_id\tfinding_key\tseverity\topened\tstatus\tdata_through\tobserved");
  for (const r of xs) {
    console.log([r.system_id, r.finding_key, r.severity, r.evidence.opened_day, r.status === "open" ? "open" : `resolved ${r.evidence.resolved_day}`,
      r.data_through, r.observed === null ? "" : r.observed].join("\t"));
  }
}

module.exports = { args, dry_run, confirm, prev_month, print_findings };
