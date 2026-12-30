"use strict";
// An in-memory node-redis client for the monitor tests: GET, MGET, SET and the checkpoint EVAL (redis/philips_monitoring.js
// CAS: compare both keys with the expected pair, each encoded with its presence, "0" absent or "1" + value, then MSET). The script's behaviour on a
// real Redis is checked separately (~/philips_mri_evidence/mri2/review6/redis_cas.js). Hooks:
//   before_eval: async () => {} runs before the comparison (a writer that overtakes this one)
//   fail_eval:   n > 0 makes the next n EVALs reject before any write
function fake_redis(store = new Map()) {
  const c = {
    store,
    hooks: { before_eval: null, fail_eval: 0 },
    evals: 0,
    get: async (k) => (store.has(k) ? store.get(k) : null),
    mGet: async (ks) => ks.map((k) => (store.has(k) ? store.get(k) : null)),
    set: async (k, v) => { store.set(k, String(v)); return "OK"; },
    eval: async (script, { keys, arguments: args }) => {
      c.evals++;
      if (c.hooks.before_eval) { const h = c.hooks.before_eval; c.hooks.before_eval = null; await h(); }
      if (c.hooks.fail_eval > 0) { c.hooks.fail_eval--; throw new Error("ERR injected before any write"); }
      const [k1, k2] = keys;
      const [el, em, nl, nm] = args;
      const enc = (k) => (store.has(k) ? "1" + store.get(k) : "0");
      if (enc(k1) !== el || enc(k2) !== em) return 0;
      store.set(k1, nl);
      store.set(k2, nm);
      return 1;
    },
    quit: async () => {},
  };
  return c;
}

module.exports = fake_redis;
