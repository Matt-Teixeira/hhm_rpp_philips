"use strict";
// Codex MRI round 4 P2.8: the legacy rmmu history job stops when the cached file name could not be read (undefined)
// instead of selecting from indexOf(undefined) + 1 = 0 and replaying every file. Also P3.1: the shared Redis client
// listener prints the sanitized header only. The pool, Redis and files are stubbed.
const test = require("node:test");
const assert = require("assert");
const path = require("path");
const EventEmitter = require("events");

const root = path.join(__dirname, "..", "..", "..", "..");
function stub(rel, exports) {
  const id = require.resolve(path.join(root, rel));
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
stub("utils/db/pg-pool.js", {});
const reads = [];
const fsp = require("node:fs").promises;
const keep_read = fsp.readFile;

const history = require("../rmmu_history");

function system(last) {
  const events = [];
  return {
    events,
    job_id: "job", sme: "SME00000", run_log: "run", file_config: { parsers: ["rmmu_history"] },
    sysConfigData: { id: "SME00000", debian_server_path: "/x" }, directory_path: "/x/rmmu",
    I: "INFO", W: "WARN", E: "ERROR", cal: "CALL", det: "DETAIL", cat: "CATCH",
    files_in_dir: [],
    addLogEvent: async (type, run_log, fn, tag, note) => events.push({ type, note }),
    get_directory_files: async function () { this.files_in_dir = ["A.log", "B.log"]; },
    get_last_file_parsed: async function () { this.last_file_parsed = last; },
    update_files_to_process: function () {
      const i = this.files_in_dir.indexOf(this.last_file_parsed);
      this.files_in_dir = this.files_in_dir.slice(i + 1);
    },
  };
}

test("a failed cache read (undefined): no file selected or read, an E event", async () => {
  fsp.readFile = async (p) => { reads.push(p); return Buffer.from(""); };
  try {
    const S = system(undefined);
    await history(S);
    assert.deepStrictEqual(reads, []);
    assert.ok(S.events.some((e) => e.type === "ERROR" && /could not be read/.test(e.note.message)));
    assert.deepStrictEqual(S.files_in_dir, ["A.log", "B.log"], "nothing selected");
  } finally { fsp.readFile = keep_read; }
});

test("a cache read through B (the last file): nothing new is read", async () => {
  fsp.readFile = async (p) => { reads.push(p); return Buffer.from(""); };
  reads.length = 0;
  const keep = console.log; console.log = () => {};
  try {
    const S = system("B.log");
    await history(S);
    assert.deepStrictEqual(reads, []);
  } finally { fsp.readFile = keep_read; console.log = keep; }
});

test("P3.1: the Redis client's error listener prints the header only", async () => {
  const MARK = "PROBEWORDzz";
  let client;
  const rid = require.resolve("redis", { paths: [root] });
  const keep = require.cache[rid];
  require.cache[rid] = { id: rid, filename: rid, loaded: true, exports: { createClient: () => {
    client = new EventEmitter();
    client.connect = async () => { client.emit("error", Object.assign(new Error(`ERR SET SME00000.f.dat ${MARK} 192.0.2.10`), { code: "ECONNREFUSED" })); throw new Error("down"); };
    return client;
  } } };
  const iid = require.resolve(path.join(root, "redis/index.js"));
  delete require.cache[iid];
  const out = [];
  const log = console.log; console.log = (...a) => out.push(a.map((x) => (x && x.stack) || String(x)).join(" "));
  try {
    await assert.rejects(require(iid)());
  } finally { console.log = log; if (keep) require.cache[rid] = keep; else delete require.cache[rid]; delete require.cache[iid]; }
  assert.deepStrictEqual(out, ["Error ECONNREFUSED in redis client"]);
});
