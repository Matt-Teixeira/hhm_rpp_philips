"use strict";
// An in-memory node-redis client for the monitor tests: GET, MGET, SET and the checkpoint EVAL (redis/philips_monitoring.js
// CAS: compare both keys with the expected pair, each encoded with its presence, "0" absent or "1" + the value's
// bytes, then MSET). The script's behaviour on a
// real Redis is checked separately (~/philips_mri_evidence/mri2/review6/redis_cas.js). Hooks:
//   before_eval: async () => {} runs before the comparison (a writer that overtakes this one)
//   fail_eval:   n > 0 makes the next n EVALs reject before any write
const bytes = (v) => (Buffer.isBuffer(v) ? v : Buffer.from(String(v)));
// stored values may be strings or Buffers (a value that is not UTF-8)
function fake_redis(store = new Map()) {
  const c = {
    store,
    hooks: { before_eval: null, fail_eval: 0 },
    evals: 0,
    get: async (k) => (store.has(k) ? bytes(store.get(k)).toString() : null),
    // mGet(keys), or mGet(commandOptions({ returnBuffers: true }), keys): Buffers
    mGet: async (a, b) => {
      const ks = Array.isArray(a) ? a : b;
      const raw = !Array.isArray(a);
      return ks.map((k) => (store.has(k) ? (raw ? bytes(store.get(k)) : bytes(store.get(k)).toString()) : null));
    },
    set: async (k, v) => { store.set(k, String(v)); return "OK"; },
    eval: async (script, { keys, arguments: args }) => {
      c.evals++;
      if (c.hooks.before_eval) { const h = c.hooks.before_eval; c.hooks.before_eval = null; await h(); }
      if (c.hooks.fail_eval > 0) { c.hooks.fail_eval--; throw new Error("ERR injected before any write"); }
      const [k1, k2] = keys;
      const [el, em, nl, nm] = args;
      const enc = (k) => (store.has(k) ? Buffer.concat([Buffer.from("1"), bytes(store.get(k))]) : Buffer.from("0"));
      if (!enc(k1).equals(bytes(el)) || !enc(k2).equals(bytes(em))) return 0;
      store.set(k1, String(nl));
      store.set(k2, String(nm));
      return 1;
    },
    quit: async () => {},
  };
  return c;
}

module.exports = fake_redis;
