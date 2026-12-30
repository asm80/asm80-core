import { asm } from "../asm.js";
import { Z80N } from "../cpu/z80n.js";
import { Z80 } from "../cpu/z80.js";
import QUnit from "qunit";

QUnit.module("ASM-Z80N");

const fs = { readFile: async () => null, childOpts: null, resolvePath: null };

/** Assembles `src` and returns the emitted bytes as upper-case hex. */
const bytesOf = async (src, assembler = Z80N) => {
  const r = await asm.compile(src, fs, { assembler });
  return r.dump.filter((x) => x.lens && x.lens.length).map((x) => x.lens).flat()
    .map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
};

/** Assembles `src` and returns the thrown error (or null). */
const errorOf = async (src, assembler = Z80N) => {
  try {
    await asm.compile(src, fs, { assembler });
    return null;
  } catch (e) {
    return e.error || e;
  }
};

QUnit.test("namespace", (assert) => {
  assert.equal(Z80N.cpu, "z80n");
  assert.equal(typeof Z80N.parseOpcode, "function");
  assert.ok(asm.cpus.some((c) => c.cpu === "z80n"), "registered in the CPU list");
});

// Encodings from the ZX Spectrum Next wiki, "Extended Z80 instruction set".
QUnit.test("Z80N-only opcodes: byte for byte", async (assert) => {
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
    assert.equal(await bytesOf("\t.org 0x8000\n\t" + src + "\n"), hex, src);
  }
});

QUnit.test("mnemonics are case-insensitive", async (assert) => {
  assert.equal(await bytesOf("\tSWAPNIB\n\tBSLA DE,B\n\tNEXTREG $7,A\n"), "ED 23 ED 28 ED 92 07");
});

QUnit.test("expressions and labels in operands", async (assert) => {
  const src = [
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

QUnit.test("plain Z80 instructions are unchanged", async (assert) => {
  const cases = [
    ["add hl,bc", "09"], ["add hl,de", "19"], ["add hl,sp", "39"], ["add ix,bc", "DD 09"],
    ["add a,5", "C6 05"], ["add a,b", "80"],
    ["push bc", "C5"], ["push af", "F5"], ["push ix", "DD E5"], ["pop hl", "E1"],
    ["jp (hl)", "E9"], ["jp (ix)", "DD E9"], ["jp 0x1234", "C3 34 12"], ["jp nz,0x1234", "C2 34 12"],
    ["ldir", "ED B0"], ["ldi", "ED A0"], ["ld a,0x41", "3E 41"],
  ];
  for (const [src, hex] of cases) {
    assert.equal(await bytesOf("\t.org 0x8000\n\t" + src + "\n"), hex, src);
    assert.equal(await bytesOf("\t.org 0x8000\n\t" + src + "\n", Z80), hex, src + " (same as plain Z80)");
  }
});

QUnit.test("Z80N instructions are rejected by the plain Z80 assembler", async (assert) => {
  for (const src of ["swapnib", "mul d,e", "ldirx", "nextreg 1,2", "push 0x1234", "add hl,a", "bsla de,b"]) {
    assert.ok(await errorOf("\t.org 0x8000\n\t" + src + "\n", Z80), src + " fails on z80");
  }
});

QUnit.test("invalid operands are errors", async (assert) => {
  for (const src of ["bsla hl,b", "bsla de,c", "bsla", "mul b,c", "swapnib b", "test", "nextreg 1", "add hl,a,1"]) {
    assert.ok(await errorOf("\t.org 0x8000\n\t" + src + "\n"), src + " fails");
  }
});

QUnit.test("range errors carry kind: range", async (assert) => {
  const e1 = await errorOf("\ttest 256\n");
  assert.equal(e1.kind, "range", "test 256");
  const e2 = await errorOf("\tnextreg 300,1\n");
  assert.equal(e2.kind, "range", "nextreg 300,1");
  const e3 = await errorOf("\tpush 0x12345\n");
  assert.equal(e3.kind, "range", "push 0x12345");
  const e4 = await errorOf("\tadd hl,0x12345\n");
  assert.ok(e4, "add hl,0x12345 fails");
});

QUnit.test("sample: scaled sprite row pointer", async (assert) => {
  const src = [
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
