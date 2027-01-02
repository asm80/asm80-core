/**
 * Tests for segment propagation through .equ directives.
 *
 * A .equ symbol that references a relocatable symbol should inherit
 * the segment of that symbol, so it exports correctly for linking.
 */

import { compile } from "../asm.js";
import { objCode, linkModules } from "../objcode.js";
import { I8080 } from "../cpu/i8080.js";
import { Z80 } from "../cpu/z80.js";

import QUnit from "qunit";

QUnit.module("equ-segment");

const compileObj = async (src) => {
    const result = await compile(src, { readFile: () => null }, { assembler: I8080 });
    return objCode(result.dump, result.vars, { endian: false, assembler: I8080 });
};

// T1 — BSSEG: alias .equ base + 3 should export in BSSEG
QUnit.test("T1: equ alias into BSSEG exports with BSSEG segment", async (assert) => {
    const src = `
.pragma module
.bsseg
BASE: .ds 10
.cseg
.export ALIAS
ALIAS .equ BASE + 3
`;
    const obj = await compileObj(src);
    assert.equal(obj.exports["ALIAS"].seg, "BSSEG", "ALIAS should be in BSSEG");
    assert.equal(obj.exports["ALIAS"].addr, 3, "ALIAS offset should be 3");
});

// T2 — CSEG: alias .equ routine + 2 should export in CSEG
QUnit.test("T2: equ alias into CSEG exports with CSEG segment", async (assert) => {
    const src = `
.pragma module
.cseg
ROUTINE: NOP
.export ENTRY
ENTRY .equ ROUTINE + 2
`;
    const obj = await compileObj(src);
    assert.equal(obj.exports["ENTRY"].seg, "CSEG", "ENTRY should be in CSEG");
    assert.equal(obj.exports["ENTRY"].addr, 2, "ENTRY offset should be 2");
});

// T3 — DSEG: alias .equ table + 2 should export in DSEG
QUnit.test("T3: equ alias into DSEG exports with DSEG segment", async (assert) => {
    const src = `
.pragma module
.dseg
TABLE: .db 1, 2, 3, 4, 5
.cseg
.export THIRD
THIRD .equ TABLE + 2
`;
    const obj = await compileObj(src);
    assert.equal(obj.exports["THIRD"].seg, "DSEG", "THIRD should be in DSEG");
    assert.equal(obj.exports["THIRD"].addr, 2, "THIRD offset should be 2");
});

// T4 — zero offset: alias .equ base + 0 should have same segment as base
QUnit.test("T4: equ with zero offset keeps segment of base", async (assert) => {
    const src = `
.pragma module
.bsseg
BASE: .ds 5
.cseg
.export ALIAS
ALIAS .equ BASE + 0
`;
    const obj = await compileObj(src);
    assert.equal(obj.exports["ALIAS"].seg, "BSSEG", "ALIAS with +0 should be in BSSEG");
    assert.equal(obj.exports["ALIAS"].addr, 0, "ALIAS offset should be 0");
});

// T5 — multiple exports from same base
QUnit.test("T5: multiple equ exports from same base each get correct offset and segment", async (assert) => {
    const src = `
.pragma module
.bsseg
BASE: .ds 10
.cseg
.export SYM_A
.export SYM_B
SYM_A .equ BASE + 0
SYM_B .equ BASE + 2
`;
    const obj = await compileObj(src);
    assert.equal(obj.exports["SYM_A"].seg, "BSSEG", "SYM_A should be in BSSEG");
    assert.equal(obj.exports["SYM_A"].addr, 0, "SYM_A offset should be 0");
    assert.equal(obj.exports["SYM_B"].seg, "BSSEG", "SYM_B should be in BSSEG");
    assert.equal(obj.exports["SYM_B"].addr, 2, "SYM_B offset should be 2");
});

// T7 — forward reference: base defined after alias use
QUnit.test("T7: equ with forward reference resolves correctly", async (assert) => {
    const src = `
.pragma module
.cseg
.export ALIAS
ALIAS .equ BASE + 3
.bsseg
BASE: .ds 10
`;
    const obj = await compileObj(src);
    assert.equal(obj.exports["ALIAS"].seg, "BSSEG", "forward-ref ALIAS should be in BSSEG");
    assert.equal(obj.exports["ALIAS"].addr, 3, "forward-ref ALIAS offset should be 3");
});

// T8 — difference of two symbols in same segment → absolute
QUnit.test("T8: equ difference of same-segment symbols produces absolute result", async (assert) => {
    const src = `
.pragma module
.bsseg
BUF_START: .ds 20
BUF_END:
.cseg
.export BUF_SIZE
BUF_SIZE .equ BUF_END - BUF_START
`;
    const obj = await compileObj(src);
    assert.notEqual(obj.exports["BUF_SIZE"].seg, "BSSEG", "BUF_SIZE should not be in BSSEG");
    assert.equal(obj.exports["BUF_SIZE"].addr, 20, "BUF_SIZE should equal 20");
});

// T9 — error: sum of two relocatable symbols
QUnit.test("T9: equ sum of two relocatable symbols throws error", async (assert) => {
    const src = `
.pragma module
.bsseg
SYM_A: .ds 5
SYM_B: .ds 5
.cseg
ALIAS .equ SYM_A + SYM_B
`;
    try {
        await compileObj(src);
        assert.ok(false, "should have thrown an error");
    } catch (e) {
        const msg = (e && e.error && e.error.msg) || (e && e.msg) || JSON.stringify(e);
        assert.ok(/segment|relocat/i.test(msg), `error message mentions segment: ${msg}`);
    }
});

// T10 — error: difference of symbols from different segments
QUnit.test("T10: equ difference of symbols from different segments throws error", async (assert) => {
    const src = `
.pragma module
.cseg
CSYM: NOP
.bsseg
BSYM: .ds 1
.cseg
ALIAS .equ CSYM - BSYM
`;
    try {
        await compileObj(src);
        assert.ok(false, "should have thrown an error");
    } catch (e) {
        const msg = (e && e.error && e.error.msg) || (e && e.msg) || JSON.stringify(e);
        assert.ok(/segment|relocat/i.test(msg), `error message mentions segment: ${msg}`);
    }
});

// T1-link: linked module resolves BSSEG alias to correct address in instruction bytes
QUnit.test("T1-link: linked module resolves BSSEG alias address in LXI instruction", async (assert) => {
    // Module A: BASE in BSSEG, ALIAS = BASE + 3 exported, LXI H,ALIAS uses the address
    const srcA = `
.pragma module
.bsseg
BASE: .ds 10
.cseg
.export ALIAS
ALIAS .equ BASE + 3
LXI H, ALIAS
`;
    const resultA = await compile(srcA, { readFile: () => null }, { assembler: I8080 });
    const objA = objCode(resultA.dump, resultA.vars, { endian: false, assembler: I8080 });

    const linked = linkModules(
        { endian: false, segments: { CSEG: "0x0100", BSSEG: "0x8000" }, vars: {} },
        [objA],
        []
    );

    // LXI H, 0x8003 = 0x21, 0x03, 0x80 (little-endian)
    const allBytes = linked.dump.flatMap(s => s.lens);
    const lxiIndex = allBytes.indexOf(0x21);
    assert.ok(lxiIndex >= 0, "LXI H instruction found in output");
    assert.equal(allBytes[lxiIndex + 1], 0x03, "LXI H low byte = 0x03 (BSSEG base 0x8000 + offset 3)");
    assert.equal(allBytes[lxiIndex + 2], 0x80, "LXI H high byte = 0x80");
});

// Current-address EQU expressions (#34)
const compileZ80 = async (src) => compile(src, { readFile: () => null }, { assembler: Z80 });

for (const isModule of [false, true]) {
    const mode = isModule ? "module" : "non-module";
    const prefix = isModule ? ".pragma module\n" : "";

    const lengthCases = [
        ["$-label", ["LEN EQU $-MSG"]],
        ["*-label", ["LEN EQU *-MSG"]],
        ["alias of $ minus label", ["END_: EQU $", "LEN EQU END_-MSG"]],
    ];
    for (const [description, lines] of lengthCases) {
        QUnit.test(mode + ": EQU with " + description + " produces an absolute length", async (assert) => {
            const src = prefix + [
                ...(isModule ? [".export LEN"] : []),
                'MSG:    DB "Hi"',
                ...lines,
                "        LD B,LEN",
            ].join("\n");
            const result = await compileZ80(src);
            assert.strictEqual(result.vars.LEN, 2);
            assert.strictEqual(result.vars["LEN$$seg"], undefined, "length is absolute");
            assert.deepEqual(result.dump.flatMap(d => d.lens || []), [0x48, 0x69, 0x06, 0x02]);
            if (isModule) {
                const obj = objCode(result.dump, result.vars, { endian: false, assembler: Z80 });
                assert.strictEqual(obj.exports.LEN.addr, 2);
                assert.strictEqual(obj.exports.LEN.seg, undefined, "length exports as absolute");
            }
        });
    }

    for (const segment of ["CSEG", "DSEG", "ESEG", "BSSEG", "ZPSEG", "HEAPSEG"]) {
        const other = segment === "CSEG" ? "DSEG" : "CSEG";
        const segmentSource = ".segment " + segment + "\nMSG: DS 2\n";

        QUnit.test(mode + ": current-address EQU uses " + segment, async (assert) => {
            const src = prefix + segmentSource + [
                "LEN EQU $-MSG",
                "STAR_LEN EQU *-MSG",
                "REVERSE EQU MSG-$",
                "HERE EQU $",
                "STAR_HERE EQU *",
                "PLUS EQU $+3",
                "MINUS EQU $-1",
                ...(isModule ? [".export HERE", ".export STAR_HERE", ".export PLUS", ".export MINUS"] : []),
            ].join("\n");
            const result = await compileZ80(src);
            assert.strictEqual(result.vars.LEN, 2);
            assert.strictEqual(result.vars.STAR_LEN, 2);
            assert.strictEqual(result.vars.REVERSE, -2);
            assert.strictEqual(result.vars["REVERSE$$seg"], undefined);
            const expected = { HERE: 2, STAR_HERE: 2, PLUS: 5, MINUS: 1 };
            for (const [name, value] of Object.entries(expected)) {
                assert.strictEqual(result.vars[name], value, name + " value");
                assert.strictEqual(result.vars[name + "$$seg"], segment, name + " segment");
            }
            if (isModule) {
                const obj = objCode(result.dump, result.vars, { endian: false, assembler: Z80 });
                for (const [name, value] of Object.entries(expected)) {
                    assert.deepEqual(obj.exports[name], { addr: value, seg: segment }, name + " export");
                }
            }
        });

        for (const expr of ["$-MSG", "*-MSG", "MSG-$", "END_-MSG"]) {
            QUnit.test(mode + ": " + other + " EQU " + expr + " rejects a label from " + segment, async (assert) => {
                const src = prefix + segmentSource + ".segment " + other + "\nEND_: EQU $\nLEN EQU " + expr + "\n";
                await assert.rejects(compileZ80(src), (e) => {
                    const msg = (e && e.error && e.error.msg) || (e && e.msg) || JSON.stringify(e);
                    return /Cannot subtract symbols from different segments/.test(msg);
                });
            });
        }

        if (!isModule) {
            QUnit.test("non-module: current-address EQU inside .phase uses " + segment, async (assert) => {
                const src = [
                    "." + segment.toLowerCase(),
                    ".phase 9000H",
                    "MSG: DS 2",
                    "LEN EQU $-MSG",
                    "STAR_LEN EQU *-MSG",
                    "END_: EQU $",
                    "ALIAS_LEN EQU END_-MSG",
                    "PLUS EQU $+3",
                    ".dephase",
                    "AFTER EQU $",
                ].join("\n");
                const result = await compileZ80(src);
                assert.strictEqual(result.vars.LEN, 2);
                assert.strictEqual(result.vars.STAR_LEN, 2);
                assert.strictEqual(result.vars.ALIAS_LEN, 2);
                assert.strictEqual(result.vars["LEN$$seg"], undefined);
                assert.strictEqual(result.vars.END_, 0x9002);
                assert.strictEqual(result.vars.PLUS, 0x9005);
                assert.strictEqual(result.vars.AFTER, 2);
                for (const name of ["END_", "PLUS", "AFTER"]) {
                    assert.strictEqual(result.vars[name + "$$seg"], segment, name + " segment");
                }
            });
        }
    }
}

QUnit.test("non-module: current-address EQU after ORG computes an absolute length", async (assert) => {
    const result = await compileZ80('ORG 8000H\nMSG: DB "Hi"\nLEN EQU $-MSG\n LD B,LEN');
    assert.strictEqual(result.vars.LEN, 2);
    assert.strictEqual(result.vars["LEN$$seg"], undefined);
    assert.deepEqual(result.dump.flatMap(d => d.lens || []), [0x48, 0x69, 0x06, 0x02]);
});

QUnit.test("module: linked current-address EQU relocates to the exported segment", async (assert) => {
    const src = [
        ".pragma module",
        ".dseg",
        "TABLE: DB 1, 2",
        "HERE EQU $+1",
        "LEN EQU $-TABLE",
        ".cseg",
        ".export HERE",
        "LD HL,HERE",
    ].join("\n");
    const result = await compileZ80(src);
    const obj = objCode(result.dump, result.vars, { endian: false, assembler: Z80 });
    const linked = linkModules(
        { endian: false, segments: { CSEG: "0x0100", DSEG: "0x8000" }, vars: {} },
        [obj],
        []
    );
    assert.deepEqual(linked.dump.flatMap(s => s.lens || []), [0x21, 0x03, 0x80, 1, 2]);
});
