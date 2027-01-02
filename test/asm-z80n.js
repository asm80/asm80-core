import { asm } from "../asm.js";
import { Z80 } from "../cpu/z80.js";
import { Z180 } from "../cpu/z180.js";
import QUnit from "qunit";

QUnit.module("ASM-Z80N");

const fs = { readFile: async () => null, childOpts: null, resolvePath: null };

/** Assembles `src` (Z80 assembler, CPU selected by the source) and returns bytes as hex. */
const bytesOf = async (src, assembler = "z80") => {
  const r = await asm.compile(src, fs, { assembler });
  return r.dump.filter((x) => x.lens && x.lens.length).map((x) => x.lens).flat()
    .map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
};

/** Assembles `src` and returns the thrown error (or null). */
const errorOf = async (src, assembler = "z80") => {
  try {
    await asm.compile(src, fs, { assembler });
    return null;
  } catch (e) {
    return e.error || e;
  }
};

QUnit.test("resolveVariant maps .cpu names", (assert) => {
  assert.equal(Z80.resolveVariant("z80n"), "z80n");
  assert.equal(Z80.resolveVariant("Z80N"), "z80n", "case-insensitive");
  assert.equal(Z80.resolveVariant(" z80n "), "z80n", "trimmed");
  assert.equal(Z80.resolveVariant("z80"), "z80");
  assert.equal(Z80.resolveVariant("z180"), null);
  assert.equal(Z80.resolveVariant(undefined), null);
  assert.equal(Z180.resolveVariant("z80n"), null, "Z180 is not a Z80N target");
});

// Encodings from the ZX Spectrum Next wiki, "Extended Z80 instruction set".
QUnit.test(".cpu z80n: Z80N-only opcodes byte for byte", async (assert) => {
  const cases = [
    ["swapnib", "ED 23"], ["swapnib a", "ED 23"],
    ["mirror a", "ED 24"], ["mirror", "ED 24"],
    ["test $12", "ED 27 12"], ["test 255", "ED 27 FF"],
    ["bsla de,b", "ED 28"], ["bsra de,b", "ED 29"], ["bsrl de,b", "ED 2A"],
    ["bsrf de,b", "ED 2B"], ["brlc de,b", "ED 2C"],
    ["mul d,e", "ED 30"], ["mul", "ED 30"],
    ["add hl,a", "ED 31"], ["add de,a", "ED 32"], ["add bc,a", "ED 33"],
    ["add hl,$1234", "ED 34 34 12"], ["add de,$1234", "ED 35 34 12"], ["add bc,$1234", "ED 36 34 12"],
    ["add hl,-1", "ED 34 FF FF"],
    ["push $1234", "ED 8A 12 34"], ["push 0", "ED 8A 00 00"], ["push $00FF", "ED 8A 00 FF"],
    ["outinb", "ED 90"],
    ["nextreg $12,$34", "ED 91 12 34"], ["nextreg $07,a", "ED 92 07"], ["nextreg a,$07", "ED C7 07"],
    ["pixeldn", "ED 93"], ["pixelad", "ED 94"], ["setae", "ED 95"],
    ["jp (c)", "ED 98"],
    ["ldix", "ED A4"], ["ldws", "ED A5"], ["lddx", "ED AC"],
    ["ldirx", "ED B4"], ["ldpirx", "ED B7"], ["lddrx", "ED BC"],
  ];
  for (const [src, hex] of cases) {
    assert.equal(await bytesOf("\t.cpu z80n\n\t.org 0x8000\n\t" + src + "\n"), hex, src);
  }
});

QUnit.test(".cpu Z80N (upper case) and assembler given as CPU object", async (assert) => {
  assert.equal(await bytesOf("\t.cpu Z80N\n\tswapnib\n", "z80"), "ED 23");
  assert.equal(await bytesOf("\t.cpu z80n\n\tswapnib\n", Z80), "ED 23");
});

QUnit.test("expressions and labels in operands", async (assert) => {
  const src = [
    "\t.cpu z80n",
    "\t.org 0x8000",
    "REG = 0x15",
    "\tnextreg REG,REG+1",
    "\tnextreg REG,a",
    "\tpush table",
    "\tadd hl,table-0x8000",
    "table:",
  ].join("\n");
  // table = 0x8000 + 4 (nextreg) + 3 (nextreg a) + 4 (push) + 4 (add) = 0x800F
  assert.equal(await bytesOf(src), "ED 91 15 16 ED 92 15 ED 8A 80 0F ED 34 0F 00");
});

QUnit.test(".cpu z80n keeps plain Z80 instructions unchanged", async (assert) => {
  const cases = [
    ["add hl,bc", "09"], ["add hl,de", "19"], ["add hl,sp", "39"], ["add ix,bc", "DD 09"],
    ["add a,5", "C6 05"], ["add a,b", "80"],
    ["push bc", "C5"], ["push af", "F5"], ["push ix", "DD E5"], ["pop hl", "E1"],
    ["jp (hl)", "E9"], ["jp (ix)", "DD E9"], ["jp 0x1234", "C3 34 12"], ["jp nz,0x1234", "C2 34 12"],
    ["ldir", "ED B0"], ["ldi", "ED A0"], ["ld a,0x41", "3E 41"],
  ];
  for (const [src, hex] of cases) {
    assert.equal(await bytesOf("\t.cpu z80n\n\t.org 0x8000\n\t" + src + "\n"), hex, src);
    assert.equal(await bytesOf("\t.org 0x8000\n\t" + src + "\n"), hex, src + " (plain Z80)");
  }
});

QUnit.test("plain Z80 and Z180 reject Z80N-only mnemonics", async (assert) => {
  for (const mn of ["swapnib", "mul d,e", "ldirx", "nextreg 1,2", "bsla de,b", "test 5"]) {
    const e = await errorOf("\t.org 0x8000\n\t" + mn + "\n", "z80");
    assert.ok(e, mn + " fails on plain Z80");
    assert.ok(/Z80N instruction, use \.cpu z80n/.test(e.msg), mn + " message");
    const e180 = await errorOf("\t.cpu z80n\n\t.org 0x8000\n\t" + mn + "\n", "z180");
    assert.ok(e180, mn + " fails on Z180 even with .cpu z80n");
    assert.ok(/is not available on the Z180: Z80N instruction at line/.test(e180.msg), mn + " Z180 message");
  }
});

QUnit.test("Z80N-only operand forms fail on plain Z80", async (assert) => {
  for (const src of ["add hl,a", "add hl,0x1234", "push 0x1234", "jp (c)"]) {
    assert.ok(await errorOf("\t.org 0x8000\n\t" + src + "\n", "z80"), src + " fails on plain Z80");
  }
});

QUnit.test("invalid operands are errors", async (assert) => {
  for (const src of ["bsla hl,b", "bsla de,c", "bsla", "mul b,c", "swapnib b", "test", "test a",
    "nextreg 1", "add hl,a,1", "swapnib a,1", "ldix a", "outinb 1"]) {
    assert.ok(await errorOf("\t.cpu z80n\n\t.org 0x8000\n\t" + src + "\n"), src + " fails");
  }
});

QUnit.test("range errors carry kind: range", async (assert) => {
  const e1 = await errorOf("\t.cpu z80n\n\ttest 256\n");
  assert.equal(e1.kind, "range", "test 256");
  const e2 = await errorOf("\t.cpu z80n\n\tnextreg 300,1\n");
  assert.equal(e2.kind, "range", "nextreg 300,1");
  const e3 = await errorOf("\t.cpu z80n\n\tpush 0x12345\n");
  assert.equal(e3.kind, "range", "push 0x12345");
  const e4 = await errorOf("\t.cpu z80n\n\tadd hl,0x12345\n");
  assert.equal(e4.kind, "range", "add hl,0x12345");
});

QUnit.test("sample: scaled sprite row pointer", async (assert) => {
  const src = [
    "\t.cpu z80n",
    "\t.org 0x8000",
    "start:",
    "\tld de,0x0102",
    "\tpixelad",
    "\tsetae",
    "\tmul d,e",
    "\tadd hl,de",
    "\tldirx",
    "\tjp start",
  ].join("\n");
  assert.equal(await bytesOf(src), "11 02 01 ED 94 ED 95 ED 30 19 ED B4 C3 00 80");
});

// asm80-core#39: instructions expanded from a macro are assembled with the file's `.cpu` variant.
QUnit.test(".cpu z80n: Z80N instructions inside a macro body", async (assert) => {
  const src = "\t.cpu z80n\n\t.org 0x8000\nSETUP\t.macro\n\tnextreg 0x57,5\n\tmul d,e\n\t.endm\n\tSETUP\n\tnextreg 0x57,5\n\tmul d,e\n";
  assert.equal(await bytesOf(src), "ED 91 57 05 ED 30 ED 91 57 05 ED 30");
});

QUnit.test("plain Z80: Z80N instruction inside a macro body is still rejected", async (assert) => {
  const e = await errorOf("\t.org 0x8000\nSETUP\t.macro\n\tmul d,e\n\t.endm\n\tSETUP\n");
  assert.ok(e && /MUL is not available on the Z80: Z80N instruction/.test(e.msg), e && e.msg);
});

// IDEv2 asm80-core#40: a user macro named like a Z80N-only mnemonic must keep working on plain Z80.
QUnit.test("plain Z80: user macro named like a Z80N mnemonic still expands", async (assert) => {
  for (const name of ["TEST", "MUL", "SWAPNIB", "NEXTREG"]) {
    const src = "\t.org 0x8000\n" + name + "\t.macro\n\tnop\n\t.endm\n\t" + name + "\n\tret\n";
    assert.equal(await bytesOf(src), "00 C9", name + " macro expands");
  }
  // a macro with parameters
  assert.equal(await bytesOf("\t.org 0x8000\nMUL\t.macro\n\tld a,%%1\n\t.endm\n\tMUL 5\n"), "3E 05", "macro with a parameter");
});

QUnit.test("plain Z80: a Z80N mnemonic without a macro is still rejected with the variant hint", async (assert) => {
  const e = await errorOf("\t.org 0x8000\n\tmul d,e\n");
  assert.ok(/MUL is not available on the Z80: Z80N instruction, use \.cpu z80n/.test(e.msg), e.msg);
  assert.equal(e.kind, "syntax");
  const e180 = await errorOf("\t.org 0x8000\n\tmul d,e\n", "z180");
  assert.ok(/is not available on the Z180/.test(e180.msg), e180.msg);
});
