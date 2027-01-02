import { asm } from "../asm.js";
import { C6502 } from "../cpu/c6502.js";
import QUnit from "qunit";

QUnit.module("ASM-6502 chip variants");

const fs = { readFile: async () => null, childOpts: null, resolvePath: null };

/** Assembles `src` and returns the emitted bytes as upper-case hex. */
const bytesOf = async (src) => {
  const r = await asm.compile(src, fs, { assembler: C6502 });
  return r.dump.filter((x) => x.lens && x.lens.length).map((x) => x.lens).flat()
    .map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
};

/** Assembles `src` and returns { error, messages }. */
const build = async (src) => {
  try {
    const r = await asm.compile(src, fs, { assembler: C6502 });
    return { error: null, messages: r.messages };
  } catch (e) {
    return { error: e.error || e, messages: e.messages || [] };
  }
};

QUnit.test("resolveVariant maps .cpu names, ignores everything else", (assert) => {
  assert.equal(C6502.resolveVariant("65c02"), "65c02");
  assert.equal(C6502.resolveVariant("65C02"), "65c02", "case-insensitive");
  assert.equal(C6502.resolveVariant("w65c02"), "w65c02");
  assert.equal(C6502.resolveVariant("6502x"), "6502x");
  assert.equal(C6502.resolveVariant("nmos"), "nmos");
  assert.equal(C6502.resolveVariant("6502"), "legacy", "plain 6502 stays permissive");
  assert.equal(C6502.resolveVariant("z80"), null);
  assert.equal(C6502.resolveVariant(undefined), null);
});

QUnit.test("65c02: opcode table (byte for byte, WDC/X16 reference)", async (assert) => {
  const cases = [
    ["stz $1234", "9C 34 12"], ["stz $10", "64 10"], ["stz $10,x", "74 10"], ["stz $1234,x", "9E 34 12"],
    ["phx", "DA"], ["phy", "5A"], ["plx", "FA"], ["ply", "7A"],
    ["inc a", "1A"], ["dec a", "3A"], ["inc", "1A"], ["dec", "3A"],
    ["lda ($10)", "B2 10"], ["sta ($10)", "92 10"], ["adc ($10)", "72 10"], ["and ($10)", "32 10"],
    ["cmp ($10)", "D2 10"], ["eor ($10)", "52 10"], ["ora ($10)", "12 10"], ["sbc ($10)", "F2 10"],
    ["jmp ($1234,x)", "7C 34 12"],
    ["bit #1", "89 01"], ["bit $10,x", "34 10"], ["bit $1234,x", "3C 34 12"],
    ["trb $10", "14 10"], ["trb $1234", "1C 34 12"], ["tsb $10", "04 10"], ["tsb $1234", "0C 34 12"],
    ["rmb0 $10", "07 10"], ["rmb7 $10", "77 10"], ["smb0 $10", "87 10"], ["smb7 $10", "F7 10"],
  ];
  for (const [line, expected] of cases) {
    assert.equal(await bytesOf(" .cpu 65c02\n " + line), expected, line);
  }
});

QUnit.test("65c02: BBRn / BBSn zp,target are 3 bytes with a relative displacement", async (assert) => {
  assert.equal(await bytesOf(" .cpu 65c02\n .org $200\n bbr0 $10,t\n nop\nt: nop"), "0F 10 01 EA EA", "forward");
  assert.equal(await bytesOf(" .cpu 65c02\n .org $200\nt: nop\n bbs7 $10,t"), "EA FF 10 FC", "backward");
  assert.equal(await bytesOf(" .cpu 65c02\n .org $200\n bbr3 $10,t\nt: nop"), "3F 10 00 EA", "to the next instruction");
  const far = await build(" .cpu 65c02\n .org $200\n bbr0 $10,t\n .ds 200\nt: nop");
  assert.ok(far.error, "target out of reach fails");
  assert.equal(far.error.kind, "range", "range error kind");
  const one = await build(" .cpu 65c02\n bbr0 $10");
  assert.equal(one.error, null, "single-operand legacy form is kept for compatibility");
});

QUnit.test("65c02: bra and relative branches", async (assert) => {
  assert.equal(await bytesOf(" .cpu 65c02\n .org $200\n bra t\n nop\nt: nop"), "80 01 EA EA");
});

QUnit.test("w65c02: WAI and STP", async (assert) => {
  assert.equal(await bytesOf(" .cpu w65c02\n wai\n stp"), "CB DB");
  assert.equal(await bytesOf(" .cpu w65c02\n stz $10\n phx"), "64 10 DA", "includes the 65C02 set");
  const e = await build(" .cpu 65c02\n wai");
  assert.ok(e.error && /WAI is not available on 65C02/.test(e.error.msg || e.error), "plain 65C02 has no WAI");
});

QUnit.test("6502x: undocumented NMOS opcodes, no CMOS", async (assert) => {
  assert.equal(await bytesOf(" .cpu 6502x\n lax $10"), "A7 10");
  assert.equal(await bytesOf(" .cpu 6502x\n slo $1234"), "0F 34 12");
  for (const line of ["stz $10", "bra t", "phx", "inc a", "lda ($10)", "jmp ($1234,x)", "bit #1", "bbr0 $10,t", "wai"]) {
    const r = await build(" .cpu 6502x\nt: " + line);
    assert.ok(r.error, line + " is rejected on 6502x");
  }
});

QUnit.test("nmos: documented set only", async (assert) => {
  assert.equal(await bytesOf(" .cpu nmos\n lda #1\n sta $1234\n jmp ($1234)"), "A9 01 8D 34 12 6C 34 12");
  assert.equal(await bytesOf(" .cpu nmos\n inc $10\n asl a"), "E6 10 0A");
  for (const line of ["lax $10", "slo $10", "stz $10", "phx", "inc a", "lda ($10)", "bit #1"]) {
    const r = await build(" .cpu nmos\n " + line);
    assert.ok(r.error, line + " is rejected on nmos");
  }
});

QUnit.test("65c02: undocumented NMOS opcodes are rejected, bytes would mean something else", async (assert) => {
  for (const line of ["lax $10", "shx $1234,y", "shy $1234,x", "slo $10"]) {
    const r = await build(" .cpu 65c02\n " + line);
    assert.ok(r.error, line + " is rejected on 65c02");
  }
});

QUnit.test("rejection message names the variant and the fix; kind is syntax", async (assert) => {
  const r = await build(" .cpu 6502x\n nop\n stz $10");
  assert.ok(r.error);
  const msg = r.error.msg || String(r.error);
  assert.ok(msg.includes("STZ is not available on 6502x"), msg);
  assert.ok(msg.includes(".cpu 65c02"), "hint with the right variant");
  assert.ok(msg.includes("line 3"), "line number");
  const relaxed = await asm.compile(" .cpu 6502x\n stz $10\n nop", fs, { assembler: C6502, relaxed: true }).catch((e) => e);
  assert.equal(relaxed.errors.length, 1, "relaxed mode collects it");
  assert.equal(relaxed.errors[0].kind, "syntax", "string throws default to syntax");
});

QUnit.test("legacy (no variant): everything still assembles, CMOS use is a warning", async (assert) => {
  const src = " lda ($10)\n stz $10\n lax $10\n inc a\n wai\n lda #1";
  assert.equal(await bytesOf(src), "B2 10 64 10 A7 10 1A CB A9 01", "same bytes as before (plus inc a, wai)");
  const r = await build(src);
  assert.equal(r.error, null);
  const texts = r.messages.map((m) => m.msg);
  assert.equal(r.messages.length, 4, "one warning per CMOS line: " + texts.join(" | "));
  assert.ok(r.messages.every((m) => m.type === "warning"));
  assert.ok(texts[0].startsWith("LDA is not available on the NMOS 6502"));
  assert.ok(texts[0].includes(".cpu 65c02"));
  assert.equal(r.messages[0].wline.numline, 1, "warning carries the line");
});

QUnit.test("legacy: plain NMOS source produces no warnings (also with `.cpu 6502`)", async (assert) => {
  const src = " .cpu 6502\n lda #1\n sta $1234\n lax $10\n jmp ($1234)\n inc $10\n asl a\nt: bne t";
  const r = await build(src);
  assert.equal(r.error, null);
  assert.deepEqual(r.messages, []);
});

QUnit.test("no warning on 65c02 / 6502x", async (assert) => {
  assert.deepEqual((await build(" .cpu 65c02\n stz $10\n inc a\n lda ($10)")).messages, []);
  assert.deepEqual((await build(" .cpu 6502x\n lax $10")).messages, []);
});

QUnit.test(".cpu with a non-6502 name leaves the variant alone", async (assert) => {
  assert.equal(await bytesOf(" .cpu z80\n lda #1"), "A9 01");
});

QUnit.test("variant is per compile, not sticky", async (assert) => {
  await bytesOf(" .cpu 65c02\n stz $10");
  const r = await build(" stz $10");
  assert.equal(r.error, null);
  assert.equal(r.messages.length, 1, "next compile without .cpu is legacy again (warns)");
});

// asm80-core#39: macro bodies are assembled with the file's `.cpu` variant.
QUnit.test("nmos: a 65C02 instruction inside a macro body is rejected like outside one", async (assert) => {
  const r = await build("\t.cpu nmos\n\t.org 0x8000\nCLR\t.macro\n\tstz 0x10\n\t.endm\n\tCLR\n");
  assert.ok(r.error && /STZ is not available on/.test(r.error.msg), r.error && r.error.msg);
  assert.equal(await bytesOf("\t.cpu 65c02\n\t.org 0x8000\nCLR\t.macro\n\tstz 0x10\n\tphx\n\t.endm\n\tCLR\n"), "64 10 DA");
});

// asm80-core#40: a user macro named like an instruction of another variant wins over the variant gate.
QUnit.test("strict variant: user macro named like a gated 65C02 mnemonic still expands", async (assert) => {
  const src = "\t.cpu 6502x\n\t.org 0x8000\nSTZ\t.macro\n\tnop\n\t.endm\n\tSTZ\n\trts\n";
  assert.equal(await bytesOf(src), "EA 60");
  const r = await build("\t.cpu 6502x\n\t.org 0x8000\n\tstz 0x10\n");
  assert.ok(r.error && /STZ is not available on 6502x/.test(r.error.msg), "without a macro the gate still rejects");
});
