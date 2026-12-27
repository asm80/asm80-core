import { asm } from "../asm.js";
import { Z80 } from "../cpu/z80.js";
import { C6502 } from "../cpu/c6502.js";
import { linkModules, objCode } from "../objcode.js";
import { ERROR_KINDS, errKind, rangeError } from "../errkind.js";
import QUnit from "qunit";

QUnit.module("error kinds (structured classification)");

const fs = { readFile: async () => "", childOpts: null, resolvePath: null };

/** Compiles and returns the first error { msg, kind } (null when it compiles). */
const firstError = async (src, assembler = Z80, relaxed = false) => {
  try {
    await asm.compile(src, fs, { assembler, relaxed });
    return null;
  } catch (e) {
    const err = relaxed ? e.errors[0] : e.error;
    return { msg: err.msg, kind: err.kind };
  }
};

const CASES = [
  // [label, source, expected kind, message fragment]
  ["unknown instruction", " foo a,b\n", "syntax", "Unrecognized instruction"],
  ["missing operand", " ld a\n", "syntax", "Two parameters needed"],
  ["bad addressing mode", " push\n", "syntax", "Bad addressing mode"],
  ["invalid expression", " ld a,1+\n", "syntax", "parse error"],
  ["empty expression", " org\n", "syntax", "Empty expression"],
  ["undefined symbol", " ld a,nothere\n", "undefined", "undefined variable"],
  ["duplicate label", "a: nop\na: nop\n", "redefined", "Redefine label", { normalOnly: true }],
  ["relative jump out of reach", " org 0\n jr far\n ds 300\nfar: nop\n", "range", "out of relative jump reach"],
  ["index out of range", " ld a,(ix+200)\n", "range", "Index out of range"],
  ["endif without if", " endif\n", "directive", "ENDIF without IF"],
  ["bad macro name", " .macro\n", "directive", "Bad macro name"],
  ["user .error", " .error boom\n", "directive", "boom"],
  ["failed .assert", " .assert 1 = 2\n", "directive", "Assertion failed"],
  ["bad struct", " .struct\n", "directive", "Invalid struct name"],
  ["segment without name", " .segment\n", "directive", ".SEGMENT needs a segment name"],
  ["extern outside module", " .extern foo\n", "directive", "not allowed out of modules"],
  ["missing include", " .include \"nofile.inc\"\n", "include", "not found"],
];

CASES.forEach(([label, src, kind, fragment, flags = {}]) => {
  QUnit.test(`${label} -> ${kind} (normal and relaxed mode)`, async (assert) => {
    // (relaxed mode does not report redefined labels at the moment: unrelated to error kinds)
    for (const relaxed of flags.normalOnly ? [false] : [false, true]) {
      const e = await firstError(src, Z80, relaxed);
      const mode = relaxed ? "relaxed" : "normal";
      assert.ok(e, `${mode}: fails`);
      assert.ok(e.msg.includes(fragment), `${mode}: message unchanged ("${e.msg}")`);
      assert.equal(e.kind, kind, `${mode}: kind`);
    }
  });
});

QUnit.test("6502 branch out of range is a range error", async (assert) => {
  const e = await firstError(" org 0\n bne far\n ds 300\nfar: nop\n", C6502);
  assert.ok(e, "fails");
  assert.equal(e.kind, "range");
});

QUnit.test("missing CPU is a cpu error", async (assert) => {
  try {
    await asm.compile(" nop\n", fs, { assembler: null });
    assert.ok(false, "should throw");
  } catch (e) {
    assert.equal(e.kind, "cpu");
    assert.equal(e.msg, "No assembler specified");
  }
});

QUnit.test("linker errors carry a kind", (assert) => {
  const mod = (cpu, extra = {}) => ({
    code: [{ lens: [0xC9], segment: "CSEG" }], externs: [], exports: {}, cpu, endian: false, name: "m", seglen: { CSEG: 1 }, ...extra,
  });
  const link = (mods) => {
    try {
      linkModules({ endian: false, segments: { CSEG: "0x8000" }, vars: {} }, mods, []);
      return null;
    } catch (e) {
      return e;
    }
  };
  const dup = link([
    mod("z80", { exports: { A: { addr: 0, seg: "CSEG" } } }),
    mod("z80", { exports: { A: { addr: 0, seg: "CSEG" } } }),
  ]);
  assert.ok(dup, "duplicate export fails");
  assert.equal(dup.kind, "link", "duplicate symbol at link time");
  const unresolved = link([mod("z80", {
    code: [{ lens: [0xCD, 0, 0], segment: "CSEG", ext: "NOPE", wia: 1, add: 0 }], externs: ["NOPE"],
  })]);
  assert.ok(unresolved, "unresolved external fails");
  assert.equal(unresolved.kind, "undefined", "unresolved external");
});

QUnit.test("module-mode errors are classified", async (assert) => {
  const e = await firstError(" .pragma module\n a: nop\n b: nop\nc .equ a+b\n", Z80);
  assert.ok(e, "fails");
  assert.ok(e.msg.includes("segment arithmetic"), "message unchanged");
  assert.equal(e.kind, "syntax");
  assert.ok(ERROR_KINDS.includes(e.kind), "kind is whitelisted");
  assert.equal((await firstError(" .pragma module\n .org 0\n")).kind, "directive", "ORG in a module");
});

QUnit.test("an unclassified (internal) error has no kind", async (assert) => {
  const badFs = { readFile: () => { throw { msg: "custom failure" }; }, childOpts: null, resolvePath: null };
  try {
    await asm.compile(" .include \"x.inc\"\n", badFs, { assembler: Z80 });
    assert.ok(false, "should throw");
  } catch (e) {
    const err = e.error ?? e;
    assert.equal(err.msg, "custom failure");
    assert.notOk("kind" in err, "no kind property");
  }
});

QUnit.test("errKind helper", (assert) => {
  assert.deepEqual(errKind({ kind: "range" }), { kind: "range" });
  assert.deepEqual(errKind({ kind: "bogus" }), {}, "unknown kinds are dropped");
  assert.deepEqual(errKind({ msg: "x" }), {});
  assert.deepEqual(errKind("Unknown register Q"), {}, "strings have no kind by default");
  assert.deepEqual(errKind("Unknown register Q", "syntax"), { kind: "syntax" }, "strings get the fallback");
  assert.deepEqual(errKind(null), {});
  assert.deepEqual(errKind(undefined, "syntax"), {});
});

QUnit.test("rangeError behaves like the old string throw", (assert) => {
  const e = rangeError("Target out of range");
  assert.equal(e.kind, "range");
  assert.equal(e.msg, "Target out of range");
  assert.equal(String(e), "Target out of range");
  assert.equal(`${e}`, "Target out of range");
  assert.deepEqual(Object.keys(e), ["kind", "msg"], "toString is not enumerable");
  assert.throws(() => { throw e; }, /Target out of range/, "regex matches in assert.throws");
});

QUnit.test("compile() result for a successful build is unchanged", async (assert) => {
  const r = await asm.compile(" ld a,1\n", fs, { assembler: Z80 });
  assert.deepEqual(r.dump[0].lens, [0x3E, 1]);
  assert.ok(typeof objCode === "function");
});
