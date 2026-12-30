"use strict";
// util/safe_error.js header and capture (Codex MRI round 4 P2.1, P3.2). No stubs: the module only.
const test = require("node:test");
const assert = require("assert");
const safe_error = require("../safe_error");

const P = "PROBEWORD";
const clean = (e) => !String(e.stack).includes(P) && !String(e.message).includes(P) && !String(e.code).includes(P);

test("a class or code outside the reviewed sets is dropped, whatever its shape", () => {
  const e = safe_error({ name: P, code: `E${P}` }, "op");
  assert.strictEqual(e.message, "Error in op");
  assert.ok(clean(e));
  for (const code of ["PROBE", "E1", "ERR_PROBEWORD", "PR0BE", "99ABC", ""]) {
    assert.strictEqual(safe_error({ code }, "op").code, null, code);
  }
});

test("reviewed classes and codes are kept: Node errno, resolver, SQLSTATE classes, client classes", () => {
  assert.strictEqual(safe_error(Object.assign(new TypeError("x"), { code: "ECONNREFUSED" }), "op").message, "TypeError ECONNREFUSED in op");
  for (const code of ["ENOENT", "ENOTFOUND", "EAI_AGAIN", "22P02", "23505", "57014", "08006", "40001", "XX000", "P0001"]) {
    assert.strictEqual(safe_error({ code }, "op").code, code, code);
  }
  assert.strictEqual(safe_error({ name: "DatabaseError", code: "42P01" }, "op").message, "DatabaseError 42P01 in op");
});

test("a getter is read once: an answer that changes after the check never reaches the header", () => {
  let n = 0, c = 0;
  const e = safe_error({ get name() { return ++n < 3 ? "Error" : `${P}.!`; }, get code() { return ++c < 3 ? "ENOENT" : P; } }, "op");
  assert.strictEqual(e.message, "Error ENOENT in op");
  assert.strictEqual([n, c].join(), "1,1");
  assert.ok(clean(e));
});

test("inspection that throws (a Proxy) gives the fixed header; the sanitizer does not throw", () => {
  const trap = new Proxy({}, { get() { throw new Error(P); }, has() { throw new Error(P); }, getPrototypeOf() { throw new Error(P); } });
  const e = safe_error(trap, "op");
  assert.strictEqual(e.message, "Error in op");
  assert.ok(clean(e));
  assert.match(e.stack, /^Error in op\n {4}at /);
});

test("frame capture that throws: header only, and the stack limit is restored (also on success)", () => {
  const keep_cap = Error.captureStackTrace;
  const keep_lim = Error.stackTraceLimit;
  try {
    Error.stackTraceLimit = 4;
    Error.captureStackTrace = () => { throw new Error(P); };
    const e = safe_error(new Error("x"), "op");
    assert.strictEqual(e.stack, "Error in op");
    assert.strictEqual(Error.stackTraceLimit, 4);
    Error.captureStackTrace = keep_cap;
    safe_error(new Error("x"), "op");
    assert.strictEqual(Error.stackTraceLimit, 4);
  } finally { Error.captureStackTrace = keep_cap; Error.stackTraceLimit = keep_lim; }
});

test("an operation outside the shape is 'unknown'; non-objects give the plain header", () => {
  assert.strictEqual(safe_error(null, `x\n    at ${P}:1:2`).message, "Error in unknown");
  assert.strictEqual(safe_error(`${P}`, "op").message, "Error in op");
  assert.strictEqual(safe_error(undefined, "op").code, null);
});

// Codex MRI round 5 P3-2: V8 formats a captured stack lazily, through Error.prepareStackTrace
test("a throwing or fabricating Error.prepareStackTrace hook: no throw, no hook text, the hook restored", () => {
  const keep = Error.prepareStackTrace;
  try {
    const thrower = () => { throw new Error(P); };
    Error.prepareStackTrace = thrower;
    const e = safe_error(new Error("x"), "op");
    assert.match(e.stack, /^Error in op\n {4}at /);
    assert.strictEqual(Error.prepareStackTrace, thrower);
    Error.prepareStackTrace = () => `Error\n    at node:${P}:1:1`;
    const f = safe_error(new Error("x"), "op");
    assert.ok(clean(f) && /\n {4}at /.test(f.stack));
  } finally { Error.prepareStackTrace = keep; }
});

// Codex MRI round 6 P3-1: a protected hook. An accessor (a throwing getter or setter) is never called; a hook that is
// neither writable nor configurable gives a header-only error; a writable, non-configurable one is set aside and back.
test("a protected Error.prepareStackTrace: no throw, no hook text, header only when it cannot be set aside", () => {
  const keep = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace");
  try {
    Object.defineProperty(Error, "prepareStackTrace", { configurable: true, get() { throw new Error(P); }, set() { throw new Error(P); } });
    const e = safe_error(new Error("x"), "op");
    assert.strictEqual(e.stack, "Error in op");
    Object.defineProperty(Error, "prepareStackTrace", { configurable: true, get: () => () => `Error\n    at node:${P}:1:1` });
    assert.strictEqual(safe_error(new Error("x"), "op").stack, "Error in op");
  } finally {
    if (keep) Object.defineProperty(Error, "prepareStackTrace", keep); else delete Error.prepareStackTrace;
  }
  // frozen hooks cannot be undone in this process: a child process each
  const { execFileSync } = require("child_process");
  const mod = JSON.stringify(require.resolve("../safe_error"));
  for (const writable of [false, true]) {
    const code = `const se = require(${mod});
      const hook = () => "Error\\n    at node:${P}:1:1";
      Object.defineProperty(Error, "prepareStackTrace", { value: hook, writable: ${writable}, configurable: false });
      const e = se(new Error("x"), "op");
      process.stdout.write(JSON.stringify({ stack: e.stack, kept: Error.prepareStackTrace === hook }));`;
    const r = JSON.parse(execFileSync(process.execPath, ["-e", code]).toString());
    assert.ok(!r.stack.includes(P), r.stack);
    assert.ok(r.kept, "the hook is back");
    if (!writable) assert.strictEqual(r.stack, "Error in op");
    else assert.match(r.stack, /^Error in op\n {4}at /);
  }
});

// Codex MRI round 7 P3-2: an INHERITED formatter (no own hook) is shadowed during the capture; an absent own limit or
// hook is absent again afterwards. Child processes: the setups change process-wide built-ins.
test("an inherited Error.prepareStackTrace is not used; absent own properties stay absent", () => {
  const { execFileSync } = require("child_process");
  const mod = JSON.stringify(require.resolve("../safe_error"));
  const run = (setup) => JSON.parse(execFileSync(process.execPath, ["-e", `const se = require(${mod}); ${setup}
    const e = se({}, "op");
    process.stdout.write(JSON.stringify({ stack: e.stack, own_hook: Object.prototype.hasOwnProperty.call(Error, "prepareStackTrace"),
      own_limit: Object.prototype.hasOwnProperty.call(Error, "stackTraceLimit") }));`]).toString());
  const inh = run(`delete Error.prepareStackTrace; Function.prototype.prepareStackTrace = () => "Error\\n    at node:${P}:1:1";`);
  assert.ok(!inh.stack.includes(P), inh.stack);
  assert.match(inh.stack, /^Error in op\n {4}at /);
  assert.strictEqual(inh.own_hook, false, "no own hook left behind");
  const nolimit = run("delete Error.stackTraceLimit;");
  assert.strictEqual(nolimit.own_limit, false, "the limit is absent again");
  assert.match(nolimit.stack, /^Error in op/);
});
