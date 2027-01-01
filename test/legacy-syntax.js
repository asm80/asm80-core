import QUnit from "qunit";
import { compile } from "../asm.js";
import { parse } from "../parser.js";
import { beautify } from "../beautify.js";
import { C6502 } from "../cpu/c6502.js";
import { M6809 } from "../cpu/m6809.js";
import { Z80 } from "../cpu/z80.js";
import { I8080 } from "../cpu/i8080.js";

QUnit.module("legacy-syntax");

const assemble = (src, assembler = C6502, opts = {}) =>
  compile(src, { readFile: () => null }, { ...opts, assembler });

const bytes = (r) => r.dump.flatMap((x) => x.lens || []);

async function rejects(assert, src, pattern, assembler = C6502) {
  try {
    await assemble(src, assembler);
    assert.ok(false, "expected an error: " + src);
  } catch (e) {
    const msg = e && (e.error ? e.error.msg : e.msg);
    assert.ok(pattern.test(String(msg)), "error for " + src + ": " + msg);
  }
}

for (const assembler of [C6502, M6809, Z80, I8080]) {
  QUnit.test("star origin on " + assembler.cpu, async (assert) => {
    for (const origin of ["* = $C000", "*=$C000", "  *=$C000", "*= $C000 ; origin"]) {
      const r = await assemble(origin + "\nSTART: DB 1", assembler);
      assert.equal(r.vars.START, 0xc000, origin);
      assert.deepEqual(bytes(r), [1]);

      const mod = ".pragma module\n" + origin + "\nDB 1";
      await rejects(assert, mod, /ORG is not allowed in modules/, assembler);
    }
  });
}

QUnit.test("star remains current address and multiplication elsewhere", async (assert) => {
  const r = await assemble([
    "ORG $1000",
    "X = *",
    "Y EQU 2 * 3",
    "DB X - $1000, Y",
    "* = * + 2",
    "ENDLABEL: DB 4",
  ].join("\n"));
  assert.equal(r.vars.X, 0x1000);
  assert.equal(r.vars.Y, 6);
  assert.deepEqual(bytes(r), [0, 6, 4]);
  assert.equal(r.vars.ENDLABEL, 0x1004);

  for (const line of ["* comment", "* 2", "** = $1000"]) {
    await rejects(assert, line, /Unrecognized instruction/);
  }
});

QUnit.test("DEFM emits quoted text", async (assert) => {
  for (const assembler of [C6502, M6809, Z80, I8080]) {
    const r = await assemble('MSG: DEFM "HELLO"\nAFTER: DB 0', assembler);
    assert.deepEqual(bytes(r), [0x48, 0x45, 0x4c, 0x4c, 0x4f, 0]);
    assert.equal(r.vars.AFTER, 5);
  }
  const mixed = await assemble("DEFM 'it''s', \"!\", 0", Z80);
  assert.deepEqual(bytes(mixed), [0x69, 0x74, 0x27, 0x73, 0x21, 0]);
  const empty = await assemble('DEFM ""');
  assert.deepEqual(bytes(empty), []);
});

QUnit.test("DEFM 4 still reserves 4 bytes", async (assert) => {
  const r = await assemble("* = $1000\nSTART: DEFM 4\nAFTER: DB 1");
  assert.equal(r.vars.AFTER - r.vars.START, 4);
  assert.deepEqual(bytes(r), [1]);
  const parsed = await parse("DEFM 4", { assembler: Z80 });
  assert.equal(parsed[0].opcode, "DS");

  const filled = await assemble("DEFM 4, $55");
  assert.deepEqual(bytes(filled), [0x55, 0x55, 0x55, 0x55]);
});

QUnit.test("doubled single quotes emit one quote character", async (assert) => {
  for (const assembler of [C6502, M6809, Z80, I8080]) {
    const r = await assemble("DB 'it''s'\nAFTER: DB 0", assembler);
    assert.deepEqual(bytes(r), [0x69, 0x74, 0x27, 0x73, 0]);
    assert.equal(r.vars.AFTER, 4);
  }
  const content = "'a';'b,'";
  const literal = "'" + content.replaceAll("'", "''") + "'";
  const r = await assemble("DB " + literal + ", '', 'z'");
  assert.deepEqual(bytes(r), [0x27, 0x61, 0x27, 0x3b, 0x27, 0x62, 0x2c, 0x27, 0x7a]);
});

QUnit.test("existing quote character literals and double quotes remain valid", async (assert) => {
  const r = await assemble([
    "DB \"'\"",
    "LDA #\"'\"",
    "LDA #''''",
    "DB 'A', \"\" , ''",
    "DB \"a''b,c;d\"",
  ].join("\n"));
  assert.deepEqual(bytes(r), [
    0x27, 0xa9, 0x27, 0xa9, 0x27, 0x41,
    0x61, 0x27, 0x27, 0x62, 0x2c, 0x63, 0x3b, 0x64,
  ]);
  await rejects(assert, 'DB "a""b"', /unexpected string/);
});

QUnit.test("Merlin data directives on the 6502 family", async (assert) => {
  for (const cpu of ["6502", "nmos", "6502x", "65c02", "w65c02"]) {
    const r = await assemble([
      ".cpu " + cpu,
      "* = $C000",
      "HEX 00ff,12",
      "DFB 1,2",
      "DA $1234, TARGET",
      "HEX 00FF12 ; no commas",
      'DFB "AB"',
      "TARGET: hex ab, CD",
    ].join("\n"));
    assert.deepEqual(bytes(r), [
      0x00, 0xff, 0x12,
      0x01, 0x02,
      0x34, 0x12, 0x0e, 0xc0,
      0x00, 0xff, 0x12,
      0x41, 0x42,
      0xab, 0xcd,
    ], cpu);
  }
});

QUnit.test("HEX rejects malformed operands", async (assert) => {
  for (const operand of ["", "0", "123", "$00", "GG", "00,,11", "00,", ",00", "0,1", '"00"']) {
    await rejects(assert, "HEX " + operand, /HEX requires an even number/);
  }
});

QUnit.test("Merlin directives are limited to the 6502 family", async (assert) => {
  for (const assembler of [M6809, Z80, I8080]) {
    for (const line of ["HEX 00FF", "DFB 1,2", "DA $1234"]) {
      await rejects(assert, line, /Unrecognized instruction/, assembler);
    }
  }
  for (const line of ["ASC /abc/", 'DCI "abc"', 'INV "abc"', 'REV "abc"', "DDB $1234"]) {
    await rejects(assert, line, /Unrecognized instruction/);
  }
});

QUnit.test("user macros take precedence over Merlin directives", async (assert) => {
  for (const name of ["HEX", "DFB", "DA"]) {
    const r = await assemble([
      ".macro " + name,
      "DB $99",
      ".endm",
      name + " anything",
      "LABEL1: " + name,
    ].join("\n"));
    assert.deepEqual(bytes(r), [0x99, 0x99], name);
  }
});

QUnit.test("Merlin directive names remain usable as labels", async (assert) => {
  const r = await assemble([
    "DA EQU 1",
    "DFB = 2",
    "HEX DB 3",
    "DB DA, DFB",
    "L1: HEX 04",
    "L2 DFB 5",
    "L3 DA $0607",
  ].join("\n"));
  assert.deepEqual(bytes(r), [3, 1, 2, 4, 5, 7, 6]);
  assert.equal(r.vars.DA, 1);
  assert.equal(r.vars.DFB, 2);
  assert.equal(r.vars.HEX, 0);
});

QUnit.test("legacy syntax works inside macros", async (assert) => {
  const r = await assemble([
    ".macro EMIT",
    "* = $2000",
    'DEFM "A"',
    "HEX 42",
    "DA TARGET",
    ".endm",
    "EMIT",
    "TARGET: NOP",
  ].join("\n"));
  assert.equal(r.vars.TARGET, 0x2004);
  assert.deepEqual(bytes(r), [0x41, 0x42, 0x04, 0x20, 0xea]);
});

QUnit.test("formatting preserves Merlin HEX directives", async (assert) => {
  for (const src of ["HEX 00ff,12", "LABEL: hex 00FF, 12 ; bytes"]) {
    for (const autoCase of [true, false]) {
      const formatted = await beautify(src, { assembler: C6502, autoCase });
      assert.deepEqual(bytes(await assemble(formatted)), [0x00, 0xff, 0x12], formatted);
      if (!autoCase) {
        assert.ok(formatted.includes(src.includes("hex") ? "hex" : "HEX"), formatted);
        assert.ok(!formatted.split(";")[0].includes("$"), formatted);
      }
    }
  }
});
