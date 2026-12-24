import { asm } from "../asm.js";
import { beautify } from "../beautify.js";
import { Z80 } from "../cpu/z80.js";
import { C6502 } from "../cpu/c6502.js";
import { M6809 } from "../cpu/m6809.js";
import { Parser } from "../expression-parser.js";
import QUnit from "qunit";

QUnit.module(".struct / .endstruct");

const files = {};
const fs = { readFile: async (name) => files[name] ?? null, childOpts: null, resolvePath: null };
const z80 = { assembler: Z80 };

/** Compiles and returns the result. */
const compile = (src, opts = z80) => asm.compile(src, fs, { ...opts });

/** Compiles and returns the thrown error (null when compilation succeeds). */
const failure = async (src, opts = z80) => {
  try {
    await compile(src, opts);
    return null;
  } catch (e) {
    return e;
  }
};

/** Flattens the emitted bytes into one array. */
const bytes = (r) => r.dump.flatMap((x) => x.lens || []);

const SPRITE = `.struct Sprite
  x      .byte      ; offset 0
  y      .byte      ; 1
  frame  .word      ; 2
.endstruct
`;

QUnit.test("fields become EQU constants and size is the total", async (assert) => {
  const r = await compile(SPRITE + " nop");
  assert.equal(r.vars["SPRITE.X"], 0);
  assert.equal(r.vars["SPRITE.Y"], 1);
  assert.equal(r.vars["SPRITE.FRAME"], 2);
  assert.equal(r.vars["SPRITE.SIZE"], 4);
});

QUnit.test("a struct emits no code and reserves no memory", async (assert) => {
  const r = await compile(".org 0x100\n" + SPRITE + " nop\n");
  assert.deepEqual(bytes(r), [0x00], "only the NOP is assembled");
  assert.equal((await compile(".org 0x100\n" + SPRITE + "end: nop\n")).vars.END, 0x100, "no address space used");
});

QUnit.test("Z80: offsets work in index addressing and in .ds", async (assert) => {
  const r = await compile(`${SPRITE} .org 0x8000
sprites: .ds Sprite.size * 8
start:
 ld a,(ix+Sprite.y)
 ld (iy+Sprite.frame),a
 ld hl,Sprite.size
`);
  assert.equal(r.vars.START, 0x8020, "8 sprites of 4 bytes reserved");
  assert.deepEqual(bytes(r).slice(-9), [0xdd, 0x7e, 0x01, 0xfd, 0x77, 0x02, 0x21, 0x04, 0x00]);
});

QUnit.test("6502: offsets work as immediate, zero page and indexed operands", async (assert) => {
  const r = await compile(`.struct Obj
 id .byte
 vel .word
.endstruct
 ldy #Obj.vel
 lda (0x20),y
 ldx #Obj.size
 lda Obj.vel,x
`, { assembler: C6502 });
  assert.equal(r.vars["OBJ.SIZE"], 3);
  assert.deepEqual(bytes(r), [0xa0, 1, 0xb1, 0x20, 0xa2, 3, 0xb5, 1]);
});

QUnit.test("6809: offsets work in indexed addressing", async (assert) => {
  const r = await compile(`.struct Obj
 id .byte
 pos .word
.endstruct
 ldd Obj.pos,x
`, { assembler: M6809 });
  assert.equal(r.vars["OBJ.POS"], 1);
  assert.equal(bytes(r)[0], 0xec, "LDD indexed opcode");
});

QUnit.test("type aliases and sizes: .db/.dw/.dd/.res/ds, dword is four bytes", async (assert) => {
  const r = await compile(`.struct T
 a .db
 b .dw
 c .dd
 d .res 3
 e ds 2*2
.endstruct
`);
  assert.equal(r.vars["T.A"], 0);
  assert.equal(r.vars["T.B"], 1);
  assert.equal(r.vars["T.C"], 3);
  assert.equal(r.vars["T.D"], 7);
  assert.equal(r.vars["T.E"], 10);
  assert.equal(r.vars["T.SIZE"], 14);
});

QUnit.test("field with a colon after the name is accepted", async (assert) => {
  const r = await compile(".struct T\na: .byte\nb: .word\n.endstruct");
  assert.equal(r.vars["T.B"], 1);
  assert.equal(r.vars["T.SIZE"], 3);
});

QUnit.test(".ds size may reference a symbol defined later", async (assert) => {
  const r = await compile(`.struct Q
 head .byte
 items .ds COUNT * 2
 tail .byte
.endstruct
COUNT = 5
`);
  assert.equal(r.vars["Q.ITEMS"], 1);
  assert.equal(r.vars["Q.TAIL"], 11);
  assert.equal(r.vars["Q.SIZE"], 12);
});

QUnit.test("nested .tag embeds fields and size", async (assert) => {
  const r = await compile(`.struct Vec
 x .byte
 y .byte
.endstruct
.struct Obj
 id .byte
 pos .tag Vec
 vel .tag Vec
 flags .byte
.endstruct
`);
  assert.equal(r.vars["OBJ.POS"], 1);
  assert.equal(r.vars["OBJ.POS.Y"], 2);
  assert.equal(r.vars["OBJ.VEL"], 3);
  assert.equal(r.vars["OBJ.VEL.X"], 3);
  assert.equal(r.vars["OBJ.VEL.Y"], 4);
  assert.equal(r.vars["OBJ.FLAGS"], 5);
  assert.equal(r.vars["OBJ.SIZE"], 6);
});

QUnit.test("names are case-insensitive like other symbols", async (assert) => {
  const r = await compile(`${SPRITE} ld a,SPRITE.Y\n ld b,sprite.FRAME`);
  assert.deepEqual(bytes(r), [0x3e, 1, 0x06, 2]);
});

QUnit.test("struct defined in an included file is visible afterwards", async (assert) => {
  files["sprite.inc"] = SPRITE;
  const r = await compile(" .include \"sprite.inc\"\n ld a,Sprite.size\n");
  assert.equal(r.vars["SPRITE.SIZE"], 4);
  assert.deepEqual(bytes(r), [0x3e, 4]);
});

QUnit.test("constants work in module mode (absolute)", async (assert) => {
  const r = await compile(`.pragma module\n${SPRITE} .cseg\n ld a,(ix+Sprite.y)\n`);
  assert.equal(r.vars["SPRITE.SIZE"], 4, "size is a constant");
  assert.notOk(r.vars["SPRITE.SIZE$$seg"], "no segment attached to the constant");
});

QUnit.test("duplicate field is an error naming the field and line", async (assert) => {
  const e = await failure(".struct S\n a .byte\n a .word\n.endstruct");
  assert.ok(e && e.error, "fails");
  assert.ok(/Duplicate field 'a' in struct S/.test(e.error.msg));
  assert.equal(e.error.s.numline, 3);
});

QUnit.test("field named size is rejected", async (assert) => {
  const e = await failure(".struct S\n size .byte\n.endstruct");
  assert.ok(e && /reserved/.test(e.error.msg));
});

QUnit.test("unknown .tag struct is an error", async (assert) => {
  const e = await failure(".struct S\n a .tag Missing\n.endstruct");
  assert.ok(e && /Unknown struct 'Missing'/.test(e.error.msg));
});

QUnit.test("fixed-size types reject parameters", async (assert) => {
  const e = await failure(".struct S\n a .byte 4\n.endstruct");
  assert.ok(e && /takes no parameters/.test(e.error.msg));
});

QUnit.test("instruction inside a struct is an error", async (assert) => {
  const e = await failure(".struct S\n ld a,1\n.endstruct");
  assert.ok(e && /Invalid struct field 'ld a,1'/.test(e.error.msg));
});

QUnit.test("negative constant size is an error", async (assert) => {
  const e = await failure(".struct S\n a .ds 1-2\n.endstruct");
  assert.ok(e && /negative/.test(e.error.msg));
});

QUnit.test("unterminated struct, stray .endstruct, nested and nameless struct", async (assert) => {
  assert.ok(/no appropriate ENDSTRUCT/.test((await failure(".struct S\n a .byte\n")).error.msg));
  assert.ok(/without \.STRUCT/.test((await failure(" nop\n.endstruct")).error.msg));
  assert.ok(/Nested/.test((await failure(".struct S\n.struct T\n.endstruct")).error.msg));
  assert.ok(/Invalid struct name/.test((await failure(".struct\n.endstruct")).error.msg));
});

QUnit.test("relaxed mode collects struct errors and keeps going", async (assert) => {
  const e = await failure(".struct S\n a .byte\n a .byte\n b .word 1\n.endstruct\n ld a,S.b", { assembler: Z80, relaxed: true });
  assert.ok(e && e.errors, "errors array thrown");
  const msgs = e.errors.map((x) => x.msg);
  assert.ok(msgs.some((m) => /Duplicate field/.test(m)));
  assert.ok(msgs.some((m) => /takes no parameters/.test(m)));
});

QUnit.test("defining the same struct twice is a symbol redefinition error", async (assert) => {
  const e = await failure(`${SPRITE}${SPRITE}`);
  assert.ok(e && /Redefine/i.test(e.error.msg), "second definition clashes on the constants");
});

QUnit.test("a struct inside a false .if block defines no constants", async (assert) => {
  const r = await compile(`.if 0\n${SPRITE}.endif\n.if 1\n.struct Sprite\n a .byte\n.endstruct\n.endif\n`);
  assert.equal(r.vars["SPRITE.SIZE"], 1, "only the active definition is in effect");
  assert.strictEqual(r.vars["SPRITE.Y"], undefined, "skipped field is not defined");
});

QUnit.test("dotted names evaluate in expressions", (assert) => {
  assert.equal(Parser.evaluate("Sprite.size*8", { "SPRITE.SIZE": 4 }), 32);
  assert.equal(Parser.evaluate("A.B.C+1", { "A.B.C": 5 }), 6);
  assert.equal(Parser.evaluate("x+1", { X: 1 }), 2, "plain names are unaffected");
});

QUnit.test("dotted label can be defined explicitly", async (assert) => {
  const r = await compile("Reg.ctrl: EQU 0x10\n ld a,Reg.ctrl");
  assert.deepEqual(bytes(r), [0x3e, 0x10]);
});

QUnit.test("formatted struct block still assembles to the same constants", async (assert) => {
  const src = `.struct Vec
 x .byte
 y .byte
.endstruct
.struct Obj
 id .byte
 pos .tag Vec
 buf .ds 4
 w .dword
.endstruct
`;
  const formatted = await beautify(src, { assembler: Z80 });
  assert.ok(/\.struct Obj/i.test(formatted) && /\.endstruct/i.test(formatted), "directives kept");
  const before = await compile(src);
  const after = await compile(formatted);
  for (const key of ["OBJ.ID", "OBJ.POS", "OBJ.POS.Y", "OBJ.BUF", "OBJ.W", "OBJ.SIZE"]) {
    assert.equal(after.vars[key], before.vars[key], key);
  }
  assert.equal(after.vars["OBJ.SIZE"], 11);
});
