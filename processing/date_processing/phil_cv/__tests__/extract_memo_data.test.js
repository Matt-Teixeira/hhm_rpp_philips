"use strict";
// extract_memo_data.js (PLAN-PHILIPS-CV-INSIGHTS.md §7.15): a file whose memos hold no software version or
// power-on hours inserts nothing and logs no ERROR. DB and logger are in-memory stubs; memos are synthetic.
const test = require("node:test");
const assert = require("assert");
const path = require("node:path");

const ROOT = path.join(__dirname, "../../../..");
const at = (rel) => require.resolve(path.join(ROOT, rel));
const stub = (rel, exports) => { require.cache[at(rel)] = { id: at(rel), filename: at(rel), loaded: true, exports }; };

const state = {};
const reset = ({ failInsert = false } = {}) => Object.assign(state, { queries: [], logs: [], failInsert });
stub("utils/db/pg-pool.js", {
  any: async (q) => {
    if (state.failInsert) throw new Error("insert failed (test)");
    state.queries.push(q);
    return [];
  }
});
stub("utils/logger/log.js", [async (type, _run, fn, _tag, _note, error) => { state.logs.push({ type, fn, error: error && String(error) }); }]);

const extract = require(path.join(ROOT, "processing/date_processing/phil_cv/extract_memo_data.js"));
const errors = () => state.logs.filter((l) => l.type === "ERROR");
const memo = (text) => ({ system_id: "SME00001", host_datetime: "2026-11-25T12:00:00Z", memo: text });

test("no matching memo: no insert, no ERROR", async () => {
  reset();
  await extract("job", [memo("Command: StartFluoroscopy"), memo("")], []);
  assert.deepStrictEqual(state.queries, []);
  assert.deepStrictEqual(errors(), []);
});

test("matching memos: one insert with both rows, no ERROR", async () => {
  reset();
  await extract("job", [memo("COMMERCIAL_VERSION: 1.2.3"), memo("Power-On Hours: 4567"), memo("other")], []);
  assert.strictEqual(state.queries.length, 1);
  assert.match(state.queries[0], /^insert into "public"\."logfile_event_history_metadata"/i);
  assert.match(state.queries[0], /'software_version','1\.2\.3'/);
  assert.match(state.queries[0], /'power_on','4567'/);
  assert.deepStrictEqual(errors(), []);
});

test("insert failure is still logged as ERROR", async () => {
  reset({ failInsert: true });
  await extract("job", [memo("Power-On Hours: 1")], []);
  assert.strictEqual(errors().length, 1);
  assert.strictEqual(errors()[0].fn, "extract");
});
