import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PDFDocument } from "mupdf";

const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
test("custom workdir isolates books, resumes legacy packages and refuses ambiguous retries", async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), "book-dir-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const root = path.join(cwd, "my books");
  let calls = 0;
  const server = createServer((req, res) => {
    req.resume();
    calls++;
    const content = JSON.stringify({ pages: [{ page: 1, markdown: "text " + calls }] });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const config = { backend: "api", workdir: root, overwrite: true, maxEdge: 100,
    api: { baseUrl: "http://127.0.0.1:" + server.address().port, apiKey: "test" } };
  const save = () => writeFile(path.join(cwd, "config.json"), JSON.stringify(config));
  await save();
  const run = async (...args) => JSON.parse((await promisify(execFile)(process.execPath,
    [cli, ...args], { cwd, timeout: 20000 })).stdout);
  async function create(name, width) {
    const pdf = new PDFDocument();
    const page = pdf.addPage([0, 0, width, 120], 0, {}, "");
    pdf.insertPage(-1, page);
    pdf.save(path.join(cwd, name));
    page.destroy(); pdf.destroy();
  }
  const name = "第一本 v1.2.pdf";
  await create(name, 80);
  await create("Other.pdf", 90);
  const first = await run("run", name);
  assert.equal(first.workDir, path.join(root, "第一本 v1.2"));
  assert.equal(first.markdownOutput, path.join(first.workDir, "第一本 v1.2.md"));
  assert.equal((await run("check-empty")).packageDir, first.packageDir);
  const second = await run("run", "Other.pdf", "--workdir", root);
  assert.equal(second.packageDir, path.join(root, "Other", "package"));
  assert.equal((await run("run", name)).mode, "resume");
  assert.equal((await readFile(first.markdownOutput, "utf8")).trim(), "text 1");
  await assert.rejects(run("check-blocked"), /2 个工作包/);
  config.input = name;
  await save();
  assert.equal((await run("check-blocked")).packageDir, first.packageDir);
  const legacy = path.join(root, "package");
  await rename(first.packageDir, legacy);
  assert.equal((await run("run")).mode, "resume");
  assert.deepEqual(await readFile(path.join(first.packageDir, "items.json")), await readFile(path.join(legacy, "items.json")));
  await create(name, 77);
  await assert.rejects(run("run"), /不同或不完整/);
  assert.equal(calls, 2);
});
