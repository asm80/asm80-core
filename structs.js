// .struct / .endstruct support (field offset calculator).
//
// A struct reserves no memory. The preprocessor turns every field into an
// absolute `Name.field: EQU offset` constant and the closing directive into
// `Name.size: EQU total`, so the rest of the assembler (all CPUs, modules,
// Symbols panel, debugger) sees only ordinary EQU lines.

import { Parser } from "./expression-parser.js";

/** Valid struct and field identifiers (dots are reserved as separators). */
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Field types with a fixed size in bytes. */
const FIXED_SIZES = {
  ".BYTE": 1, ".DB": 1, "DB": 1, "DEFB": 1,
  ".WORD": 2, ".DW": 2, "DW": 2, "DEFW": 2,
  ".DWORD": 4, ".DD": 4, "DD": 4
};

/** Field types that take a size expression. */
const SIZED = new Set([".DS", ".RES", "DS", "DEFS"]);

/**
 * Tests whether a string is a plain non-negative decimal integer.
 * @param {string} s - Candidate text
 * @returns {boolean} True for e.g. "12"
 */
const isNumeric = (s) => /^\d+$/.test(s);

/**
 * Evaluates a size expression that does not depend on any symbol.
 * @param {string} expr - Expression text
 * @returns {number|null} Integer value, or null when the expression needs symbols
 */
const foldConstant = (expr) => {
  try {
    const v = Parser.evaluate(expr, {});
    return Number.isInteger(v) ? v : null;
  } catch (e) {
    return null;
  }
};

/**
 * Wraps an expression in parentheses unless it is a number or a single symbol.
 * @param {string} expr - Expression text
 * @returns {string} Safe-to-concatenate expression
 */
const wrap = (expr) => (/^[A-Za-z0-9_.]+$/.test(expr) ? expr : `(${expr})`);

/**
 * Parses one line inside a struct body.
 * @param {string} text - Source line
 * @returns {{name: string, kind: "fixed"|"sized"|"tag", size?: number, expr?: string, tag?: string}|null}
 *   Field description, or null for a blank or comment-only line
 * @throws {{msg: string}} When the line is not a valid field
 */
export const parseStructField = (text) => {
  const code = text.split(";")[0].trim();
  if (!code) return null;
  const m = code.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*|\s+)(\.?[A-Za-z]+)\s*(.*)$/);
  if (!m) {
    throw { kind: "directive", msg: `Invalid struct field '${code}' (expected: name .byte | .word | .dword | .ds size | .tag Struct)` };
  }
  const name = m[1];
  const type = m[2].toUpperCase();
  const rest = m[3].trim();
  if (Object.hasOwn(FIXED_SIZES, type)) {
    if (rest) throw { kind: "directive", msg: `Struct field '${name}': ${m[2]} takes no parameters (use .ds n for arrays)` };
    return { name, kind: "fixed", size: FIXED_SIZES[type] };
  }
  if (SIZED.has(type)) {
    if (!rest) throw { kind: "directive", msg: `Struct field '${name}': ${m[2]} needs a size` };
    if (rest.includes(",")) throw { kind: "directive", msg: `Struct field '${name}': ${m[2]} takes a single size expression` };
    return { name, kind: "sized", expr: rest };
  }
  if (type === ".TAG") {
    if (!IDENT.test(rest)) throw { kind: "directive", msg: `Struct field '${name}': .tag needs a struct name` };
    return { name, kind: "tag", tag: rest };
  }
  throw { msg: `Invalid struct field '${code}': unknown type '${m[2]}' (use .byte, .word, .dword, .ds or .tag)` };
};

/**
 * Starts collecting a struct body.
 * @param {string} name - Struct name as written in the source
 * @returns {{name: string, offset: string, members: string[], seen: Set<string>}} Open struct
 * @throws {{msg: string}} When the name is not a valid identifier
 */
export const startStruct = (name) => {
  if (!name || !IDENT.test(name)) {
    throw { kind: "directive", msg: `Invalid struct name '${name || ""}'` };
  }
  return { name, offset: "0", members: [], seen: new Set() };
};

/**
 * Adds a field to an open struct and returns the EQU lines that define it.
 * @param {Object} st - Open struct from startStruct()
 * @param {Object} field - Result of parseStructField()
 * @param {Object<string, {name: string, members: string[]}>} structs - Registry of closed structs
 * @param {string} comment - Text appended to each emitted line as a remark
 * @returns {string[]} Source lines (one per constant)
 * @throws {{msg: string}} For duplicate fields, the reserved name `size` or an unknown `.tag`
 */
export const addStructField = (st, field, structs, comment) => {
  const key = field.name.toUpperCase();
  if (key === "SIZE") throw { kind: "directive", msg: `Field name 'size' is reserved in struct ${st.name}` };
  if (st.seen.has(key)) throw { kind: "directive", msg: `Duplicate field '${field.name}' in struct ${st.name}` };
  st.seen.add(key);

  const full = `${st.name}.${field.name}`;
  const lines = [` ${full}: EQU ${st.offset} ;${comment}`];
  st.members.push(field.name);

  let size;
  if (field.kind === "fixed") {
    size = String(field.size);
  } else if (field.kind === "sized") {
    const folded = foldConstant(field.expr);
    if (folded !== null && folded < 0) throw { kind: "directive", msg: `Struct field '${field.name}': size must not be negative` };
    size = folded !== null ? String(folded) : field.expr;
  } else {
    const inner = structs[field.tag.toUpperCase()];
    if (!inner) throw { kind: "directive", msg: `Unknown struct '${field.tag}' in .tag (define it before use)` };
    size = `${inner.name}.size`;
    for (const member of inner.members) {
      lines.push(` ${full}.${member}: EQU ${full}+${inner.name}.${member} ;${comment}`);
      st.members.push(`${field.name}.${member}`);
    }
  }

  st.offset = isNumeric(st.offset) && isNumeric(size)
    ? String(Number(st.offset) + Number(size))
    : `${full}+${wrap(size)}`;
  return lines;
};

/**
 * Closes a struct: registers it and returns the line defining `Name.size`.
 * @param {Object} st - Open struct from startStruct()
 * @param {Object<string, {name: string, members: string[]}>} structs - Registry of closed structs
 * @returns {string[]} Source lines (one)
 */
export const finishStruct = (st, structs) => {
  structs[st.name.toUpperCase()] = { name: st.name, members: st.members };
  return [` ${st.name}.size: EQU ${st.offset} ;.endstruct`];
};
