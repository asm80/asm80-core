import { Z80 } from "./z80.js";
import { rangeError } from "../errkind.js";

// ZX Spectrum Next Z80N: Z80 plus 29 ED-prefixed extension opcodes.
// Encodings: https://wiki.specnext.com/index.php/Extended_Z80_instruction_set
//
// Metadata table — all -1 (the extensions are special cases in parseOpcode, not table
// dispatch). Used only by external tooling (Monaco autocomplete).
const NONE = new Array(14).fill(-1);
const z80nExtensions = Object.fromEntries(
  ["SWAPNIB", "MIRROR", "TEST", "BSLA", "BSRA", "BSRL", "BSRF", "BRLC", "MUL", "OUTINB", "NEXTREG",
    "PIXELDN", "PIXELAD", "SETAE", "LDIX", "LDWS", "LDDX", "LDIRX", "LDPIRX", "LDDRX"].map((m) => [m, NONE])
);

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

function parseOpcode(s, vars, Parser, opts) {
  const op = s.opcode;
  const ps = s.params || [];

  if (NOOPS[op] !== undefined && ps.length === 0) {
    s.lens = [0xed, NOOPS[op]]; s.bytes = 2; return s;
  }

  // SWAPNIB / MIRROR, optional explicit accumulator operand.
  if ((op === "SWAPNIB" || op === "MIRROR") && (ps.length === 0 || (ps.length === 1 && up(ps[0]) === "A"))) {
    s.lens = [0xed, op === "SWAPNIB" ? 0x23 : 0x24]; s.bytes = 2; return s;
  }

  if (op === "TEST" && ps.length === 1) {
    s.lens = [0xed, 0x27, byteOf(Parser, ps[0])]; s.bytes = 3; return s;
  }

  if (BARREL[op] !== undefined) {
    if (ps.length !== 2 || up(ps[0]) !== "DE" || up(ps[1]) !== "B") throw op + ": operands must be DE,B";
    s.lens = [0xed, BARREL[op]]; s.bytes = 2; return s;
  }

  // MUL D,E (bare MUL accepted too).
  if (op === "MUL" && (ps.length === 0 || (ps.length === 2 && up(ps[0]) === "D" && up(ps[1]) === "E"))) {
    s.lens = [0xed, 0x30]; s.bytes = 2; return s;
  }
  if (op === "MUL") throw "MUL: operands must be D,E";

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

  // PUSH nn (big-endian operand, the only one on this CPU).
  if (op === "PUSH" && ps.length === 1) {
    const p = up(ps[0]);
    if (!REGS16.includes(p) && !REGS8.includes(p)) {
      s.lens = [0xed, 0x8a, wordByteOf(Parser, ps[0], 8), wordByteOf(Parser, ps[0], 0)];
      s.bytes = 4; return s;
    }
  }

  if (op === "NEXTREG" && ps.length === 2) {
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

  if (z80nExtensions[op] !== undefined) throw op + ": invalid operands";

  return Z80.parseOpcode(s, vars, Parser, opts);
}

export const Z80N = {
  ...Z80,
  cpu: "z80n",
  ext: "z80n",
  set: { ...Z80.set, ...z80nExtensions },
  parseOpcode,
};
