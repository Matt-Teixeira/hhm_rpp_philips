"use strict";
// PLAN-PHILIPS-MRI-INSIGHTS.md §7 (MRI-1b): after a rotation (the file shrank) the whole new file is read, and
// only that; Codex MRI-1-2 P3.1: a delta is exactly the bytes [cached offset, size at stat), complete lines only, and
// the offset read is what is stored. Redis and the logger base class are stubbed.
const test = require("node:test");
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const root = path.join(__dirname, "..", "..");
function stub(rel, exports) {
  const id = require.resolve(path.join(root, rel));
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
class FakeSystem {
  constructor(sysConfigData, file_config, job_id, run_log) { Object.assign(this, { sysConfigData, file_config, job_id, run_log, sme: sysConfigData.id }); }
  async addLogEvent() {}
}
stub("data_acquisition/System.js", FakeSystem);
const stored = [];
let restat = 0;
stub("redis/redisHelpers.js", { getRedisFileSize: async () => null, getCurrentFileSize: async () => null,
  updateRedisFileSize: async () => { restat++; }, setRedisFileSize: async (sme, file, size) => { stored.push(size); } });
stub("read/exec-file_last_mod.js", async () => "2026-12-28T00:00:00Z");
stub("read/exec-line_range.js", async () => null);

const LC = require("../Philips_MRI_Logcurrent");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmr-lc-"));
const make = () => new LC({ id: "SME00000", debian_server_path: dir }, { file_name: "logcurrent.log" }, "job", "run", "log");
const lines = async (fd) => { const out = []; for await (const l of fd) out.push(l); return out.filter((l) => l !== ""); };
const NEW = Array.from({ length: 60 }, (_, i) => `2026-12-28 00:${String(i).padStart(2, "0")}:00.00 D I RECON 0x1 0x2 line ${i}`).join("\n") + "\n";

test("rotation: a new file larger than half the old one is read whole (was: only its last |delta| bytes)", async () => {
  fs.writeFileSync(path.join(dir, "logcurrent.log"), NEW);
  const s = make();
  const size = Buffer.byteLength(NEW);
  s.prev_file_size = Math.floor(size * 1.5); // old file 1.5x the new one: |delta| = 0.5 x new size
  s.current_file_size = size;
  s.getFileSizeDelta();
  assert.ok(s.delta < 0);
  await s.getFileData();
  const got = await lines(s.file_data);
  assert.strictEqual(s.read_upto, size, "the whole new file, not its last |delta| bytes");
  assert.strictEqual(got.length, 60);
  assert.match(got[0], /line 0$/);
});

test("growth: only the delta is read", async () => {
  fs.writeFileSync(path.join(dir, "logcurrent.log"), NEW);
  const s = make();
  const size = Buffer.byteLength(NEW);
  const last2 = NEW.split("\n").slice(-3).join("\n");
  s.prev_file_size = size - Buffer.byteLength(last2);
  s.current_file_size = size;
  s.getFileSizeDelta();
  await s.getFileData();
  const got = await lines(s.file_data);
  assert.strictEqual(s.read_upto, size);
  assert.deepStrictEqual(got, ["2026-12-28 00:58:00.00 D I RECON 0x1 0x2 line 58", "2026-12-28 00:59:00.00 D I RECON 0x1 0x2 line 59"]);
});

test("first read (no cached size): the whole file, no delta read", async () => {
  fs.writeFileSync(path.join(dir, "logcurrent.log"), NEW);
  const s = make();
  s.prev_file_size = null;
  s.current_file_size = Buffer.byteLength(NEW);
  s.getFileSizeDelta();
  await s.getFileData();
  assert.strictEqual(s.read_upto, null, "set only once the stream is read");
  assert.strictEqual((await lines(s.file_data)).length, 60);
  assert.strictEqual(s.read_upto, Buffer.byteLength(NEW));
});

test("bytes appended after the size check are not read, and the offset stored is the one read (not a re-stat)", async () => {
  const file = path.join(dir, "logcurrent.log");
  fs.writeFileSync(file, NEW);
  const s = make();
  const size = Buffer.byteLength(NEW);
  const last2 = NEW.split("\n").slice(-3).join("\n");
  s.prev_file_size = size - Buffer.byteLength(last2);
  s.current_file_size = size;
  s.getFileSizeDelta();
  fs.appendFileSync(file, "2026-12-28 01:00:00.00 D I RECON 0x1 0x2 appended later\n"); // after the stat
  await s.getFileData();
  assert.deepStrictEqual((await lines(s.file_data)).map((l) => l.slice(-7)), ["line 58", "line 59"], "the newest bytes, not the old tail");
  stored.length = 0; restat = 0;
  await s.updateRedisFileSize();
  assert.deepStrictEqual([stored, restat], [[size], 0]);
});

test("a line still being written is left for the next capture; no complete line acknowledges nothing", async () => {
  const file = path.join(dir, "logcurrent.log");
  const partial = "2026-12-28 01:01:00.00 D I RE";
  fs.writeFileSync(file, NEW + partial);
  const s = make();
  const size = Buffer.byteLength(NEW);
  s.prev_file_size = size - Buffer.byteLength(NEW.split("\n").slice(-2).join("\n"));
  s.current_file_size = size + partial.length;
  s.getFileSizeDelta();
  await s.getFileData();
  const got = await lines(s.file_data);
  assert.strictEqual(s.read_upto, size);
  assert.ok(!got.some((l) => l.startsWith(partial)));
  const t = make();
  t.prev_file_size = size; t.current_file_size = size + partial.length; t.getFileSizeDelta();
  await t.getFileData();
  assert.deepStrictEqual(await lines(t.file_data), []);
  assert.strictEqual(t.read_upto, null, "no complete line: nothing acknowledged");
});

test("lines split as before (CRLF, LF, bare CR); a large file streams in chunks with exact offsets", async () => {
  const file = path.join(dir, "logcurrent.log");
  fs.writeFileSync(file, "a\r\nb\rc\nd\n");
  const s = make();
  s.prev_file_size = 0; s.current_file_size = 9; s.getFileSizeDelta();
  await s.getFileData();
  assert.deepStrictEqual(await lines(s.file_data), ["a", "b", "c", "d"]);
  assert.strictEqual(s.read_upto, 9);
  const big = Array.from({ length: 30000 }, (_, i) => `2026-12-28 00:00:00.00 D I RECON 0x1 0x2 row ${i}`).join("\n") + "\npartial";
  fs.writeFileSync(file, big);
  const u = make();
  u.prev_file_size = 0; u.current_file_size = Buffer.byteLength(big); u.getFileSizeDelta();
  await u.getFileData();
  const got = await lines(u.file_data);
  assert.deepStrictEqual([got.length, got[29999].slice(-9), u.read_upto], [30000, "row 29999", Buffer.byteLength(big) - "partial".length]);
});

// Codex MRI round 2 P2.4: line ends found on their own
const read_all = async (body, prev = 0) => {
  const file = path.join(dir, "logcurrent.log");
  fs.writeFileSync(file, body);
  const s = make();
  s.prev_file_size = prev; s.current_file_size = Buffer.byteLength(body); s.getFileSizeDelta();
  await s.getFileData();
  const out = [];
  if (s.file_data) for await (const l of s.file_data) out.push(l);
  return { s, out };
};

test("bare CR records: each is a line, the offset is after the last CR (was: zero rows, null offset)", async () => {
  const { s, out } = await read_all("a\rb\r");
  assert.deepStrictEqual([out, s.read_upto], [["a", "b"], 4]);
});

test("a CRLF split across two stream chunks is one line end; a CR-only file streams line by line", async () => {
  const x = "x".repeat(65535); // the CR is the first chunk's last byte (64 KiB chunks), the LF the next chunk's first
  const r = await read_all(`${x}\r\ny\n`);
  assert.deepStrictEqual([r.out.length, r.out[0].length, r.out[1], r.s.read_upto], [2, 65535, "y", 65535 + 4]);
  const body = Array.from({ length: 20000 }, (_, i) => `rec ${i}`).join("\r") + "\r";
  const c = await read_all(body);
  assert.deepStrictEqual([c.out.length, c.out[19999], c.s.read_upto], [20000, "rec 19999", Buffer.byteLength(body)]);
});

test("a range that ends on a CR completes that line; the LF written later reads as an empty line", async () => {
  const a = await read_all("a\r");
  assert.deepStrictEqual([a.out, a.s.read_upto], [["a"], 2]);
  const b = await read_all("a\r\nb\n", 2);
  assert.deepStrictEqual([b.out, b.s.read_upto], [["", "b"], 5]);
});

test("nothing complete read: updateRedisFileSize stores nothing and re-stats nothing (Codex MRI round 2 P1.1)", async () => {
  const { s, out } = await read_all("2026-12-28 01:01:00.00 D I RE", 0);
  assert.deepStrictEqual([out, s.read_upto], [[], null]);
  stored.length = 0; restat = 0;
  await s.updateRedisFileSize();
  assert.deepStrictEqual([stored, restat], [[], 0]);
});
