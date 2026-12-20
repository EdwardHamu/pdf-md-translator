import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

test("OCR output conflicts and retired run flags fail before opening an input PDF", async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ocr-pdf-cli-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, "config.json"), JSON.stringify({ mode: "comic", epub: { enabled: true } }));
  const existing = path.join(cwd, "existing.pdf");
  await writeFile(existing, "untouched");
  for (const [args, expected] of [
    [["run", "book.pdf", "--epub"], /--epub.*--ocr-out/],
    [["run", "book.pdf", "--ocr-out", "book.pdf"], /overwrite source PDF/],
    [["run", "book.pdf", "--ocr-out", "existing.pdf", "--overwrite"], /already exists/],
    [["run", "book.pdf", "--typeset", "--target", "en", "--comic-out", "same.pdf", "--ocr-out", "same.pdf"], /different paths/],
    [["export-ocr-pdf", "package", "--out", "existing.pdf"], /already exists/],
    [["export-ocr-pdf", "package", "--out", "package/source.pdf"], /overwrite source PDF/],
    [["export-ocr-pdf", "package", "--out", "book.epub"], /--out <output.pdf>/],
  ]) {
    await assert.rejects(promisify(execFile)(process.execPath, [cli, ...args], { cwd, timeout: 15000 }), err => {
      assert.match(err.stderr, expected);
      return true;
    });
  }
  assert.equal(await readFile(existing, "utf8"), "untouched");
});
