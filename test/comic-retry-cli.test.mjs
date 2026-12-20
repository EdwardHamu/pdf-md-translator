import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

// Exercise real argv/config resolution, replacing only the converter (no model or PDF needed).
function convertGenericPackageToMarkdown(packageDir, options) {
  const { mode, force, retryPages, backend, targetLang, coordinateLevel, maxEdge, jsonRecovery } = options;
  options.onProgress({ event: "success", batchStart: 1, totalPages: 1, completedPages: 1,
    convertedCount: 1, failedCount: 0, totalPending: 1,
    stats: { jsonRepairs: 2, jsonRetries: 1, jsonSplits: 3, reviewFallback: true } });
  return { packageDir, mode, force, retryPages, backend, targetLang, coordinateLevel, maxEdge, jsonRecovery, convertedCount: 1 };
}
const stub = `export ${convertGenericPackageToMarkdown}; export function exportMarkdownFromPackage() { throw Error('unexpected export'); }`;
const loader = `export function load(url, context, next) {
  if (url.endsWith('/agent-translator.mjs')) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(stub)} };
  return next(url, context);
}`;
const run = (cwd, ...args) => promisify(execFile)(process.execPath, [
  `--experimental-loader=data:text/javascript,${encodeURIComponent(loader)}`, cli, ...args,
], { cwd, timeout: 15000 });

async function project(t) {
  const cwd = await mkdtemp(path.join(tmpdir(), "comic-retry-cli-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, "config.json"), JSON.stringify({
    mode: "document", pages: "42", backend: "agy", force: true, overwrite: true, targetLang: "中文",
    comic: { maxEdge: 3072 }, jsonRecovery: { retries: 0, modelRepair: true, reviewFallback: true },
  }));
  return cwd;
}

test("retry ignores configured force and render pages, applies comic defaults, and leaves export to the user", async t => {
  const { stdout, stderr } = await run(await project(t), "retry", "package");
  assert.deepEqual(JSON.parse(stdout), {
    packageDir: "package", mode: "comic", retryPages: "failed", force: false, backend: "agy", targetLang: "中文",
    coordinateLevel: "word", maxEdge: 3072, jsonRecovery: { retries: 0, modelRepair: true, reviewFallback: true }, convertedCount: 1,
  });
  assert.match(stderr, /export-ocr-pdf.*run/);
  assert.match(stderr, /JSON 修复 2，重试 1，拆分 3，复核回退 1/);
});

test("retry expands an explicit selection and shares convert's backend, OCR and JSON recovery options", async t => {
  const cwd = await project(t);
  const flags = ["--backend", "pi", "--mode", "comic", "--coordinate-level", "line", "--json-retries", "2", "--no-model-json-repair", "--no-review-fallback"];
  const retry = JSON.parse((await run(cwd, "retry", "package", "--pages", "132-134, 53,43,133", ...flags)).stdout);
  assert.deepEqual(retry.retryPages, [43, 53, 132, 133, 134]);
  assert.equal(retry.backend, "pi");
  assert.equal(retry.coordinateLevel, "line");
  assert.deepEqual(retry.jsonRecovery, { retries: 2, modelRepair: false, reviewFallback: false });
  const convert = JSON.parse((await run(cwd, "convert", "package", ...flags)).stdout);
  assert.deepEqual(retry, { ...convert, retryPages: retry.retryPages, force: false });
});

test("retry rejects empty, invalid and conflicting selections instead of defaulting to failed pages", async t => {
  const cwd = await project(t);
  for (const args of [["--pages"], ["--pages", ""], ["--pages", "1,,3"], ["--pages", "0"], ["--pages", "4-2"],
    ["--pages", "2.5"], ["--pages", "1-9007199254740992"], ["--pages", "2", "--pages", "3"], ["--pages=1"],
    ["--force"], ["--overwrite"], ["--repack"], ["--mode", "document"]]) {
    await assert.rejects(run(cwd, "retry", "package", ...args), err => {
      assert.match(err.stderr, /Error: .*--(?:pages|force|overwrite|repack|mode)/);
      return true;
    });
  }
});
