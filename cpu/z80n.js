import { rangeError } from "../errkind.js";

// Z80N (ZX Spectrum Next) extension opcodes for the Z80 CPU module, selected with
// `.cpu z80n` (see Z80.resolveVariant). Encodings:
// https://wiki.specnext.dev/Extended_Z80_instruction_set
//
// Z80N is a superset of Z80: this module only handles the extension mnemonics and the
// Z80N-only operand forms of ADD and PUSH; everything else is left to Z80.parseOpcode.

// Instructions without operands (ED xx).
const NOOPS = {
  OUTINB: 0x90, PIXELDN: 0x93, PIXELAD: 0x94, SETAE: 0x95,
  LDIX: 0xa4, LDWS: 0xa5, LDDX: 0xac, LDIRX: 0xb4, LDPIRX: 0xb7, LDDRX: 0xbc,
};

// Barrel shifter: BSxx DE,B (ED 28..2C).
const BARREL = { BSLA: 0x28, BSRA: 0x29, BSRL: 0x2a, BSRF: 0x2b, BRLC: 0x2c };

// ADD rr,A (ED 31..33) and ADD rr,nn (ED 34..36).
const ADD_PAIR = { HL: 0, DE: 1, BC: 2 };

// Register names that make an ADD/PUSH operand a register, not an immediate.
const REGS16 = ["BC", "DE", "HL", "SP", "AF", "IX", "IY", "IXH", "IXL", "IYH", "IYL"];
const REGS8 = ["A", "B", "C", "D", "E", "H", "L", "I", "R"];

// Mnemonics that exist only on Z80N. An object (not a Set) so `Z80N_MNEMONICS[op]` is a
// simple key check with no prototype surprises (e.g. "CONSTRUCTOR").
export const Z80N_MNEMONICS = Object.fromEntries(
  ["SWAPNIB", "MIRROR", "TEST", ...Object.keys(BARREL), "MUL", "OUTINB", "NEXTREG",
    "PIXELDN", "PIXELAD", "SETAE", "LDIX", "LDWS", "LDDX", "LDIRX", "LDPIRX", "LDDRX"].map((m) => [m, true])
);

const up = (p) => p.toUpperCase().trim();

/** Evaluates `expr` as a byte (-128..255), like the 8-bit immediates of the Z80 module. */
const byteOf = (Parser, expr) => (v) => {
  const n = Parser.evaluate(expr, v);
  if (typeof n === "number" && (n > 255 || n < -128)) throw rangeError("Param out of bound (" + n + ")");
  return n;
};

/** Evaluates `expr` as a 16-bit value (negative values wrap, like on the Z80 module). */
const wordOf = (Parser, expr) => (v) => {
  const n = Parser.evaluate(expr, v);
  if (typeof n === "number" && (n > 65535 || n < -32768)) throw rangeError("Param out of bound (" + n + ")");
  return n & 0xffff;
};

/** Evaluates `expr` as a 16-bit value and returns the byte selected by `shift` (0 low, 8 high). */
const wordByteOf = (Parser, expr, shift) => (v) => {
  const n = Parser.evaluate(expr, v);
  if (typeof n === "number" && (n > 65535 || n < -32768)) throw rangeError("Param out of bound (" + n + ")");
  return (n >> shift) & 0xff;
};

/**
 * Parses a Z80N extension instruction.
 *
 * @param {object} s - Instruction object (opcode, params, numline).
 * @param {object} vars - Symbol table.
 * @param {object} Parser - Expression parser.
 * @returns {object|null} The instruction with `lens`/`bytes` filled in, or null when the
 *   instruction is not a Z80N extension (caller falls back to the Z80 parser).
 * @throws {string|object} An error for a Z80N mnemonic with invalid operands.
 */
export function parseZ80NOpcode(s, vars, Parser) {
  const op = s.opcode;
  const ps = s.params || [];

  if (NOOPS[op] !== undefined) {
    if (ps.length !== 0) throw op + ": no operands at line " + s.numline;
    s.lens = [0xed, NOOPS[op]]; s.bytes = 2; return s;
  }

  // SWAPNIB / MIRROR, optional explicit accumulator operand.
  if (op === "SWAPNIB" || op === "MIRROR") {
    if (ps.length === 0 || (ps.length === 1 && up(ps[0]) === "A")) {
      s.lens = [0xed, op === "SWAPNIB" ? 0x23 : 0x24]; s.bytes = 2; return s;
    }
    throw op + ": operand must be A at line " + s.numline;
  }

  if (op === "TEST") {
    if (ps.length !== 1) throw "TEST: one parameter needed at line " + s.numline;
    if (up(ps[0]) === "A" || REGS8.includes(up(ps[0]))) throw "TEST: operand must be an immediate at line " + s.numline;
    s.lens = [0xed, 0x27, byteOf(Parser, ps[0])]; s.bytes = 3; return s;
  }

  if (BARREL[op] !== undefined) {
    if (ps.length !== 2 || up(ps[0]) !== "DE" || up(ps[1]) !== "B") throw op + ": operands must be DE,B at line " + s.numline;
    s.lens = [0xed, BARREL[op]]; s.bytes = 2; return s;
  }

  // MUL D,E (bare MUL accepted too).
  if (op === "MUL") {
    if (ps.length === 0 || (ps.length === 2 && up(ps[0]) === "D" && up(ps[1]) === "E")) {
      s.lens = [0xed, 0x30]; s.bytes = 2; return s;
    }
    throw "MUL: operands must be D,E at line " + s.numline;
  }

  if (op === "ADD" && ps.length === 2 && ADD_PAIR[up(ps[0])] !== undefined) {
    const pair = ADD_PAIR[up(ps[0])];
    const src = up(ps[1]);
    if (src === "A") {
      s.lens = [0xed, 0x31 + pair]; s.bytes = 2; return s;
    }
    if (!REGS16.includes(src) && !REGS8.includes(src)) {
      s.lens = [0xed, 0x34 + pair, wordOf(Parser, ps[1]), null]; s.bytes = 4; return s;
    }
  }

  // PUSH nn (big-endian operand, the only big-endian instruction on this CPU).
  if (op === "PUSH" && ps.length === 1) {
    const p = up(ps[0]);
    if (!REGS16.includes(p) && !REGS8.includes(p)) {
      s.lens = [0xed, 0x8a, wordByteOf(Parser, ps[0], 8), wordByteOf(Parser, ps[0], 0)];
      s.bytes = 4; return s;
    }
  }

  if (op === "NEXTREG") {
    if (ps.length !== 2) throw "NEXTREG: two parameters needed at line " + s.numline;
    if (up(ps[0]) === "A") {
      // Read form, cores 3.03+: NEXTREG A,n
      s.lens = [0xed, 0xc7, byteOf(Parser, ps[1])]; s.bytes = 3; return s;
    }
    if (up(ps[1]) === "A") {
      s.lens = [0xed, 0x92, byteOf(Parser, ps[0])]; s.bytes = 3; return s;
    }
    s.lens = [0xed, 0x91, byteOf(Parser, ps[0]), byteOf(Parser, ps[1])]; s.bytes = 4; return s;
  }

  if (op === "JP" && ps.length === 1 && up(ps[0]) === "(C)") {
    s.lens = [0xed, 0x98]; s.bytes = 2; return s;
  }

  return null;
}
