#!/usr/bin/env node
"use strict";
// Manual Philips MRI extract commands (PLAN-PHILIPS-MRI-INSIGHTS.md §9). The live stage (MRI-5) will run from the
// PHILIPS_MRI_LOG jobs; here the manual commands.
//   node insight/philips_mri/cli.js [--dry-run] [--from ISO --to ISO] [--system S]
//       DEFAULT. READ-ONLY (one REPEATABLE READ, read-only transaction). Extracts the capture groups captured in
//       [from, to) (default: the last 2 hours) in memory, as if nothing were extracted, and compares them with the
//       independent SQL (verify.js): cells per system x day x metric, and the E / W / F identity per group.
//   node insight/philips_mri/cli.js --apply [--system S] [--batches N]
//       Asks for the database name, then APPLY. As insight_writer: from the watermark, one transaction per batch.
//       --system extracts one system and leaves the shared watermark where it is. Run `verify` after.
//   node insight/philips_mri/cli.js verify --from ISO --to ISO [--system S]
//       READ-ONLY. The stored rows of the capture groups in [from, to) against the independent SQL.
//   node insight/philips_mri/cli.js reconcile [--from ISO] [--apply]
//       READ-ONLY without --apply: the groups captured since --from (default: the earlier of 3 days ago and one day
//       before the last successful reconcile --apply) whose source (rows, max id) differs from their captures row.
//       With --apply (confirmation as above): re-reads them; the watermark doesn't move.
//   node insight/philips_mri/cli.js backfill --from DATE --to DATE [--apply [--days N] [--pause-ms N]]
//       The throttled first fill (plan §9.4), capture days [from, to). READ-ONLY without --apply: the days left after
//       the backfill's progress row. With --apply (confirmation as above): day by day, batches of 100,000 rows with a
//       pause between (default 2000 ms); --days stops after N days. Resumes where a stopped run ended.
//   node insight/philips_mri/cli.js start-watermark --to DATE [--apply]
//       READ-ONLY without --apply: the watermark the regular extract would start from after a backfill through the
//       day before --to. With --apply: writes it; refused while the extract already has one or the backfill is short.
//   node insight/philips_mri/cli.js derive [--apply [--full]]
//       MRI-3 (plan §10). Without --apply: the REHEARSAL, one transaction rolled back (full rebuild twice, the
//       pending-days path, derive-verify on the uncommitted rows); asks for the database name. With --apply
//       (confirmation as above): the pending days (or every system with --full), the families if owed.
//   node insight/philips_mri/cli.js derive-verify
//       READ-ONLY. Daily, families, the leak check and the capabilities query against independent SQL / JS.
//   node insight/philips_mri/cli.js magnet [--source rmmu_magnet|stt_magnet] [--apply]
//       The magnet extract (plan §9.3). READ-ONLY without --apply: every source row into memory, content-deduped, and
//       compared with the independent SQL (verify_magnet.js) per system x dim x value. With --apply (confirmation
//       as above): from each source's watermark, plus the replay since the last successful run.
//   node insight/philips_mri/cli.js magnet-verify [--source S]
//       READ-ONLY. insight.philips_mri_magnet_facts against the independent SQL.
// Times: an ISO date (UTC midnight) or a time WITH a zone (Z or +hh:mm); both are sent to SQL as UTC (P3-4).
// Exit status: 0 clean, 2 when a dry run or verify finds a difference (the report is still printed), 1 on failure.
// Output: counts, system ids, metric keys and closed dims only (Q5, Q21).
const crypto = require("crypto");
const readline = require("readline");

const ISO = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;
// -> the instant as UTC ISO; a date alone is UTC midnight (JS and SQL then read it the same way)
const utc = (k, v) => {
  if (!ISO.test(v)) throw new Error(`${k} needs an ISO date, or a time with a zone (Z or +hh:mm)`);
  const d = new Date(/T/.test(v) ? v : `${v}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) throw new Error(`${k}: not a valid time`);
  return d.toISOString();
};

function args(argv, now = new Date()) {
  const a = { cmd: "dry-run", apply: false, system: null, batches: null, from: null, to: null };
  let i = 0;
  if (["verify", "reconcile", "magnet", "magnet-verify", "backfill", "start-watermark", "derive", "derive-verify"].includes(argv[0])) { a.cmd = argv[0]; i = 1; }
  const val = (k) => { const v = argv[++i]; if (v === undefined) throw new Error(`${k} needs a value`); return v; };
  for (; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--dry-run") { if (a.cmd !== "dry-run") throw new Error("--dry-run is the default command only"); }
    else if (k === "--apply") a.apply = true;
    else if (k === "--full") a.full = true;
    else if (k === "--system") { a.system = val(k); if (!/^[A-Z0-9_]+$/.test(a.system)) throw new Error("--system needs a system id"); }
    else if (k === "--batches") { const v = val(k); if (!/^[1-9]\d*$/.test(v)) throw new Error("--batches needs a positive integer"); a.batches = Number(v); }
    else if (k === "--source") { a.source = val(k); if (!["rmmu_magnet", "stt_magnet"].includes(a.source)) throw new Error("--source is rmmu_magnet or stt_magnet"); }
    else if (k === "--days") { const v = val(k); if (!/^[1-9]\d*$/.test(v)) throw new Error("--days needs a positive integer"); a.days = Number(v); }
    else if (k === "--pause-ms") { const v = val(k); if (!/^\d+$/.test(v)) throw new Error("--pause-ms needs a whole number"); a.pause_ms = Number(v); }
    else if (k === "--from") a.from = utc(k, val(k));
    else if (k === "--to") a.to = utc(k, val(k));
    else throw new Error(`unknown argument ${k}`);
  }
  if (argv.includes("--dry-run") && a.apply) throw new Error("--dry-run and --apply exclude each other");
  if (a.source && !a.cmd.startsWith("magnet")) throw new Error("--source is for magnet and magnet-verify");
  if (a.cmd.startsWith("magnet")) {
    if (a.batches || a.from || a.to || a.system) throw new Error(`${a.cmd} takes only --source${a.cmd === "magnet" ? " and --apply" : ""}`);
    if (a.cmd === "magnet-verify" && a.apply) throw new Error("magnet-verify is read-only");
    return a;
  }
  if (a.full && a.cmd !== "derive") throw new Error("--full is only for derive");
  if (a.cmd === "derive" || a.cmd === "derive-verify") {
    if (argv.slice(1).some((x) => !["--apply", "--full"].includes(x))) throw new Error(`${a.cmd} takes only --apply and --full`);
    if (a.cmd === "derive-verify" && argv.length > 1) throw new Error("derive-verify takes no options");
    if (a.full && !a.apply) throw new Error("--full needs --apply (the rehearsal always rebuilds in full)");
    return a;
  }
  if ((a.days || a.pause_ms !== undefined) && !(a.cmd === "backfill" && a.apply)) throw new Error("--days and --pause-ms are for backfill --apply");
  if (a.cmd === "backfill" || a.cmd === "start-watermark") {
    const day = (k, v) => { if (!/T00:00:00\.000Z$/.test(v)) throw new Error(`${a.cmd} ${k} needs a date`); return v.slice(0, 10); };
    if (a.batches || a.system) throw new Error(`${a.cmd} takes no --batches or --system`);
    if (a.cmd === "start-watermark" && (a.from || !a.to)) throw new Error("start-watermark takes --to and optionally --apply");
    if (a.cmd === "backfill" && (!a.from || !a.to)) throw new Error("backfill takes --from and --to");
    if (a.to && Date.parse(a.to) > now.getTime()) throw new Error(`${a.cmd} --to must not be in the future`);
    if (a.from) a.from = day("--from", a.from);
    a.to = day("--to", a.to);
    if (a.from && a.from >= a.to) throw new Error("--from must be before --to");
    return a;
  }
  if (a.cmd === "dry-run" && a.apply) a.cmd = "apply";
  if (a.cmd === "apply" && (a.from || a.to)) throw new Error("--apply works from the watermark: no --from / --to");
  if (a.cmd === "verify" && (a.apply || a.batches || !a.from || !a.to)) throw new Error("verify takes --from, --to and optionally --system");
  if (a.cmd === "reconcile" && (a.batches || a.to || a.system)) throw new Error("reconcile takes only --from and --apply");
  if (a.cmd === "dry-run") {
    if (a.batches) throw new Error("--batches is only for --apply");
    a.to = a.to || now.toISOString();
    a.from = a.from || new Date(Date.parse(a.to) - 2 * 3600e3).toISOString();
  }
  if (a.from && a.to && Date.parse(a.from) >= Date.parse(a.to)) throw new Error("--from must be before --to");
  return a;
}

const ro_tx = (pgp) => ({ mode: new pgp.txMode.TransactionMode({ tiLevel: pgp.txMode.isolationLevel.repeatableRead, readOnly: true }) });

async function dry_run(db, pgp, { from, to, system = null, log = () => {} }) {
  const { run_dry } = require("./load");
  const V = require("./verify");
  return db.tx(ro_tx(pgp), async (c) => {
    const t0 = Date.now();
    const r = await run_dry(c, { from, to, system, log });
    const t1 = Date.now();
    const want = await V.expected(c, { from, to, system });
    const by = {};
    for (const [k, v] of r.cells) { const m = k.split("|")[2]; by[m] = (by[m] || 0) + v.n; }
    return { range: { from, to, system }, groups: r.plan.groups, batches: r.plan.batches, ms: { extract: t1 - t0, sql: Date.now() - t1 }, stats: r.stats,
      by_metric: by, ...report(V, r.cells, V.dry_severity(r.groups), r.groups.length, want) };
  });
}

async function verify(db, pgp, { from, to, system = null }) {
  const V = require("./verify");
  return db.tx(ro_tx(pgp), async (c) => {
    const want = await V.expected(c, { from, to, system });
    const got = await V.stored(c, { from, to, system });
    return { range: { from, to, system }, ...report(V, got.cells, got.severity, got.groups, want) };
  });
}

// cells and severity, with the scope verify does not cover stated (P2-4)
function report(V, cells_got, sev_got, groups, want) {
  const cells = V.compare(cells_got, want.cells);
  const sev = V.severity(sev_got, want.ewf, groups);
  return {
    cells: { compared: cells.cells, n_diffs: cells.diffs.length, diffs: cells.diffs.slice(0, 30) },
    severity: { groups: sev.groups, compared: sev.cells, n_diffs: sev.diffs.length, diffs: sev.diffs.slice(0, 30) },
    unverified: cells.unverified,
  };
}

const magnet_sources = (a) => (a.source ? [a.source] : ["rmmu_magnet", "stt_magnet"]);

// READ-ONLY magnet dry run / verify: one snapshot per source. -> { sources: { s: { read, facts, skips, compared, n_diffs, diffs } } }
async function magnet_check(db, pgp, a, log = () => {}) {
  const M = require("./magnet");
  const VM = require("./verify_magnet");
  const out = { cmd: a.cmd, sources: {} };
  for (const s of magnet_sources(a)) {
    out.sources[s] = await db.tx(ro_tx(pgp), async (c) => {
      const want = await VM.expected(c, s);
      if (a.cmd === "magnet-verify") { const r = VM.compare(await VM.stored(c, s), want); return { compared: r.cells, facts: r.facts, n_diffs: r.diffs.length, diffs: r.diffs.slice(0, 30) }; }
      const t0 = Date.now();
      const d = await M.dry_source(c, s);
      log(`  ${s}: ${d.read} rows, ${d.facts.size} distinct facts (${Date.now() - t0} ms)`);
      const r = VM.compare(M.cells_of(d.facts.values()), want);
      return { read: d.read, facts: d.facts.size, skips: d.skips, compared: r.cells, n_diffs: r.diffs.length, diffs: r.diffs.slice(0, 30) };
    });
  }
  return out;
}
const magnet_clean = (r) => Object.values(r.sources).every((x) => x.n_diffs === 0);

function ask(q) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((res) => rl.question(q, (x) => { rl.close(); res(x.trim()); }));
}

async function confirm(db) {
  const name = (await db.one("SELECT current_database() AS d")).d;
  if ((await ask(`Type the database name to continue: `)) !== name) throw new Error("not confirmed");
  if ((await ask(`This writes insight.philips_mri_* in "${name}". Type APPLY to continue: `)) !== "APPLY") throw new Error("not confirmed");
}

async function main(argv) {
  const a = args(argv);
  const { connect, pgp } = require("../db");
  const { safe_message } = require("../philips_cv/safe_error");
  const print = (x) => process.stdout.write(JSON.stringify(x, null, 1) + "\n");
  const log = (m) => process.stderr.write(m + "\n");
  try {
    if (a.cmd === "derive-verify") {
      const db = connect("readonly", { applicationName: "insight-philips-mri", statementTimeoutMs: 600000 });
      try {
        const r = await db.tx(ro_tx(pgp), (c) => require("./verify_derive").verify_derive(c));
        print(r);
        return r.clean ? 0 : 2;
      } finally { await db.$pool.end(); }
    }
    if (a.cmd === "derive") {
      const db = connect("writer", { applicationName: "insight-philips-mri", statementTimeoutMs: 600000 });
      try {
        await confirm(db);
        const { run_derive } = require("./derive");
        const { verify_derive } = require("./verify_derive");
        const r = await run_derive(db, { mode: a.apply ? "apply" : "rehearse", full: !!a.full, run_id: crypto.randomUUID(), verify: verify_derive, log, safe_message });
        print(r);
        if (r.skipped) return 1;
        if (!a.apply) return r.second_pass_identical && r.pending_days_identical && r.verified && r.verified.clean ? 0 : 2;
        return 0;
      } finally { await db.$pool.end(); }
    }
    if (a.cmd === "dry-run" || a.cmd === "verify" || a.cmd === "magnet-verify" || (["reconcile", "magnet", "backfill", "start-watermark"].includes(a.cmd) && !a.apply)) {
      const db = connect("readonly", { applicationName: "insight-philips-mri", statementTimeoutMs: 600000 });
      try {
        if (a.cmd === "magnet" || a.cmd === "magnet-verify") { const r = await magnet_check(db, pgp, a, log); print(r); return magnet_clean(r) ? 0 : 2; }
        if (a.cmd === "backfill") { const L = require("./load"); print(await db.tx(ro_tx(pgp), (c) => L.backfill_status(c, a))); return 0; }
        if (a.cmd === "start-watermark") { const L = require("./load"); print(await db.tx(ro_tx(pgp), (c) => L.start_watermark_plan(c, a))); return 0; }
        if (a.cmd === "reconcile") { const { reconcile_plan } = require("./load"); print(await db.tx(ro_tx(pgp), (c) => reconcile_plan(c, { from: a.from }))); return 0; }
        const r = a.cmd === "dry-run" ? await dry_run(db, pgp, { ...a, log }) : await verify(db, pgp, a);
        print(r);
        return require("./verify").clean(r) ? 0 : 2;
      } finally { await db.$pool.end(); }
    }
    const L = require("./load");
    const db = connect("writer", { applicationName: "insight-philips-mri", statementTimeoutMs: 600000 });
    try {
      await confirm(db);
      const run_id = crypto.randomUUID();
      const r = await L.with_lock(db, async (conn) => {
        const pre = await L.preflight(conn, { mode: "apply", sources: a.cmd === "magnet" ? magnet_sources(a).map((x) => require("./magnet").SOURCES[x].table) : undefined });
        if (a.cmd === "backfill") return { preflight: pre, ...(await L.backfill(conn, { from: a.from, to: a.to, run_id, max_days: a.days, pause_ms: a.pause_ms, log, safe_message })) };
        if (a.cmd === "start-watermark") return { preflight: pre, ...(await L.set_start_watermark(conn, { to: a.to, run_id })) };
        if (a.cmd === "apply") return { preflight: pre, ...(await L.extract_step(conn, { run_id, system: a.system, max_batches: a.batches, log, safe_message })) };
        if (a.cmd === "magnet") {
          const M = require("./magnet");
          const out = { preflight: pre, sources: {} };
          for (const s of magnet_sources(a)) out.sources[s] = await M.apply_source(conn, L, s, { run_id, log });
          return out;
        }
        const started_at = new Date();
        const plan = await L.reconcile_plan(conn, { from: a.from, now: started_at });
        let out = { preflight: pre, reconcile: plan };
        if (plan.differ.length) {
          const x = await L.extract_step(conn, { run_id, log, safe_message, groups_override: plan.differ });
          out = { preflight: pre, reconcile: { ...plan, repaired: plan.differ.length - x.behind_groups, stats: x.stats } };
        }
        // the coverage a later reconcile starts from (P2-8); written only after a clean run
        await conn.tx((t) => L.write_job(t, { job: L.RECONCILE_JOB, watermark_id: 0, run_id, started_at, status: "ok", stats: { since: plan.since, differ: plan.differ.length } }));
        return out;
      });
      print(r);
    } finally { await db.$pool.end(); }
    return 0;
  } catch (e) {
    process.stderr.write(`FAILED: ${safe_message(e)}\n`);
    return 1;
  }
}

if (require.main === module) main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
module.exports = { args, dry_run, verify, main, report, utc, magnet_check, magnet_clean };
