import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PDFDocument } from "mupdf";
import { normalizeComicOptions } from "../src/config.mjs";
import { comicResumePlan } from "../src/comic-resume.mjs";
import { pageCheckpoints } from "../src/comic-stages.mjs";
import { convertGenericPackageToMarkdown, readPdfDocument } from "../src/index.mjs";

const settings = normalizeComicOptions({ tileScan: false, regionRecognition: false, pixelCalibration: false, secondPassReview: false });
const execution = { backend: "pi", model: "new-model", provider: "local", thinking: "high" };
const opts = { settings, maxEdge: 200, targetLang: null, coordinateLevel: "word", digest: "pdf-a", execution };
const legacy = JSON.stringify({ settings: { ...settings, concurrency: undefined, stageCache: undefined }, maxEdge: 200,
  targetLang: null, backend: "agy", model: "old-model", provider: null, effort: "medium", thinking: "medium", coordinateLevel: "word" });
const item = { page: 1, width: 200, height: 200, status: "PROCESSED", dst: "old comic text", comic: {
  signature: legacy, coordinateLevel: "word", targetLang: null, panels: [{ box: [0, 0, 1000, 1000], regions: [] }],
} };

async function temp(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "comic-resume-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("accepts legacy and v2 results across executors and scheduling changes, not incompatible tasks", () => {
  const { signature } = comicResumePlan([item], opts);
  const v2 = { ...item, comic: { ...item.comic, signature } };
  const run = overrides => comicResumePlan([item, v2], { ...opts, ...overrides });
  assert.equal(run({ execution: { backend: "api", model: "m2", effort: "low" },
    settings: { ...settings, regionBatchSize: 2, concurrency: 4, stageCache: false } }).pendingItems.length, 0);
  assert.equal(run({ coordinateLevel: "line" }).pendingItems.length, 0);
  assert.equal(run({ digest: "pdf-b" }).reusable(v2), false);
  for (const change of [{ targetLang: "中文" }, { force: true }, { maxEdge: 201 }, { settings: { ...settings, tileScan: true } }]) {
    assert.equal(run(change).pendingItems.length, 2);
  }
  const { reusable } = run();
  assert.equal(reusable({ ...item, status: "PENDING" }), false);
  for (const invalid of [null, "{}", "bad json", legacy.replace("word", "line"), legacy.replace("word", "glyph")]) {
    assert.equal(reusable({ ...item, comic: { ...item.comic, signature: invalid } }), false);
  }
});

test("legacy checkpoints match exact old keys, new checkpoints ignore executor, input and checksum still enforced", async t => {
  const directory = await temp(t);
  const plan = comicResumePlan([item], opts);
  const common = { directory, page: 2, enabled: true, force: false };
  const old = pageCheckpoints({ ...common, identity: [opts.digest, legacy, 200, 200, null] });
  await old.run("layout", "task", () => ({ test: 1 }));
  const keys = plan.checkpointKeys(item);
  const pi = pageCheckpoints({ ...common, ...keys, execution });
  assert.deepEqual(await pi.run("layout", "task", () => assert.fail()), { test: 1 });
  assert.equal(pi.sources.layout.backend, "agy");
  await pi.run("review", "task", () => ({ test: 2 }));
  const api = pageCheckpoints({ ...common, ...keys, execution: { backend: "api" } });
  assert.deepEqual(await api.run("review", "task", () => assert.fail()), { test: 2 });
  assert.equal(api.sources.review.backend, "pi");
  assert.deepEqual(await api.run("layout", "other", () => ({ test: 3 })), { test: 3 });
  const file = path.join(directory, ".comic-cache/page-2/review.json");
  const record = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...record, data: { test: 0 } }));
  assert.deepEqual(await api.run("review", "task", () => ({ test: 4 })), { test: 4 });
  assert.equal(api.stats.cacheHits, 1);
});

test("mixed-backend package: keep earlier pages, retry PENDING then NONE and retain context and provenance", async t => {
  const directory = await temp(t);
  const doc = new PDFDocument();
  for (let i = 0; i < 3; i++) {
    const page = doc.addPage([0, 0, 200, 200], 0, {}, "");
    doc.insertPage(-1, page);
    page.destroy();
  }
  const saved = doc.saveToBuffer();
  const bytes = Buffer.from(saved.asUint8Array());
  saved.destroy(); doc.destroy();
  const meta = readPdfDocument(bytes);
  const items = [item, { ...meta.pages[1], status: "PENDING" }, { ...meta.pages[2], status: "NONE" }];
  const file = path.join(directory, "items.json");
  await writeFile(file, JSON.stringify(items));
  await writeFile(path.join(directory, "pdf.json"), JSON.stringify(meta));
  await writeFile(path.join(directory, "source.pdf"), bytes);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (_, { body }) => {
    const task = JSON.parse(body).messages[1].content[0].text;
    const page = Number(task.match(/page=(\d+)/)[1]);
    calls.push({ page, task });
    const content = JSON.stringify({ pages: [{ page, noText: true, panels: item.comic.panels }] });
    return Response.json({ choices: [{ message: { content } }] });
  });
  const run = overrides => convertGenericPackageToMarkdown(directory, { mode: "comic", backend: "api", model: "api-model", apiKey: "test", comic: settings, maxEdge: 200, coordinateLevel: "word", ...overrides });
  assert.equal((await run()).convertedCount, 2);
  assert.deepEqual(calls.map(c => c.page), [2, 3]);
  assert.match(calls[0].task, /old comic text/);
  const committed = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(committed[0], item);
  assert.equal(committed[1].comic.execution.model, "api-model");
  assert.equal(JSON.parse(committed[1].comic.signature).backend, undefined);
  assert.equal((await run(execution)).convertedCount, 0);
  const report = JSON.parse(await readFile(path.join(directory, "logs/comic-report.json"), "utf8"));
  assert.deepEqual(report.pages.map(p => p.execution.backend), ["agy", "api", "api"]);
  assert.equal((await run({ apiKey: null })).convertedCount, 0);
});
