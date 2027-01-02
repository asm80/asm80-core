/**
 * Verification of the flat binary image against a reference file (.verify).
 * The image follows the IDE's raw binary export: both range boundaries are
 * inclusive, gaps are filled with zero, and later bytes overwrite earlier ones.
 */
import { Parser } from "../expression-parser.js";
import { errKind } from "../errkind.js";

/** Clone-safe source location of a diagnostic. */
export const verifyLocation = (op) => {
  const wline = { numline: op?.numline ?? 1 };
  if (op?.includedFile) {
    wline.includedFile = op.includedFile;
    wline.includedFileAtLine = op.includedFileAtLine;
  }
  return wline;
};

/** Computes the SHA-1 digest of a byte array without host-specific APIs. */
export const sha1 = (bytes) => {
  const length = bytes.length;
  const padded = new Uint8Array((((length + 8) >> 6) + 1) * 64);
  padded.set(bytes);
  padded[length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(length / 0x20000000));
  view.setUint32(padded.length - 4, (length * 8) >>> 0);
  const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
  const w = new Uint32Array(80);
  const rotl = (x, n) => ((x << n) | (x >>> (32 - n))) >>> 0;
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 80; i++) w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    let [a, b, c, d, e] = h;
    for (let i = 0; i < 80; i++) {
      let f, k;
      if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const t = (rotl(a, 5) + f + e + k + w[i]) >>> 0;
      e = d; d = c; c = rotl(b, 30); b = a; a = t;
    }
    const next = [a, b, c, d, e];
    for (let i = 0; i < 5; i++) h[i] = (h[i] + next[i]) >>> 0;
  }
  return h.map((x) => x.toString(16).padStart(8, "0")).join("");
};

/** Parses a .verify directive and evaluates its reference-file offset. */
export const prepareVerify = (op, vars) => {
  const params = (op.params || []).map((p) => String(p).trim());
  const fail = (msg, kind = "directive", extra = {}) => {
    throw { kind, msg, s: op, ...extra };
  };
  const usage = 'Usage: .verify "file" [, offset] [, strict]';
  if (!params.length || !params[0] || params.length > 3) fail(usage, "syntax");
  const raw = params[0];
  let file = raw;
  if (raw[0] === '"' || raw[0] === "'") {
    if (raw.length < 2 || raw[raw.length - 1] !== raw[0]) fail(usage, "syntax");
    file = raw.slice(1, -1);
  }
  if (!file) fail(usage, "syntax");
  let strict = false;
  let offsetExpr = null;
  for (let i = 1; i < params.length; i++) {
    const p = params[i];
    if (/^strict$/i.test(p)) {
      if (strict || i !== params.length - 1) fail(usage, "syntax");
      strict = true;
    } else {
      if (offsetExpr !== null || !p) fail(usage, "syntax");
      offsetExpr = p;
    }
  }
  let offset = 0;
  if (offsetExpr !== null) {
    try {
      offset = Parser.evaluate(offsetExpr, vars);
    } catch (e) {
      throw { ...errKind(e, "syntax"), msg: e?.msg || String(e), s: op };
    }
    if (!Number.isInteger(offset) || offset < 0) {
      fail(".VERIFY offset must be a non-negative integer", "range");
    }
  }
  return { file, offset, strict, wline: verifyLocation(op) };
};

/** Source information stored for a generated output line. */
export const verifySource = (ln) => ({
  line: String(ln.line ?? "").trim().slice(0, 200),
  ...verifyLocation(ln),
});

/** Builds the same flat bytes as the IDE raw binary export. */
export const buildBinaryImage = (dump, ranges = {}) => {
  let minAddr = Infinity, maxAddr = -Infinity;
  const emitted = (op) => op.addr !== undefined && op.lens?.length && !op.ifskip;
  for (const op of dump) {
    if (emitted(op)) {
      minAddr = Math.min(minAddr, op.addr);
      maxAddr = Math.max(maxAddr, op.addr + op.lens.length - 1);
    }
  }
  const from = (ranges.BINFROM ?? null) ?? (minAddr === Infinity ? null : minAddr);
  const to = (ranges.BINTO ?? null) ?? (maxAddr === -Infinity ? null : maxAddr);
  if (from === null || to === null || !(to >= from)) {
    return { start: from ?? 0, bytes: new Uint8Array(0), owners: [] };
  }
  let bytes;
  try {
    bytes = new Uint8Array(to - from + 1);
  } catch (e) {
    throw { kind: "range", msg: "verify: cannot build binary image for the selected range" };
  }
  const owners = new Array(bytes.length).fill(null);
  for (const op of dump) {
    if (!emitted(op)) continue;
    const owner = { source: op.verifySource ?? op, start: op.addr - from, length: op.lens.length };
    for (let i = 0; i < op.lens.length; i++) {
      const addr = op.addr + i;
      if (addr >= from && addr <= to) {
        const index = addr - from;
        bytes[index] = op.lens[i];
        owners[index] = owner;
      }
    }
  }
  return { start: from, bytes, owners };
};

const hex = (n, width = 2) => Number(n).toString(16).toUpperCase().padStart(width, "0");

/** Reads one reference file and decodes it like .incbin. */
const readReference = async (check, fileSystem) => {
  let data;
  try {
    data = await fileSystem.readFile(check.file, true);
  } catch (e) {
    throw { kind: "include", msg: `Cannot read file "${check.file}" for verify`, s: check.wline };
  }
  if (data == null || data === "") {
    throw { kind: "include", msg: `Cannot find file "${check.file}" for verify (or the file is empty)`, s: check.wline };
  }
  let bytes;
  if (ArrayBuffer.isView(data) || Array.isArray(data)) {
    bytes = Uint8Array.from(data);
  } else if (typeof data === "string") {
    const decoded = [];
    for (let i = 0; i < data.length; i++) {
      const cd = data.charCodeAt(i);
      if (cd > 255) decoded.push(cd >> 8);
      decoded.push(cd & 255);
    }
    bytes = Uint8Array.from(decoded);
  } else {
    throw { kind: "include", msg: `Cannot read file "${check.file}" for verify`, s: check.wline };
  }
  if (check.offset > bytes.length) {
    throw { kind: "range", msg: `.VERIFY offset ${check.offset} is beyond the end of "${check.file}" (${bytes.length} bytes)`, s: check.wline };
  }
  return bytes.subarray(check.offset);
};

/**
 * Runs verification checks and returns messages and errors.
 * @returns {Promise<{messages: Array<object>, errors: Array<object>}>}
 */
export const runVerification = async (checks, image, fileSystem) => {
  const messages = [];
  const errors = [];
  for (const check of checks) {
    try {
      const reference = await readReference(check, fileSystem);
      const actual = image.bytes;
      const common = Math.min(actual.length, reference.length);
      const differences = [];
      for (let i = 0; i < common; i++) {
        if (actual[i] !== reference[i]) differences.push(i);
      }
      if (!differences.length && actual.length === reference.length) {
        messages.push({
          type: "info",
          msg: `verify: identical (${actual.length} bytes, sha1 ${sha1(actual)})`,
          wline: { ...check.wline },
          verify: true,
        });
        continue;
      }

      const diagnostics = [];
      const describe = (index) => {
        const owner = index < actual.length ? image.owners[index] : null;
        const source = owner?.source;
        const address = "$" + hex(image.start + index, 4);
        if (!owner) return { address, detail: "(gap, zero-filled)", location: check.wline };
        if (source?.numline != null) {
          const file = source.includedFile ? `${source.includedFile}, ` : "";
          return {
            address,
            detail: `(${file}line ${source.numline}: ${String(source.line ?? "").trim()})`,
            location: verifyLocation(source),
          };
        }
        return {
          address,
          detail: source?.module ? `(module ${source.module})` : "",
          location: check.wline,
        };
      };

      if (differences.length) {
        const first = differences[0];
        const owner = image.owners[first];
        let begin = owner ? Math.max(0, owner.start) : first;
        let end = owner ? Math.min(common, owner.start + owner.length) : first + 1;
        if (end - begin > 16) {
          begin = first;
          end = Math.min(end, first + 16);
        }
        const sequence = (bytes) => Array.from(bytes.subarray(begin, end), (b) => hex(b)).join(" ");
        let ranges = 0;
        for (let k = 1; k < differences.length; k++) {
          if (k === 1 || differences[k] !== differences[k - 1] + 1) ranges++;
        }
        const d = describe(first);
        diagnostics.push({
          msg: `verify: mismatch at ${d.address}${d.detail ? " " + d.detail : ""}: expected ${sequence(reference)}, got ${sequence(actual)}; ${differences.length - 1} more differing bytes in ${ranges} ranges`,
          wline: { ...d.location },
        });
      }
      if (actual.length !== reference.length) {
        const d = actual.length > reference.length ? describe(common) : null;
        const detail = d ? ` at ${d.address}${d.detail ? " " + d.detail : ""}` : "";
        diagnostics.push({
          msg: `verify: size mismatch${detail}: expected ${reference.length} bytes, got ${actual.length} bytes`,
          wline: { ...(d ? d.location : check.wline) },
        });
      }
      if (check.strict) {
        errors.push({
          kind: "directive",
          msg: diagnostics.map((d) => d.msg).join("; "),
          s: { ...diagnostics[0].wline },
          wline: { ...diagnostics[0].wline },
        });
      } else {
        for (const d of diagnostics) messages.push({ type: "warning", ...d, verify: true });
      }
    } catch (e) {
      const location = { ...check.wline };
      errors.push({
        ...errKind(e, "directive"),
        msg: e?.msg || String(e),
        s: location,
        wline: { ...location },
      });
    }
  }
  return { messages, errors };
};
