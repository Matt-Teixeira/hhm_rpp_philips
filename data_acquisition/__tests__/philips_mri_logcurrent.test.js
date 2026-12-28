"use strict";
// PLAN-PHILIPS-MRI-INSIGHTS.md §7 (MRI-1b): after a rotation (the file shrank) the whole new file is read, and
// only that. Redis, the logger base class and the tail helper are stubbed; tail -c semantics are reproduced in JS.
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
stub("redis/redisHelpers.js", { getRedisFileSize: async () => null, getCurrentFileSize: async () => null, updateRedisFileSize: async () => {} });
// tail -c<N> file: N negative or unsigned = the last |N| bytes (the whole file if it is shorter)
let tail_calls = 0;
stub("read/exec-tail.js", async (exec_path, delta, file_path) => {
  tail_calls++;
  const buf = fs.readFileSync(file_path);
  const n = Math.abs(Number(delta));
  return buf.subarray(Math.max(0, buf.length - n));
});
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
  tail_calls = 0;
  await s.getFileData();
  const got = await lines(s.file_data);
  assert.strictEqual(tail_calls, 0, "no delta read after a rotation");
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
  tail_calls = 0;
  await s.getFileData();
  assert.strictEqual(tail_calls, 1);
  assert.deepStrictEqual(s.file_data.filter((l) => l !== ""), ["2026-12-28 00:58:00.00 D I RECON 0x1 0x2 line 58", "2026-12-28 00:59:00.00 D I RECON 0x1 0x2 line 59"]);
});

test("first read (no cached size): the whole file, no delta read", async () => {
  fs.writeFileSync(path.join(dir, "logcurrent.log"), NEW);
  const s = make();
  s.prev_file_size = null;
  s.current_file_size = Buffer.byteLength(NEW);
  s.getFileSizeDelta();
  tail_calls = 0;
  await s.getFileData();
  assert.strictEqual(tail_calls, 0);
  assert.strictEqual((await lines(s.file_data)).length, 60);
});
