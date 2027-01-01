/**
 * Tests for .verify: comparison of assembled and linked images with reference files.
 */
import { createHash } from "node:crypto";
import QUnit from "qunit";
import { asm } from "../asm.js";
import { linkModules } from "../objcode.js";
import { sha1 } from "../utils/verify.js";

QUnit.module(".verify reference binary");

const latin1 = (bytes) => Buffer.from(bytes).toString("latin1");
const hash = (bytes) => createHash("sha1").update(Buffer.from(bytes)).digest("hex");
const identical = (bytes) => `verify: identical (${bytes.length} bytes, sha1 ${hash(bytes)})`;

/** Creates an in-memory filesystem; byte arrays are returned as latin1 strings. */
const makeFs = (files) => {
  const reads = [];
  return {
    reads,
    readFile: async (name, binary) => {
      reads.push({ name, binary });
      if (!(name in files)) return null;
      const value = files[name];
      return Array.isArray(value) ? latin1(value) : value;
    },
  };
};

const assemble = (source, files = { "ref.bin": [0x3e, 0x06, 0xc9] }, opts = {}, name = "main.z80") =>
  asm.compile(Array.isArray(source) ? source.join("\n") : source, makeFs(files), { assembler: "z80", ...opts }, name);

const capture = async (promise) => {
  try {
    await promise;
    return null;
  } catch (e) {
    return e;
  }
};

const flat = (dump) => {
  // Used only for contiguous linked images whose address range may contain gaps.
  const entries = dump.filter((d) => d.lens?.length);
  if (!entries.length) return [];
  const start = Math.min(...entries.map((d) => d.addr));
  const end = Math.max(...entries.map((d) => d.addr + d.lens.length));
  const bytes = new Array(end - start).fill(0);
  for (const d of entries) d.lens.forEach((b, i) => { bytes[d.addr + i - start] = b; });
  return bytes;
};

QUnit.test("matching program reports identical and the SHA-1 without emitting extra code", async (assert) => {
  const fs = makeFs({ "ref.bin": [0x3e, 0x06, 0xc9] });
  const r = await asm.compile(['ORG 8000H', "LD A,6", "RET", '.verify "ref.bin"'].join("\n"), fs, { assembler: "z80" });
  assert.deepEqual(r.messages, [{
    type: "info",
    msg: 'verify: identical (3 bytes, sha1 ' + hash([0x3e, 0x06, 0xc9]) + ')',
    wline: { numline: 4 },
    verify: true,
  }]);
  assert.deepEqual(flat(r.dump), [0x3e, 0x06, 0xc9]);
  assert.deepEqual(fs.reads, [{ name: "ref.bin", binary: true }]);
  assert.deepEqual(structuredClone(r.messages), r.messages);
});

QUnit.test("the directive is evaluated after pass 2 and preserves message order", async (assert) => {
  const r = await assemble([
    '.verify "ref.bin"',
    "ORG 8000H",
    '.print "before"',
    "LD A,VALUE",
    "RET",
    "VALUE: EQU 6",
  ]);
  assert.deepEqual(r.messages.map((m) => m.msg), ["before", identical([0x3e, 0x06, 0xc9])]);
});

QUnit.test("mismatch reports the first differing address, source line and byte sequences", async (assert) => {
  const r = await assemble([
    "ORG 8000H",
    "NOP",
    "LD A,5",
    "RET",
    ".db 1,2",
    '.verify "ref.bin"',
  ], { "ref.bin": [0x00, 0x3e, 0x06, 0xc9, 0x09, 0x08] });
  assert.deepEqual(r.messages, [{
    type: "warning",
    msg: "verify: mismatch at $8002 (line 3: LD A,5): expected 3E 06, got 3E 05; 2 more differing bytes in 1 ranges",
    wline: { numline: 3 },
    verify: true,
  }]);
});

QUnit.test("separate differing ranges are counted", async (assert) => {
  const r = await assemble(["ORG 1000H", ".db 1,0,0,0,5", '.verify "ref.bin"'], { "ref.bin": [2,0,3,0,6] });
  assert.true(r.messages[0].msg.endsWith("2 more differing bytes in 2 ranges"), r.messages[0].msg);
});

QUnit.test("long data diagnostics show a limited window", async (assert) => {
  const data = new Array(40).fill(1);
  const ref = data.slice();
  ref[20] = 9;
  const r = await assemble(["ORG 1000H", ".db " + data.join(","), '.verify "ref.bin"'], { "ref.bin": ref });
  assert.equal(r.messages[0].type, "warning");
  assert.true(r.messages[0].msg.startsWith("verify: mismatch at $1014"));
  assert.true(r.messages[0].msg.includes("expected 09 01 01"));
  const expected = r.messages[0].msg.match(/expected (.*), got/)[1];
  assert.equal(expected.split(" ").length, 16);
});

QUnit.test("size mismatches report both lengths", async (assert) => {
  const shorter = await assemble(["ORG 8000H", "LD A,6", '.verify "ref.bin"']);
  assert.deepEqual(shorter.messages.map((m) => [m.type, m.msg]), [
    ["warning", "verify: size mismatch: expected 3 bytes, got 2 bytes"],
  ]);
  assert.equal(shorter.messages[0].wline.numline, 3);

  const longer = await assemble(["ORG 8000H", "LD A,6", "RET", "NOP", '.verify "ref.bin"']);
  assert.equal(longer.messages[0].msg, "verify: size mismatch at $8003 (line 4: NOP): expected 3 bytes, got 4 bytes");
  assert.equal(longer.messages[0].wline.numline, 4);

  const both = await assemble(["ORG 8000H", "LD A,5", '.verify "ref.bin"']);
  assert.equal(both.messages.length, 2);
  assert.true(both.messages[0].msg.startsWith("verify: mismatch at $8001"));
  assert.true(both.messages[1].msg.startsWith("verify: size mismatch"));
});

QUnit.test("offset skips a leading part of the reference and accepts forward symbols", async (assert) => {
  for (const offset of ["2", "$02", "1+1", "HDR"]) {
    const r = await assemble([
      "ORG 8000H",
      "LD A,6",
      "RET",
      `.verify "ref.bin", ${offset}, strict`,
      "HDR: EQU 2",
    ], { "ref.bin": [0xaa, 0xbb, 0x3e, 0x06, 0xc9] });
    assert.equal(r.messages[0].msg, identical([0x3e, 0x06, 0xc9]), offset);
  }
});

QUnit.test("invalid offsets and malformed directives fail", async (assert) => {
  const cases = [
    [".verify", /Usage/],
    ['.verify ""', /Usage/],
    ['.verify "ref.bin", -1', /non-negative integer/],
    ['.verify "ref.bin", 4', /beyond the end/],
    ['.verify "ref.bin", 0, 1', /Usage/],
    ['.verify "ref.bin", strict, strict', /Usage/],
    ['.verify "ref.bin", strict, 0', /Usage/],
    ['.verify "ref.bin", 0, 1, 2', /Usage/],
    ['.verify "ref.bin", unknown_symbol', /unknown_symbol/i],
  ];
  for (const [directive, pattern] of cases) {
    const e = await capture(assemble(["NOP", directive]));
    assert.ok(e?.error, directive + " fails");
    assert.true(pattern.test(e?.error?.msg ?? ""), directive + ": " + e?.error?.msg);
  }
});

QUnit.test("strict mismatch fails at the line that produced the byte", async (assert) => {
  const e = await capture(assemble(['.print "start"', "ORG 8000H", "LD A,5", "RET", '.verify "ref.bin", STRICT']));
  assert.ok(e?.error);
  assert.equal(e.error.kind, "directive");
  assert.equal(e.error.wline.numline, 3);
  assert.true(e.error.msg.includes("expected 3E 06, got 3E 05"));
  assert.equal(e.messages[0].msg, "start");

  const size = await capture(assemble(["ORG 8000H", "LD A,6", '.verify "ref.bin", strict']));
  assert.equal(size.error.kind, "directive");
  assert.true(size.error.msg.includes("size mismatch"));

  const ok = await assemble(["ORG 8000H", "LD A,6", "RET", '.verify "ref.bin", strict']);
  assert.equal(ok.messages[0].type, "info");
});

QUnit.test("relaxed mode returns warnings and collects strict errors", async (assert) => {
  const r = await assemble(["ORG 8000H", "LD A,5", "RET", '.verify "ref.bin"'], undefined, { relaxed: true });
  assert.equal(r.messages[0].type, "warning");
  assert.equal(r.messages[0].wline.numline, 2);

  const e = await capture(assemble([
    "ORG 8000H",
    "LD A,5",
    "RET",
    '.verify "other.bin"',
    '.verify "ref.bin", strict',
    '.verify "missing.bin", strict',
  ], { "ref.bin": [0x3e, 0x06, 0xc9], "other.bin": [0x3e, 0x05, 0xc9] }, { relaxed: true }));
  assert.equal(e.errors.length, 2);
  assert.equal(e.errors[0].wline.numline, 2);
  assert.equal(e.errors[1].wline.numline, 6);
  assert.equal(e.messages[0].msg, identical([0x3e, 0x05, 0xc9]));

  const fs = makeFs({ "ref.bin": [1] });
  const bad = await capture(asm.compile('badinstr\n.verify "ref.bin"', fs, { assembler: "z80", relaxed: true }));
  assert.ok(bad?.errors?.length);
  assert.equal(fs.reads.length, 0, "an assembly error suppresses the comparison");
});

QUnit.test("included files carry their own file and line", async (assert) => {
  const r = await assemble(["ORG 8000H", "NOP", '.include "sub.inc"'], {
    "sub.inc": 'LD A,5\n.verify "ref.bin"\n',
    "ref.bin": [0, 0x3e, 6, 0xc9],
  }, { relaxed: true });
  assert.equal(r.messages[0].msg, "verify: mismatch at $8002 (sub.inc, line 1: LD A,5): expected 3E 06, got 3E 05; 0 more differing bytes in 0 ranges");
  assert.deepEqual(r.messages[0].wline, { numline: 1, includedFile: "sub.inc", includedFileAtLine: 3 });
});

QUnit.test("multiple checks and quoted filenames are supported", async (assert) => {
  const r = await assemble(["ORG 100H", ".db 1,2", ".verify 'a,b;c.bin' ; comment", ".verify b.com"], {
    "a,b;c.bin": [1, 2],
    "b.com": [1, 2],
  });
  assert.deepEqual(r.messages.map((m) => m.msg), [identical([1, 2]), identical([1, 2])]);
});

QUnit.test("binary data is read as raw bytes in every supported representation", async (assert) => {
  const bytes = [0, 1, 0x7f, 0x80, 0xc3, 0xa9, 0xff];
  const source = ['ORG 100H', ".db " + bytes.join(","), '.verify "ref.bin", strict'].join("\n");
  for (const data of [latin1(bytes), Buffer.from(bytes), new Uint8Array(bytes), bytes]) {
    const r = await asm.compile(source, { readFile: async () => data }, { assembler: "z80" });
    assert.equal(r.messages[0].msg, identical(bytes));
  }
});

QUnit.test("missing or unreadable reference files fail the build", async (assert) => {
  const missing = await capture(assemble(["NOP", '.verify "missing.bin"']));
  assert.equal(missing.error.kind, "include");
  assert.equal(missing.error.wline.numline, 2);
  assert.true(missing.error.msg.includes('Cannot find file "missing.bin"'));

  const unreadable = await capture(asm.compile('NOP\n.verify "ref.bin"', {
    readFile: async () => { throw new Error("denied"); },
  }, { assembler: "z80" }));
  assert.equal(unreadable.error.kind, "include");
  assert.equal(unreadable.error.msg, 'Cannot read file "ref.bin" for verify');
});

QUnit.test("gaps are zero-filled and later overlapping bytes win", async (assert) => {
  const program = ["ORG 8000H", ".db 1", "ORG 8003H", ".db 2", "ORG 8000H"];
  const same = await assemble(["ORG 8003H", ".db 2", "ORG 8000H", ".db 1", "ORG 8003H", ".db 3", '.verify "ref.bin"'], {
    "ref.bin": [1, 0, 0, 3],
  });
  assert.equal(same.messages[0].msg, identical([1, 0, 0, 3]));
  const gap = await assemble([...program, '.verify "ref.bin"'], { "ref.bin": [1, 9, 0, 2] });
  assert.equal(gap.messages[0].msg, "verify: mismatch at $8001 (gap, zero-filled): expected 09, got 00; 0 more differing bytes in 0 ranges");
  assert.equal(gap.messages[0].wline.numline, 6);
});

QUnit.test(".binfrom and .binto select inclusive boundaries", async (assert) => {
  const source = ["ORG 8000H", ".db 10,20,30,40", ".binfrom 8001H", ".binto 8004H"];
  const r = await assemble([...source, '.verify "ref.bin"'], { "ref.bin": [20, 30, 40, 0] });
  assert.equal(r.messages[0].msg, identical([20, 30, 40, 0]));

  const middle = await assemble(["ORG 8000H", "LD HL,0x1234", ".binfrom 8001H", ".binto 8002H", '.verify "ref.bin"'], {
    "ref.bin": [0x35, 0x12],
  });
  assert.equal(middle.messages[0].msg, "verify: mismatch at $8001 (line 2: LD HL,0x1234): expected 35 12, got 34 12; 0 more differing bytes in 0 ranges");

  const end = await assemble([".binto 8001H", "ORG 8000H", ".db 1,2,3", '.verify "ref.bin"'], { "ref.bin": [1, 2] });
  assert.equal(end.messages[0].type, "info");
});

QUnit.test("false conditionals are skipped and labels remain usable", async (assert) => {
  const r = await assemble([
    "ORG 8000H",
    ".if 0",
    '.verify "missing.bin"',
    ".db 99",
    ".endif",
    "verify: NOP",
    '.verify "ref.bin"',
  ], { "ref.bin": [0] });
  assert.deepEqual(r.messages.map((m) => m.msg), [identical([0])]);
  assert.equal(r.vars.VERIFY, 0x8000);
});

QUnit.test("macros can emit and verify reference comparisons", async (assert) => {
  const r = await assemble([
    "ORG 8000H",
    "M: .macro",
    " LD A,6",
    " RET",
    ' .verify "ref.bin", strict',
    " .endm",
    " M",
  ]);
  assert.deepEqual(r.messages.map((m) => m.msg), [identical([0x3e, 0x06, 0xc9])]);

  const bad = await assemble([
    "ORG 8000H",
    "M: .macro",
    " LD A,5",
    " RET",
    ' .verify "ref.bin"',
    " .endm",
    " M",
  ], undefined, { relaxed: true });
  assert.equal(bad.messages[0].type, "warning");
  assert.equal(bad.messages[0].msg, "verify: mismatch at $8001 (line 3: LD A,5): expected 3E 06, got 3E 05; 0 more differing bytes in 0 ranges");
});

QUnit.test("verification can be disabled and is inert without readFile", async (assert) => {
  const fs = makeFs({});
  const r = await asm.compile('NOP\n.verify "missing.bin", strict', fs, { assembler: "z80", skipVerify: true });
  assert.deepEqual(r.messages, []);
  assert.equal(fs.reads.length, 0);
  // compile() copies fs.readFile, so provide the property without a reader.
  const inert = await asm.compile('NOP\n.verify "missing.bin", strict', { readFile: undefined }, { assembler: "z80" });
  assert.deepEqual(inert.messages, []);
});

QUnit.test("the same directive works for another CPU", async (assert) => {
  const r = await assemble([".org $1000", "LDA #$41", "RTS", '.verify "ref.bin"'], { "ref.bin": [0xa9, 0x41, 0x60] }, { assembler: "c6502" });
  assert.equal(r.messages[0].msg, identical([0xa9, 0x41, 0x60]));
});

QUnit.test("SHA-1 matches the standard test vectors and Node at block boundaries", async (assert) => {
  assert.equal(sha1(new Uint8Array(0)), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
  assert.equal(sha1(Buffer.from("abc")), "a9993e364706816aba3e25717850c26c9cd0d89d");
  for (const length of [1, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 1000]) {
    const bytes = Uint8Array.from({ length }, (_, i) => (i * 37) & 255);
    assert.equal(sha1(bytes), hash(bytes), "length " + length);
  }
});

const moduleSource = (check = '.verify "ref.bin"') => [
  ".pragma module",
  check,
  ".cseg",
  "start: ld a,5",
  " jp start",
  ".dseg",
  " .db 128,255",
].join("\n");

const secondSource = [
  ".pragma module",
  ".cseg",
  " .include \"second.inc\"",
].join("\n");

/** Builds a serialized two-module link environment. */
const linkEnv = async ({ check, secondOptions = { includeVerifySources: true }, reference } = {}) => {
  const a = await assemble(moduleSource(check), { "ref.bin": [1] }, {}, "main.z80");
  const b = await assemble(secondSource, { "second.inc": "ld b,7\nret\n" }, secondOptions, "second.z80");
  const recipe = { segments: { CSEG: "0x8000", DSEG: "0x8010" }, modules: ["main.obj80", "second.obj80"], library: [] };
  const files = {
    "main.obj80": JSON.stringify(a.obj),
    "second.obj80": JSON.stringify(b.obj),
  };
  if (reference) files["ref.bin"] = reference;
  return { a, b, recipe, files, fs: makeFs(files) };
};

// CSEG: LD A,5 (2 bytes), JP $8000 (3 bytes), LD B,7 (2 bytes), RET => 8 bytes.
// DSEG starts at $8010, leaving 8 zero bytes in between.
const LINKED = [0x3e, 5, 0xc3, 0x00, 0x80, 0x06, 7, 0xc9, 0, 0, 0, 0, 0, 0, 0, 0, 0x80, 0xff];

QUnit.test("modules defer verification until the linked image is relocated", async (assert) => {
  const env = await linkEnv({ reference: LINKED });
  assert.deepEqual(env.a.messages, []);
  assert.equal(env.fs.reads.length, 0);
  const r = await asm.link(env.recipe, env.fs);
  assert.deepEqual(flat(r.dump), LINKED);
  assert.deepEqual(r.messages, [{
    type: "info",
    msg: identical(LINKED),
    wline: { numline: 2, includedFile: "main.z80" },
    verify: true,
  }]);
  assert.equal(r.verification, undefined);
  assert.true(env.fs.reads.some((x) => x.name === "ref.bin" && x.binary === true));

  const plain = await assemble(".pragma module\n.cseg\n nop");
  assert.equal(plain.obj.verify, undefined);
  assert.equal(plain.obj.verifyMap, undefined);
  const linked = linkModules({ segments: { CSEG: "0x8000" } }, [plain.obj], []);
  assert.equal(await asm.verifyLinked(linked, env.fs), linked);
  assert.equal(linked.messages, undefined);
});

QUnit.test("linked mismatches point to modules, includes and gaps", async (assert) => {
  const check = async (index, options = {}) => {
    const ref = LINKED.slice();
    ref[index] ^= 1;
    const env = await linkEnv({ reference: ref, ...options });
    return (await asm.link(env.recipe, env.fs)).messages[0];
  };
  const first = await check(3);
  assert.equal(first.wline.includedFile, "main.z80");
  assert.equal(first.wline.numline, 5);
  assert.true(first.msg.includes("$8003 (main.z80, line 5: jp start): expected C3 01 80, got C3 00 80"), first.msg);

  const second = await check(6);
  assert.equal(second.wline.includedFile, "second.inc");
  assert.equal(second.wline.numline, 1);

  const data = await check(17);
  assert.equal(data.wline.includedFile, "main.z80");
  assert.equal(data.wline.numline, 7);

  const gap = await check(8);
  assert.true(gap.msg.includes("$8008 (gap, zero-filled)"));

  const unknown = await check(6, { secondOptions: {} });
  assert.true(unknown.msg.includes("(module second.z80)"), unknown.msg);
  assert.equal(unknown.wline.includedFile, "main.z80");
  assert.equal(unknown.wline.numline, 2);
});

QUnit.test("linked strict verification fails and respects binary ranges", async (assert) => {
  const env = await linkEnv({ check: '.verify "ref.bin", 1, strict\n.binfrom 8010H\n.binto 8011H', reference: [0xff, 0x80, 0xff] });
  const ok = await asm.link(env.recipe, env.fs);
  assert.equal(ok.messages[0].msg, identical([0x80, 0xff]));

  env.files["ref.bin"] = [0xff, 0x80, 0xfe];
  const e = await capture(asm.link(env.recipe, makeFs(env.files)));
  assert.equal(e.kind, "directive");
  assert.equal(e.wline.includedFile, "main.z80");
  assert.equal(e.wline.numline, 9);
});
