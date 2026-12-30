// DRY RUN MODE
// Run any job with DRY_RUN=1 to do every read (Postgres, Redis, files on disk)
// but no writes. Writes are recorded to ./dry_run_output/<job>.<timestamp>.sql
// and summarised on stdout at exit, so output can be compared to a real run.
//
// Two layers of protection for Postgres:
//   1. PGOPTIONS puts every pooled connection in read-only mode, so the
//      server itself rejects INSERT/UPDATE/DELETE/DDL even if layer 2 misses one.
//   2. The shared pg-promise `db` is wrapped: statements that are not plain
//      SELECTs are recorded and skipped instead of being sent.
// Redis writes (SET/DEL/LPUSH/...) are recorded and skipped; reads pass through.
// File moves (move_to_archive) are recorded and skipped.

const fs = require("fs");
const path = require("path");

const isDryRun = () =>
  ["1", "true", "yes"].includes(String(process.env.DRY_RUN || "").toLowerCase());

const READ_ONLY_PG_OPTION = "-c default_transaction_read_only=on";
const WRITE_WORDS =
  /\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|DROP|ALTER|CREATE|GRANT|REVOKE|COPY|VACUUM|REINDEX|CALL|DO|LOCK|NEXTVAL|SETVAL)\b/i;
const PG_METHODS = [
  "none", "one", "many", "oneOrNone", "oneOrMany", "manyOrNone", "any",
  "result", "multiResult", "multi", "query", "func", "proc", "map", "each",
  "stream", "task", "taskIf", "tx", "txIf", "connect"
];
// Redis commands allowed through in dry run (all read-only)
const REDIS_READ_COMMANDS = new Set([
  "GET", "MGET", "EXISTS", "LRANGE", "LLEN", "LINDEX", "SMEMBERS", "SISMEMBER",
  "SCARD", "HGET", "HGETALL", "HMGET", "TTL", "TYPE", "STRLEN", "PING"
]);
const REDIS_PASSTHROUGH = new Set([
  "connect", "on", "once", "off", "removeListener", "quit", "close",
  "disconnect", "destroy", "isOpen", "isReady", "options",
  "get", "mGet", "exists", "lRange", "lLen", "sMembers", "sIsMember",
  "hGet", "hGetAll", "ping"
]);

const stats = { pg: {}, redis: {}, files: [] };
let outFile = null;

const ESC = { "\r": "\\r", "\n": "\\n", "\u2028": "\\u2028", "\u2029": "\\u2029", "\\": "\\\\" };
function out(line) {
  if (!outFile) {
    const dir = path.join(process.cwd(), "dry_run_output");
    fs.mkdirSync(dir, { recursive: true });
    const job = path.basename(process.argv[2] || "job").replace(/[^\w.-]/g, "_"); // a job name, or a tool's file argument
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    outFile = path.join(dir, `${job}.${ts}.sql`);
  }
  // one record per line: a line break inside a key or a path is escaped, so no value can start a record of its own
  // (round 9 P3-2)
  fs.appendFileSync(outFile, String(line).replace(/[\r\n\u2028\u2029\\]/g, (c) => ESC[c]) + "\n");
}

function queryText(q) {
  if (typeof q === "string") return q;
  if (q && typeof q.toString === "function") {
    // QueryFile / PreparedStatement / ParameterizedQuery
    if (q.text) return String(q.text);
    if (q.query) return String(q.query);
    return q.toString();
  }
  return String(q);
}

function isReadOnlySql(sql) {
  const s = sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "").trim();
  return /^(SELECT|SHOW|EXPLAIN)\b/i.test(s) && !WRITE_WORDS.test(s);
}

// "insert into "log"."philips_ct_eal"(...) values(...),(...)" -> log.philips_ct_eal
function describeWrite(sql) {
  const s = sql.replace(/\s+/g, " ").trim();
  const m =
    s.match(/^(insert into|update|delete from)\s+("?[\w]+"?(?:\."?[\w]+"?)?)/i) ||
    s.match(/^(\w+)\s+("?[\w.]+"?)/);
  const verb = m ? m[1].toUpperCase().split(" ")[0] : "UNKNOWN";
  const table = m ? m[2].replace(/"/g, "") : "?";
  let rows = null;
  if (verb === "INSERT") {
    const v = s.search(/\)\s*values\s*\(/i);
    // count tuples in a pgp multi-row insert; approximate if values contain "),("
    rows = v === -1 ? 1 : (s.slice(v).match(/\)\s*,\s*\(/g) || []).length + 1;
  }
  return { key: `${verb} ${table}`, rows };
}

// <string 12>, <number>, <array 3>, <object 4 keys>, <Buffer 10 bytes>, null ...: never a value
function shape(v, depth = 0) {
  if (v === null || v === undefined) return String(v);
  if (Buffer.isBuffer(v)) return `<Buffer ${v.length} bytes>`;
  if (Array.isArray(v)) return depth === 0 ? `[${v.map((x) => shape(x, 1)).join(", ")}]` : `<array ${v.length}>`;
  if (v instanceof Date) return "<Date>";
  if (typeof v === "string") return `<string ${v.length}>`;
  if (typeof v === "object") return `<object ${Object.keys(v).length} keys>`;
  return `<${typeof v}>`;
}

// The SQL text is not written (Codex MRI round 7 P1-1): a job can pass a statement already formatted with its values
// (pgp.helpers.insert), and the trace is a file on disk. Recorded: the method, the operation and table, the row
// estimate (tooling/parity_check.js reads that header line), the statement's length and the parameters' shape.
// Nothing is searched for in the SQL or the values (round 8 P1-1: an id-shaped token in a payload reached the trace
// and the parity query): the systems a run touches are recorded by note_systems, from the job's own system list.
function recordPg(method, q, values) {
  const sql = queryText(q);
  const { key, rows } = describeWrite(sql);
  const s = (stats.pg[key] = stats.pg[key] || { statements: 0, rows: 0 });
  s.statements += 1;
  s.rows += rows || 0;
  out(`-- [pg.${method}] ${key}${rows ? ` (~${rows} rows)` : ""}`);
  out(`-- sql: <${sql.length} chars>${values === undefined ? "" : ` values: ${shape(values)}`}`);
  out("");
}

// The systems the run processes (index.js, from the job's system query), once, in dry run only. Only ids of the form
// SME + five digits are written.
function note_systems(ids) {
  if (!isDryRun()) return;
  const ok = [...new Set((ids || []).map(String).filter((id) => SYSTEM_ID.test(id)))].sort();
  out(`${RUN_SYSTEMS} ${ok.join(" ")}`);
}
const SYSTEM_ID = /^SME\d{5}$/;
// the record of the run's systems; versioned, so a trace written before round 9 (whose "-- systems:" lines came from
// SQL text and values) is never read as one (round 9 P3-2)
const RUN_SYSTEMS = "-- run-systems v1:";

// -> the systems a trace's run-systems records list, or null when it has none (tooling/parity_check.js refuses it)
function systems_of(text) {
  const found = new Set();
  let any = false;
  for (const line of String(text).split("\n")) {
    if (!line.startsWith(RUN_SYSTEMS + " ") && line !== RUN_SYSTEMS) continue;
    any = true;
    for (const id of line.slice(RUN_SYSTEMS.length).trim().split(/\s+/)) if (SYSTEM_ID.test(id)) found.add(id);
  }
  return any ? [...found].sort() : null;
}

function guardPg(db) {
  // Layer 1: server-side read-only sessions. node-postgres reads PGOPTIONS when
  // each client is created, which happens lazily on first query.
  const existing = process.env.PGOPTIONS ? process.env.PGOPTIONS + " " : "";
  process.env.PGOPTIONS = existing + READ_ONLY_PG_OPTION;

  // Layer 2: skip and record writes before they reach the server.
  for (const method of PG_METHODS) {
    const original = db[method];
    if (typeof original !== "function") continue;
    db[method] = function (q, values, ...rest) {
      if (["tx", "task"].includes(method)) {
        // The callback runs against this guarded object: its writes are recorded and skipped, its reads go to the
        // pool (not one transaction: nothing is written, so there is nothing to keep atomic). logcurrent and STT
        // insert inside db.tx (Codex MRI round 1 P3.1); refusing it made a dry run fail where the live run inserts.
        const cb = typeof q === "function" ? q : values;
        if (typeof cb !== "function") throw new Error(`DRY_RUN: db.${method}() without a callback`);
        return Promise.resolve().then(() => cb.call(db, db));
      }
      if (["taskIf", "txIf", "connect", "stream", "map", "each"].includes(method)) {
        // Not used by this app; refuse rather than guess what they do.
        throw new Error(`DRY_RUN: db.${method}() is not supported in dry-run mode`);
      }
      const sql = queryText(q);
      if (isReadOnlySql(sql)) return original.call(db, q, values, ...rest);
      recordPg(method, q, values);
      switch (method) {
        case "none":
        case "oneOrNone":
          return Promise.resolve(null);
        case "result":
          return Promise.resolve({ rows: [], rowCount: 0, command: "DRY_RUN" });
        case "one":
        case "many":
        case "oneOrMany":
          return Promise.resolve(method === "one" ? {} : []);
        default:
          return Promise.resolve([]);
      }
    };
  }
}

// The key and each value's LENGTH only (Codex MRI round 5 P1-1): a cached value can be device output (a monitor line).
function recordRedis(cmd, args) {
  const key = String(args[0] ?? "");
  const name = cmd.toUpperCase();
  stats.redis[name] = (stats.redis[name] || 0) + 1;
  let shown = key.length > 200 ? key.slice(0, 200) + "..." : key;
  const values = args.slice(1).map((a) => `<${String(a).length} chars>`).join(" ");
  out(`-- [redis] ${name} ${shown}${values ? ` ${values}` : ""}`);
  return key;
}

// A raw command (sendCommand) in dry run: the name and each argument's length only (Codex MRI round 7 P3-4: the first
// argument is not always a key; EVAL's is the script)
function recordCommand(cmd, args) {
  const name = String(cmd).toUpperCase();
  stats.redis[name] = (stats.redis[name] || 0) + 1;
  out(`-- [redis] ${name} ${args.map((a) => `<${String(a).length} chars>`).join(" ")}`.trimEnd());
}

// EVAL in dry run (the monitor checkpoint, redis/philips_monitoring.js): the keys and each argument's length are
// recorded, the script is not run; 1 is "written"
function recordEval(script, opts) {
  const keys = (opts && Array.isArray(opts.keys) ? opts.keys : []).map(String);
  const args = opts && Array.isArray(opts.arguments) ? opts.arguments : [];
  stats.redis.EVAL = (stats.redis.EVAL || 0) + 1;
  out(`-- [redis] EVAL <script ${String(script).length} chars> keys ${keys.join(" ")} args ${args.map((a) => `<${Buffer.isBuffer(a) ? a.length : String(a).length} chars>`).join(" ")}`);
  return 1;
}

// Wrap a connected node-redis client so writes become no-ops.
function guardRedis(client) {
  if (!isDryRun()) return client;
  return new Proxy(client, {
    get(target, prop) {
      if (prop === "sendCommand") {
        return async (args, ...rest) => {
          const cmd = String(args[0]).toUpperCase();
          if (REDIS_READ_COMMANDS.has(cmd)) return target.sendCommand(args, ...rest);
          recordCommand(cmd, args.slice(1));
          return cmd === "LPUSH" || cmd === "RPUSH" || cmd === "DEL" ? 0 : "OK";
        };
      }
      if (prop === "eval") return async (script, opts) => recordEval(script, opts);
      if (prop === "set" || prop === "del" || prop === "lPush" || prop === "rPush") {
        return async (...args) => {
          recordRedis(prop, args);
          return prop === "set" ? "OK" : 0;
        };
      }
      const value = Reflect.get(target, prop, target);
      if (typeof prop === "symbol" || REDIS_PASSTHROUGH.has(prop)) {
        return typeof value === "function" ? value.bind(target) : value;
      }
      if (typeof value === "function") {
        return () => {
          throw new Error(`DRY_RUN: redis.${String(prop)}() is not allow-listed`);
        };
      }
      return value;
    }
  });
}

function recordFileMove(args) {
  stats.files.push(args);
  out(`-- [file] mv ${args.map((a) => JSON.stringify(a)).join(" ")}`);
}

function printSummary() {
  const lines = ["", "================ DRY RUN SUMMARY (nothing was written) ================"];
  const pgKeys = Object.keys(stats.pg).sort();
  lines.push(pgKeys.length ? "Postgres writes skipped:" : "Postgres writes skipped: none");
  for (const k of pgKeys) {
    const { statements, rows } = stats.pg[k];
    lines.push(`  ${k.padEnd(55)} statements=${statements}${rows ? `  rows~${rows}` : ""}`);
  }
  const rKeys = Object.keys(stats.redis).sort();
  lines.push(rKeys.length ? "Redis writes skipped:" : "Redis writes skipped: none");
  for (const k of rKeys) lines.push(`  ${k.padEnd(55)} count=${stats.redis[k]}`);
  lines.push(`File moves skipped: ${stats.files.length}`);
  if (outFile) lines.push(`Full detail: ${outFile}`);
  lines.push("=======================================================================");
  console.log(lines.join("\n"));
}

function install() {
  if (!isDryRun()) return false;
  const db = require("../utils/db/pg-pool");
  guardPg(db);
  process.on("exit", printSummary);
  console.log(
    `DRY_RUN enabled: Postgres sessions read-only (${READ_ONLY_PG_OPTION}); ` +
      "writes to Postgres/Redis/files are recorded, not executed."
  );
  return true;
}

module.exports = { install, isDryRun, guardRedis, guardPg, recordFileMove, isReadOnlySql, shape, note_systems, systems_of };
