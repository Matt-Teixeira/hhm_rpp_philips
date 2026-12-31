"use strict";
// Codex MRI round 3 P1.1: the REAL redis/philips_monitoring.js helpers and the REAL logger (utils/logger/log.js),
// with a Redis client stub that rejects. No serialised run-log event may carry the cached value, the error message,
// or the command's arguments, and a failed call must not throw a second error.
const test = require("node:test");
const assert = require("assert");
const path = require("path");

const root = path.join(__dirname, "..", "..", "..", "..");
const MARK = "MARKERzz9";
let mode = "reject"; // reject: get / set reject; connect: initRedis rejects; quit: quit rejects too
const quits = [];
const id = require.resolve(path.join(root, "redis/index.js"));
require.cache[id] = { id, filename: id, loaded: true, exports: async () => {
  if (mode === "connect") throw Object.assign(new Error(`connect ECONNREFUSED 192.0.2.10:6379 ${MARK}`), { code: "ECONNREFUSED" });
  const fail = (cmd, args) => { const e = new Error(`ERR ${cmd} ${args.join(" ")}`); e.command = { name: cmd, args }; throw e; };
  return {
    get: async (k) => fail("GET", [k]),
    mGet: async (ks) => fail("MGET", ks),
    eval: async (script, o) => fail("EVAL", [...o.keys, ...o.arguments]),
    set: async (k, v) => fail("SET", [k, v]),
    del: async (k) => fail("DEL", [k]),
    multi: () => { const q = []; const c = { set: (k, v) => { q.push(["SET", k, v]); return c; }, del: (k) => { q.push(["DEL", k]); return c; },
      exec: async () => fail("EXEC", q.flat()) }; return c; },
    quit: async () => { quits.push(1); if (mode === "quit") throw new Error(`quit ${MARK}`); },
  };
} };

// the logger's module loads the DB pool (for dbInsertLogEvents, not used here): stub the pool only
for (const rel of ["utils/db/pg-pool.js"]) { const p = require.resolve(path.join(root, rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports: {} }; }
const [addLogEvent] = require(path.join(root, "utils/logger/log"));
const H = require(path.join(root, "redis/philips_monitoring"));
const run = () => ({ run_id: "r", log_events: [] });
const LINE = `2026-12-09\t21:21:00\t0\t${MARK}`;
void addLogEvent;

for (const m of ["reject", "quit", "connect"]) {
  test(`${m}: cas_monitor_line logs the length only, returns "failed", no second throw`, async () => {
    mode = m; quits.length = 0;
    const r = run();
    assert.strictEqual(await H.cas_monitor_line("SME00000", "f.dat", { line: LINE, mark: "" }, LINE, { pos: 9, start: 3, h: "ab", p: "pp" }, r), "failed");
    const s = JSON.stringify(r.log_events);
    assert.ok(!s.includes(MARK), "the cached line, the message or the arguments reached the log");
    assert.ok(!s.includes("192.0.2.10"));
    assert.strictEqual(r.log_events.length, 1);
    assert.strictEqual(r.log_events[0].note.line_length, LINE.length);
    assert.match(r.log_events[0].err_msg, /^Error( E[A-Z]+)? in cas_monitor_line\n {4}at /);
    assert.strictEqual(quits.length, m === "connect" ? 0 : 1);
  });

  test(`${m}: the other three helpers log no value and do not throw`, async () => {
    mode = m;
    const r = run();
    assert.strictEqual(await H.getRedisLine("SME00000", `f${MARK}.dat`.replace(MARK, ""), r), undefined);
    assert.strictEqual(await H.getRedisLine("SME00000", "f.dat", r, true), undefined);
    // the RMMU file name is the cached value (Codex MRI round 4 P3.1)
    assert.strictEqual(await H.update_redis_last_file("SME00000", `rmmu_${MARK}.log`, "rmmu_magnet", r), false);
    assert.strictEqual(await H.get_last_cached_file("SME00000", "rmmu_magnet", r), undefined);
    const s = JSON.stringify(r.log_events);
    assert.ok(!s.includes(MARK) && !s.includes("192.0.2.10") && !s.includes("ERR "));
    assert.strictEqual(r.log_events.length, 4);
  });
}

// the helper captured initRedis at require: reload it against another stub client
function with_client(client, fn) {
  const keep = require.cache[id].exports;
  require.cache[id].exports = async () => client;
  delete require.cache[require.resolve(path.join(root, "redis/philips_monitoring"))];
  const H2 = require(path.join(root, "redis/philips_monitoring"));
  return Promise.resolve(fn(H2)).finally(() => { require.cache[id].exports = keep; });
}

const fake_redis = require("./fake_redis");
const PAIR = (line, mark) => new Map([["SME00000.f.dat", line], ...(mark ? [["SME00000.f.dat.pos", mark]] : [])]);

test("round 6 P2-3 / P2-5: the checkpoint is one conditional write of both keys (one EVAL whose write is one MSET)", async () => {
  const c = fake_redis(PAIR("old line", '{"pos":1,"start":0,"h":"old"}'));
  await with_client(c, async (H2) => {
    const r = run();
    const expect = { line: "old line", mark: '{"pos":1,"start":0,"h":"old"}' };
    assert.strictEqual(await H2.cas_monitor_line("SME00000", "f.dat", expect, LINE, { pos: 120, start: 80, h: "abcd", p: "pp" }, r), "ok");
    assert.deepStrictEqual(Object.fromEntries(c.store), { "SME00000.f.dat": LINE, "SME00000.f.dat.pos": '{"pos":120,"start":80,"h":"abcd","p":"pp"}' });
    assert.deepStrictEqual(r.log_events, []);
    assert.match(H2.CAS, /redis\.call\('MSET', KEYS\[1\], ARGV\[3\], KEYS\[2\], ARGV\[4\]\)/);
    assert.strictEqual((H2.CAS.match(/redis\.call\('(SET|DEL|MSET)'/g) || []).length, 1, "one write command");
  });
});

test("round 6 P2-3: a cache that changed since it was read (an overtaking writer) is not written: \"changed\", logged W, no value", async () => {
  const before = { "SME00000.f.dat": "newer line", "SME00000.f.dat.pos": '{"pos":9,"start":3,"h":"newer"}' };
  const c = fake_redis(new Map(Object.entries(before)));
  await with_client(c, async (H2) => {
    const r = run();
    for (const expect of [{ line: "old line", mark: "" }, { line: "newer line", mark: "" }, { line: "newer line", mark: '{"pos":1}' }]) {
      assert.strictEqual(await H2.cas_monitor_line("SME00000", "f.dat", expect, `${LINE}`, { pos: 120, start: 80, h: "abcd", p: "pp" }, r), "changed");
    }
    assert.deepStrictEqual(Object.fromEntries(c.store), before);
    assert.strictEqual(r.log_events.length, 3);
    assert.ok(!JSON.stringify(r.log_events).includes(MARK));
  });
});

test("round 6 P2-5: a rejected write changes neither key and is \"failed\"; no line or no mark writes nothing", async () => {
  const before = { "SME00000.f.dat": "old line" };
  const c = fake_redis(new Map(Object.entries(before)));
  c.hooks.fail_eval = 1;
  await with_client(c, async (H2) => {
    const r = run();
    assert.strictEqual(await H2.cas_monitor_line("SME00000", "f.dat", { line: "old line", mark: null }, LINE, { pos: 120, start: 80, h: "abcd", p: "pp" }, r), "failed");
    assert.strictEqual(await H2.cas_monitor_line("SME00000", "f.dat", { line: "old line", mark: null }, "", { pos: 1, start: 0, h: "x", p: "pp" }, r), "failed");
    assert.strictEqual(await H2.cas_monitor_line("SME00000", "f.dat", { line: "old line", mark: null }, LINE, null, r), "failed");
    assert.deepStrictEqual(Object.fromEntries(c.store), before);
    assert.strictEqual(c.evals, 1);
    assert.ok(!JSON.stringify(r.log_events).includes(MARK));
  });
});

test("getRedisLine with_mark: one MGET of raw bytes; { line, mark, has_mark, expect }; an unparsable mark is null but present", async () => {
  const c = fake_redis();
  const calls = [];
  const client = { ...c, get: async (k) => { calls.push(["get", k]); return c.get(k); },
    mGet: async (...a) => { const ks = a[a.length - 1]; calls.push(["mGet", a.length === 2 && a[0] && a[0].returnBuffers === true, ...ks]); return c.mGet(...a); } };
  await with_client(client, async (H2) => {
    const r = run();
    const MK = '{"pos":120,"start":80,"h":"abcd","p":"pp"}';
    c.store.set("SME00000.f.dat", LINE);
    c.store.set("SME00000.f.dat.pos", MK);
    assert.deepStrictEqual(await H2.getRedisLine("SME00000", "f.dat", r, true),
      { line: LINE, mark: { pos: 120, start: 80, h: "abcd", p: "pp" }, has_mark: true, expect: { line: Buffer.from(LINE), mark: Buffer.from(MK) } });
    assert.deepStrictEqual(calls, [["mGet", true, "SME00000.f.dat", "SME00000.f.dat.pos"]]);
    for (const bad of ["{", '{"pos":"120","start":80,"h":"abcd","p":"pp"}', '{"pos":1.5,"start":0,"h":"x","p":"pp"}', '{"pos":3,"start":0,"p":"pp"}',
      '{"pos":120,"h":"abcd","p":"pp"}', '{"pos":120,"start":80,"h":"abcd"}', "null", "7"]) {
      c.store.set("SME00000.f.dat.pos", bad);
      assert.deepStrictEqual(await H2.getRedisLine("SME00000", "f.dat", r, true), { line: LINE, mark: null, has_mark: true, expect: { line: Buffer.from(LINE), mark: Buffer.from(bad) } }, bad);
    }
    assert.strictEqual(await H2.getRedisLine("SME00000", "f.dat", r), LINE, "without with_mark: the line, as before");
    assert.deepStrictEqual(await H2.getRedisLine("SME00000", "g.dat", r, true), { line: null, mark: null, has_mark: false, expect: { line: null, mark: null } });
  });
});

test("round 8 P3-1: a stored value that is not UTF-8 is compared as its bytes, so the checkpoint can replace it", async () => {
  const c = fake_redis(new Map([["SME00000.f.dat", "old line"], ["SME00000.f.dat.pos", Buffer.from([0x7b, 0xff, 0x7d])]]));
  await with_client(c, async (H2) => {
    const r = run();
    const got = await H2.getRedisLine("SME00000", "f.dat", r, true);
    assert.deepStrictEqual([got.mark, got.has_mark, got.expect.mark], [null, true, Buffer.from([0x7b, 0xff, 0x7d])]);
    // the decoded form (U+FFFD for 0xff) would never match the stored bytes: "changed" forever
    assert.strictEqual(await H2.cas_monitor_line("SME00000", "f.dat", { line: "old line", mark: got.expect.mark.toString() }, LINE, { pos: 9, start: 0, h: "ab", p: "pp" }, r), "changed");
    assert.strictEqual(await H2.cas_monitor_line("SME00000", "f.dat", got.expect, LINE, { pos: 9, start: 0, h: "ab", p: "pp" }, r), "ok");
    assert.deepStrictEqual([String(c.store.get("SME00000.f.dat")), JSON.parse(String(c.store.get("SME00000.f.dat.pos")))], [LINE, { pos: 9, start: 0, h: "ab", p: "pp" }]);
    assert.deepStrictEqual(H2.enc(Buffer.from([0xff])), Buffer.from([0x31, 0xff]));
  });
});

test("round 7 P3-1: an absent key and an empty one differ in the conditional write (presence is encoded)", async () => {
  const c = fake_redis(new Map([["SME00000.f.dat", "old line"], ["SME00000.f.dat.pos", ""]]));
  await with_client(c, async (H2) => {
    const r = run();
    assert.strictEqual(await H2.cas_monitor_line("SME00000", "f.dat", { line: "old line", mark: null }, LINE, { pos: 9, start: 0, h: "ab", p: "pp" }, r), "changed");
    assert.strictEqual(c.store.get("SME00000.f.dat"), "old line");
    assert.strictEqual(await H2.cas_monitor_line("SME00000", "f.dat", { line: "old line", mark: "" }, LINE, { pos: 9, start: 0, h: "ab", p: "pp" }, r), "ok");
    assert.deepStrictEqual([H2.enc(null), H2.enc(""), H2.enc("x")], ["0", "1", "1x"]);
    assert.match(H2.CAS, /local function enc\(v\) if v then return '1' \.\. v end return '0' end/);
  });
});

test("round 9 P3-1: the exported writer refuses a mark it could not read back (no EVAL, neither key written)", async () => {
  const c = fake_redis();
  let evals = 0;
  const client = { ...c, eval: async (...a) => { evals++; return c.eval(...a); } };
  await with_client(client, async (H2) => {
    const r = run();
    const ok = { pos: 9, start: 0, h: "ab", p: "pp" };
    for (const bad of [{ pos: 9, start: 0, h: "ab" }, { ...ok, p: "" }, { ...ok, h: "" }, { ...ok, h: 7 }, { ...ok, pos: 0 }, { ...ok, start: -1 },
      { ...ok, start: 9 }, { ...ok, pos: 9.5 }, { ...ok, start: "0" }]) {
      assert.strictEqual(await H2.cas_monitor_line("SME00000", "f.dat", { line: null, mark: null }, LINE, bad, r), "failed", JSON.stringify(bad));
    }
    assert.deepStrictEqual([evals, c.store.size], [0, 0]);
    assert.strictEqual(await H2.cas_monitor_line("SME00000", "f.dat", { line: null, mark: null }, LINE, ok, r), "ok");
    const back = await H2.getRedisLine("SME00000", "f.dat", r, true);
    assert.deepStrictEqual(back.mark, ok, "what is written reads back as a mark");
  });
});

test("round 10 P3-1: the mark is copied once before the first await: a change after the call, or a getter, cannot reach the script", async () => {
  const c = fake_redis();
  await with_client(c, async (H2) => {
    const r = run();
    const mark = { pos: 9, start: 0, h: "ab", p: "pp" };
    const pending = H2.cas_monitor_line("SME00000", "f.dat", { line: null, mark: null }, LINE, mark, r);
    delete mark.p; mark.pos = "x";
    assert.strictEqual(await pending, "ok");
    assert.deepStrictEqual((await H2.getRedisLine("SME00000", "f.dat", r, true)).mark, { pos: 9, start: 0, h: "ab", p: "pp" });
    // a getter read twice (validation, then serialization) would give two answers: it is read once
    let reads = 0;
    const tricky = { pos: 20, start: 10, h: "cd", get p() { reads++; return reads === 1 ? "pp" : undefined; } };
    const now = await H2.getRedisLine("SME00000", "f.dat", r, true);
    assert.strictEqual(await H2.cas_monitor_line("SME00000", "f.dat", now.expect, LINE, tricky, r), "ok");
    assert.deepStrictEqual([reads, (await H2.getRedisLine("SME00000", "f.dat", r, true)).mark], [1, { pos: 20, start: 10, h: "cd", p: "pp" }]);
  });
});

test("the tail { w, wn }: kept when well formed, dropped when not (the mark stays valid); the writer refuses a malformed one", async () => {
  const c = fake_redis();
  await with_client(c, async (H2) => {
    const r = run();
    const W32 = "0123456789abcdef0123456789abcdef";
    const base = { pos: 90, start: 80, h: "ab", p: "pp" };
    c.store.set("SME00000.f.dat", LINE);
    for (const [m, want] of [[{ ...base, w: W32, wn: 40 }, { ...base, w: W32, wn: 40 }], [{ ...base, w: "xyz", wn: 40 }, base], [{ ...base, w: W32, wn: 0 }, base],
      [{ ...base, w: W32, wn: 91 }, base], [{ ...base, w: W32 }, base], [base, base]]) {
      c.store.set("SME00000.f.dat.pos", JSON.stringify(m));
      assert.deepStrictEqual((await H2.getRedisLine("SME00000", "f.dat", r, true)).mark, want, JSON.stringify(m));
    }
    const now = () => H2.getRedisLine("SME00000", "f.dat", r, true).then((g) => g.expect);
    for (const bad of [{ w: "xyz", wn: 40 }, { w: W32 }, { wn: 40 }, { w: W32, wn: 5 }, { w: W32, wn: 91 }]) {
      assert.strictEqual(await H2.cas_monitor_line("SME00000", "f.dat", await now(), LINE, { ...base, ...bad }, r), "failed", JSON.stringify(bad));
    }
    assert.strictEqual(await H2.cas_monitor_line("SME00000", "f.dat", await now(), LINE, { ...base, w: W32, wn: 10 }, r), "ok");
    assert.deepStrictEqual(JSON.parse(String(c.store.get("SME00000.f.dat.pos"))), { ...base, w: W32, wn: 10 });
  });
});
