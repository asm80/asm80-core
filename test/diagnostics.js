import { asm } from "../asm.js";
import { Z80 } from "../cpu/z80.js";
import { C6502 } from "../cpu/c6502.js";
import { ihex } from "../utils/ihex.js";
import QUnit from "qunit";

QUnit.module(".assert / .print diagnostics");

const fs = { readFile: async () => null, childOpts: null, resolvePath: null };
const z80 = { assembler: Z80 };
const z80relaxed = { assembler: Z80, relaxed: true };

/** Compiles and returns the thrown error (or null when compilation succeeds). */
const failure = async (src, opts = z80) => {
  try {
    await asm.compile(src, fs, { ...opts });
    return null;
  } catch (e) {
    return e;
  }
};

QUnit.test("assert: passing assertion is silent and produces code", async (assert) => {
  const r = await asm.compile(" .org 0x8000\n nop\n .assert * ?<= 0xC000, error, \"too big\"\n nop", fs, { ...z80 });
  assert.deepEqual(r.messages, [], "no messages");
  assert.equal(r.dump.filter((x) => x.lens && x.lens.length).length, 2, "both NOPs assembled");
});

QUnit.test("assert: failing assertion (default severity) fails with message and line", async (assert) => {
  const e = await failure(" .org 0xC000\n nop\n .assert * ?<= 0xC000, error, \"too big\"\n nop");
  assert.ok(e && e.error, "normal mode throws { error }");
  assert.ok(e.error.msg.includes("too big"), "message is reported");
  assert.equal(e.error.s.numline, 3, "line of the .assert is reported");
});

QUnit.test("assert: severity defaults to error", async (assert) => {
  const e = await failure(" .assert 1 = 2");
  assert.ok(e && e.error, "fails");
  assert.ok(/Assertion failed/.test(e.error.msg), "generic message");
  assert.ok(e.error.msg.includes("1 = 2"), "expression text is shown when no message is given");
});

QUnit.test("assert: message without severity", async (assert) => {
  const e = await failure(" .assert 0, \"custom text\"");
  assert.ok(e && e.error && e.error.msg.includes("custom text"), "message is used");
});

QUnit.test("assert: forward-referenced symbols work", async (assert) => {
  const ok = await asm.compile(" .org 0x100\n .assert endlabel - startlabel = 2\nstartlabel: nop\n nop\nendlabel: nop", fs, { ...z80 });
  assert.deepEqual(ok.messages, [], "forward references resolve");
  const e = await failure(" .org 0x100\n .assert endlabel - startlabel = 3, error, \"size\"\nstartlabel: nop\n nop\nendlabel: nop");
  assert.ok(e && e.error && e.error.msg.includes("size"), "forward-referenced failing assertion is reported");
});

QUnit.test("assert: warning keeps the output and reports a message", async (assert) => {
  const r = await asm.compile(" .org 0x8000\n ld a,0x41\n .assert 0, warning, \"soft limit\"\n ret", fs, { ...z80 });
  assert.equal(r.messages.length, 1, "one message");
  assert.equal(r.messages[0].type, "warning");
  assert.ok(r.messages[0].msg.includes("soft limit"));
  assert.equal(r.messages[0].wline.numline, 3);
  assert.ok(ihex(r).includes(":"), "HEX output is still generated");
  assert.ok(ihex(r).startsWith(":038000003E41C9"), "HEX output has the expected bytes");
});

QUnit.test("assert: severity is case-insensitive, invalid severity is rejected", async (assert) => {
  const r = await asm.compile(" .assert 0, WARNING, \"x\"", fs, { ...z80 });
  assert.equal(r.messages[0].type, "warning");
  const e = await failure(" .assert 1, fatal, \"x\"");
  assert.ok(e && e.error && /severity/i.test(e.error.msg), "unknown severity is an error");
});

QUnit.test("assert: missing expression is an error", async (assert) => {
  const e = await failure(" .assert");
  assert.ok(e, "fails");
});

QUnit.test("assert: undefined symbol is an error, not a silent pass", async (assert) => {
  const e = await failure(" .assert nosuchsymbol ?> 1");
  assert.ok(e, "fails");
});

QUnit.test("assert: skipped inside a false .if", async (assert) => {
  const r = await asm.compile(" .if 0\n .assert 0, error, \"never\"\n .endif\n nop", fs, { ...z80 });
  assert.deepEqual(r.messages, []);
});

QUnit.test("assert: works on other CPUs (6502)", async (assert) => {
  const e = await failure(" .org $1000\n .assert * ?< $1000, error, \"over\"\n nop", { assembler: C6502 });
  assert.ok(e && e.error && e.error.msg.includes("over"));
});

QUnit.test("assert: label on the same line is still defined", async (assert) => {
  const r = await asm.compile(" .org 0x100\nchk: .assert 1\n ld hl,chk", fs, { ...z80 });
  assert.equal(r.vars.CHK, 0x100);
});

QUnit.test("assert: rejected in module mode with a clear message", async (assert) => {
  const e = await failure(" .pragma module\n .cseg\n nop\n .assert 1");
  assert.ok(e && e.error && /module/i.test(e.error.msg), "module mode message");
});

QUnit.test("assert: relaxed mode collects it together with other errors", async (assert) => {
  const e = await failure(" nop\n .assert 0, error, \"first\"\n badinstr\n .assert 0, error, \"second\"", z80relaxed);
  assert.ok(Array.isArray(e.errors));
  const msgs = e.errors.map((x) => x.msg).join("|");
  assert.ok(msgs.includes("first") && msgs.includes("second"), "both assertions reported");
});

QUnit.test("assert: relaxed mode exposes warnings on a failing build", async (assert) => {
  const e = await failure(" .assert 0, warning, \"w\"\n .assert 0, error, \"e\"", z80relaxed);
  assert.ok(Array.isArray(e.errors));
  assert.equal(e.errors.length, 1);
  assert.ok(Array.isArray(e.messages) && e.messages.length === 1, "messages travel with the thrown errors");
});

QUnit.test("print: shows text and values (decimal + hex) and does not fail the build", async (assert) => {
  const r = await asm.compile(" .org 0x100\nstart: nop\n nop\nend: nop\n .print \"size\", end-start", fs, { ...z80 });
  assert.equal(r.messages.length, 1);
  assert.equal(r.messages[0].type, "info");
  assert.equal(r.messages[0].msg, "size 2 ($2)");
  assert.equal(r.messages[0].wline.numline, 5);
});

QUnit.test("print: large and negative numbers, multiple values", async (assert) => {
  const r = await asm.compile(" .print \"free\", 0xC000-0x8123, -5, 255", fs, { ...z80 });
  assert.equal(r.messages[0].msg, "free 16093 ($3EDD) -5 255 ($FF)");
});

QUnit.test("print: .out is an alias", async (assert) => {
  const r = await asm.compile(" .out \"hello\"", fs, { ...z80 });
  assert.equal(r.messages.length, 1);
  assert.equal(r.messages[0].msg, "hello");
});

QUnit.test("print: strings with commas and semicolons survive", async (assert) => {
  const r = await asm.compile(" .print \"a, b; c\", 16 ; trailing comment", fs, { ...z80 });
  assert.equal(r.messages[0].msg, "a, b; c 16 ($10)");
});

QUnit.test("print: current address with *", async (assert) => {
  const r = await asm.compile(" .org 0x4000\n nop\n .print \"pc\", *", fs, { ...z80 });
  assert.equal(r.messages[0].msg, "pc 16385 ($4001)");
});

QUnit.test("print: no operands prints an empty line, undefined symbol fails", async (assert) => {
  const r = await asm.compile(" .print", fs, { ...z80 });
  assert.equal(r.messages[0].msg, "");
  const e = await failure(" .print \"x\", nosuchsymbol");
  assert.ok(e, "undefined symbol is an error");
});

QUnit.test("print: in module mode is allowed", async (assert) => {
  const r = await asm.compile(" .pragma module\n .cseg\n nop\n .print \"ok\"", fs, { ...z80 });
  assert.equal(r.messages[0].msg, "ok");
});

QUnit.test("print: skipped inside a false .if and order is source order", async (assert) => {
  const r = await asm.compile(" .print \"one\"\n .if 0\n .print \"hidden\"\n .endif\n .print \"two\"", fs, { ...z80 });
  assert.deepEqual(r.messages.map((m) => m.msg), ["one", "two"]);
});

QUnit.test("print: inside a macro each expansion reports a message", async (assert) => {
  const r = await asm.compile("m: .macro\n .print \"in macro\"\n .endm\n m\n m", fs, { ...z80 });
  assert.equal(r.messages.length, 2);
});

QUnit.test("messages: result has an empty array when nothing was emitted", async (assert) => {
  const r = await asm.compile(" nop", fs, { ...z80 });
  assert.deepEqual(r.messages, []);
});

QUnit.test("messages: included file messages carry the include info", async (assert) => {
  const files = { "lib.inc": " .print \"from include\"\n" };
  const incFs = { readFile: async (p) => files[p] ?? null, childOpts: null, resolvePath: null };
  const r = await asm.compile(" nop\n .include \"lib.inc\"\n nop", incFs, { ...z80 });
  assert.equal(r.messages.length, 1);
  assert.equal(r.messages[0].wline.includedFile, "lib.inc");
});

QUnit.test("messages: wline is structured-clone safe (worker postMessage)", async (assert) => {
  const r = await asm.compile(" ld a,1\n .print \"x\", 1\n .assert 0, warning, \"w\"", fs, { ...z80 });
  const clone = structuredClone(r.messages);
  assert.equal(clone.length, 2);
});
