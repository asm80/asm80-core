import { execSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import QUnit from "qunit";

QUnit.test("the npm package can load the assembler", async (assert) => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const [pkg] = JSON.parse(execSync("npm pack --dry-run --json --ignore-scripts", {
    cwd: root, encoding: "utf8"
  }));

  // Import from an isolated copy so the checkout cannot supply missing modules.
  const dir = mkdtempSync(join(tmpdir(), "asm80-pack-"));
  try {
    for (const { path } of pkg.files) {
      const dest = join(dir, path);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join(root, path), dest);
    }
    const asm = await import(pathToFileURL(join(dir, "asm.js")).href);
    assert.strictEqual(typeof asm.compile, "function");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
