/**
 * Error classification shared by the whole assembler.
 *
 * Errors thrown by the assembler are plain objects `{ msg, s, kind? }`.
 * `kind` is an optional coarse category (one of `ERROR_KINDS`) set at the
 * throw site, so consumers (for example usage analytics in the IDE) never have
 * to inspect message text. Errors without a `kind` are still valid; consumers
 * should treat them as "other".
 */

/**
 * Allowed values of the `kind` field of an assembler error.
 *  - `syntax`    unknown instruction, bad operand, invalid expression
 *  - `undefined` undefined symbol or unresolved external
 *  - `redefined` label, macro or symbol defined twice
 *  - `range`     value or branch distance out of range
 *  - `directive` wrong use of a directive (.if, .macro, .struct, .segment, .assert, ...)
 *  - `include`   include / incbin file or block not found
 *  - `link`      linker and relocation errors
 *  - `cpu`       the CPU cannot be determined
 * @type {readonly string[]}
 */
export const ERROR_KINDS = Object.freeze(["syntax", "undefined", "redefined", "range", "directive", "include", "link", "cpu"]);

/**
 * Returns the `kind` of a thrown value as a spreadable object fragment, so an
 * error without a kind gets no `kind` property at all (keeps old shapes intact).
 * @param {*} e - Thrown value (object with `kind`, string, Error, ...)
 * @param {string} [stringKind] - Kind to use when `e` is a plain string (CPU modules throw strings from their operand parsers).
 * @returns {{ kind: string } | {}} `{ kind }` or an empty object.
 */
export const errKind = (e, stringKind) => {
  if (e && typeof e === "object" && ERROR_KINDS.includes(e.kind)) return { kind: e.kind };
  if (typeof e === "string" && stringKind) return { kind: stringKind };
  return {};
};

/**
 * Creates a range error thrown by CPU modules (relative jump or index out of
 * reach, operand out of limit). CPU modules used to throw plain strings, so the
 * object stringifies to its message (`String(e)`, regex matches in tests and
 * `"" + e` keep working) while also carrying `kind: "range"`.
 * @param {string} msg - Error message.
 * @returns {{ kind: "range", msg: string }} Error object.
 */
export const rangeError = (msg) => {
  const e = { kind: "range", msg };
  Object.defineProperty(e, "toString", { value: () => msg, enumerable: false });
  return e;
};

/**
 * Creates the error thrown by a CPU module when a mnemonic exists only on another
 * chip variant (for example a Z80N instruction on a plain Z80). It behaves like the old
 * plain-string throw (stringifies to its message, `kind: "syntax"`) and carries
 * `unavailable: true`, so `parseLine` can let a user macro of the same name win
 * instead of failing the whole line.
 * @param {string} msg - Error message.
 * @returns {{ kind: "syntax", msg: string, unavailable: true }} Error object.
 */
export const unavailableError = (msg) => {
  const e = { kind: "syntax", msg, unavailable: true };
  Object.defineProperty(e, "toString", { value: () => msg, enumerable: false });
  return e;
};
