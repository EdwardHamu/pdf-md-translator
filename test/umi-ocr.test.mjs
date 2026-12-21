import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { PDFDocument, Image } from "mupdf";
import { exportMarkdownFromPackage } from "../src/agent-translator.mjs";
import { normalizePageDetection, classifyPage } from "../src/page-detection.mjs";
import { readPdfDocument, convertGenericPackageToMarkdown } from "../src/index.mjs";
import { normalizeUmiOcr, formatPaddle } from "../src/umi-ocr.mjs";

const row = (text, y = 0, score = 0.98) =>
  ({ text, score, box: [[0,y], [140,y], [140,y+20], [0,y+20]] });

async function setup(t, answers, contents = ["", "20 20 40 40 re f", "20 20 40 40 re f"]) {
  const dir = await mkdtemp(path.join(tmpdir(), "umi-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const doc = new PDFDocument();
  for (const content of contents) {
    const page = doc.addPage([0, 0, 100, 100], 0, {}, content);
    doc.insertPage(-1, page);
    page.destroy();
  }
  const saved = doc.saveToBuffer();
  const bytes = Buffer.from(saved.asUint8Array());
  saved.destroy(); doc.destroy();
  const meta = readPdfDocument(bytes);
  await writeFile(path.join(dir, "pdf.json"), JSON.stringify(meta));
  await writeFile(path.join(dir, "source.pdf"), bytes);
  const items = meta.pages.map(p => ({ ...p, message: "[PAGE " + p.page + " - NO TEXT]", status: "NONE", dst: null }));
  const save = () => writeFile(path.join(dir, "items.json"), JSON.stringify(items));
  const read = async () => JSON.parse(await readFile(path.join(dir, "items.json"), "utf8"));
  await save();
  let modelCalls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    modelCalls++;
    return Response.json({ choices: [{ message: { content: answers } }] });
  });
  const replies = [], launches = [];
  const mock = t.mock.method(childProcess, "spawn", (exe, args, options) => {
    launches.push({ exe, args, options });
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    child.stdin.on("data", input => {
      const png = Buffer.from(JSON.parse(input).image_base64, "base64");
      assert.equal(png.subarray(1, 4).toString(), "PNG");
      child.stdout.end(JSON.stringify(replies.shift()) + "\r\n");
    });
    queueMicrotask(() => child.stdout.write("OCR anonymous pipe mode.\r\nOCR init completed.\r\n"));
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const run = opts => convertGenericPackageToMarkdown(dir, {
    mode: "document", maxEdge: 200, batchSize: 3, backend: "api", apiKey: "dummy",
    umiOcr: { enabled: true, directory: dir }, ...opts,
  });
  return { run, dir, read, save, items, launches, replies, calls: () => modelCalls };
}

test("live batch routes only visible empty output through Umi; blank and normal pages remain intact", async t => {
  const f = await setup(t, JSON.stringify({ pages: [
    { page: 1, markdown: "" }, { page: 2, markdown: " \n\u200b" }, { page: 3, markdown: "keep me" },
  ] }));
  f.replies.push({ code: 100, data: [row("re-"), row("covered", 25), row("new paragraph", 70)] });
  const result = await f.run();
  assert.deepEqual(result.emptyOcr.blankPages, [1]);
  assert.deepEqual(result.emptyOcr.recoveredPages, [2]);
  assert.equal(f.launches.length, 1);
  assert.match(f.launches[0].exe, /PaddleOCR-json\.exe$/);
  assert.ok(f.launches[0].args.includes("--config_path=models/config_en.txt"));
  const items = await f.read();
  assert.deepEqual(items.map(i => i.dst), ["", "recovered\n\nnew paragraph", "keep me"]);
  assert.equal(items[1].ocrSource, "Umi-OCR/PaddleOCR-json");
  assert.equal(items[1].umiOcr.lineCount, 3);
  assert.equal(JSON.parse(await readFile(path.join(f.dir, items[1].umiOcr.raw))).rows.length, 3);
  assert.equal((await f.run()).convertedCount, 0);
  assert.equal(f.calls(), 1);
});

test("empty whole reply, no text or low confidence: keep pending, then retry offline", async t => {
  const f = await setup(t, "");
  f.replies.push({ code: 101, data: [] }, { code: 100, data: [row("guess", 0, 0.2)] });
  await assert.rejects(f.run(), /第 2, 3 页空结果/);
  assert.deepEqual((await f.read()).map(i => i.status), ["PROCESSED", "PENDING", "PENDING"]);
  f.replies.push({ code: 100, data: [row("second")] }, { code: 100, data: [row("third")] });
  const result = await f.run({ retryPages: "empty", apiKey: null });
  assert.deepEqual(result.emptyOcr.recoveredPages, [2, 3]);
  assert.equal(f.calls(), 1);
  assert.ok((await f.read()).every(i => i.status === "PROCESSED" && !i.emptyOcrError));
});

test("read-only historical check does not change items or call backends; resume recovers only previous false successes", async t => {
  const f = await setup(t, "");
  for (const i of f.items) Object.assign(i, { status: "PROCESSED", dst: "" });
  f.items[2].omit = true;
  await f.save();
  const result = await f.run({ retryPages: "check-empty", umiOcr: null });
  assert.deepEqual(result.emptyOcr.suspectPages, [2]);
  assert.deepEqual(await f.read(), f.items);
  assert.equal(f.launches.length, 0);
  f.replies.push({ code: 100, data: [row("historical")] });
  assert.equal((await f.run({ apiKey: null })).convertedCount, 1);
  assert.equal(f.calls(), 0);
  assert.equal((await f.read())[1].dst, "historical");
});

test("real content-filter messages remain blocked", async t => {
  const f = await setup(t, JSON.stringify({ pages: [
    { page: 1, markdown: "" }, { page: 3, markdown: "blocked by content safety filters" },
  ] }));
  f.replies.push({ code: 100, data: [row("English only")] });
  // Refusal batches do not attribute missing data to an empty model answer.
  await assert.rejects(f.run(), /blocked by/);
  assert.equal(f.launches.length, 0);
});

test("missing page gets OCR but not a false translation", async t => {
  const g = await setup(t, JSON.stringify({ pages: [
    { page: 1, markdown: "" }, { page: 3, markdown: "译文" },
  ] }));
  g.replies.push({ code: 100, data: [row("English only")] });
  await assert.rejects(g.run({ targetLang: "中文" }), /空结果补识别失败/);
  const items = await g.read();
  assert.equal(items[1].status, "PENDING");
  assert.equal(items[1].dst, null);
  assert.equal(items[2].dst, "译文");
});

test("config and response validation", () => {
  assert.throws(() => normalizePageDetection({ imageMaxEdge: 8000 }), /imageMaxEdge/);
  assert.throws(() => normalizePageDetection({ markUncertainPages: "yes" }), /markUncertainPages/);
  assert.equal(normalizeUmiOcr(undefined), null);
  assert.throws(() => normalizeUmiOcr({ enabled: true, directory: tmpdir(), language: "../bad" }), /language/);
  assert.throws(() => formatPaddle([{ text: "x" }], {}), /无效/);
});

const picture = "0.2 0.5 0.8 rg 5 5 90 90 re f";
const pageDetection = { enabled: true, imageMaxEdge: 600 };

test("illustration, caption and blank: full PNG from original, no duplicate on resume", async t => {
  const f = await setup(t, "", ["", picture, picture]);
  f.replies.push({ code: 101 }, { code: 100, data: [row("Figure 3")] });
  const result = await f.run({ pageDetection });
  assert.deepEqual(result.emptyOcr.blankPages, [1]);
  assert.deepEqual(result.emptyOcr.imagePages, [2, 3]);
  assert.deepEqual(result.emptyOcr.mixedPages, [3]);
  const items = await f.read();
  assert.equal(items[1].pageDetection.type, "illustration");
  assert.equal(items[2].pageDetection.type, "mixed");
  const out = path.join(f.dir, "out.md");
  const exported = await exportMarkdownFromPackage(f.dir, out, { includePageMarkers: true });
  assert.deepEqual(exported.fullPageImages, [2, 3]);
  const md = await readFile(out, "utf8");
  assert.match(md, /Page 2[\s\S]*page-2-full.png[\s\S]*Page 3[\s\S]*page-3-full.png[\s\S]*Figure 3/);
  assert.doesNotMatch(md, /pdf-image:|Page 1/);
  const img = new Image(await readFile(path.join(f.dir, "images/page-2-full.png")));
  assert.equal(img.getHeight(), 600);
  img.destroy();
  assert.equal((await f.run({ pageDetection })).convertedCount, 0);
  assert.equal(f.launches.length, 2);
});

test("uncertain scans preserve an image without low-confidence prose; engine failures remain pending", async t => {
  const f = await setup(t, "");
  f.replies.push({ code: 100, data: [row("guess", 0, 0.1)] }, { code: 902 });
  await assert.rejects(f.run({ pageDetection }), /第 3 页空结果/);
  const items = await f.read();
  assert.equal(items[1].pageDetection.needsReview, true);
  assert.match(items[1].dst, /待核对/);
  assert.doesNotMatch(items[1].dst, /guess/);
  assert.equal(items[2].status, "PENDING");
  assert.equal(items[2].pageDetection, undefined);
  f.replies.push({ code: 101 });
  const result = await f.run({ retryPages: "empty", pageDetection });
  assert.deepEqual(result.emptyOcr.reviewPages, [3]);
  assert.deepEqual((await exportMarkdownFromPackage(f.dir, path.join(f.dir, "output.md"))).reviewPages, [2, 3]);
});

test("short model captions preserve art, existing image placeholders are not duplicated", async t => {
  const f = await setup(t, JSON.stringify({pages: [
    { page: 1, markdown: "Plate IV" },
    { page: 2, markdown: "![plate](pdf-image:book/2/0,0,100,100)" },
    { page: 3, markdown: "Text only" }
  ]}), [picture, picture, ""]);
  const result = await f.run({ pageDetection });
  assert.deepEqual(result.emptyOcr.imagePages, [1]);
  const items = await f.read();
  assert.match(items[0].dst, /pdf-image:.*\n\nPlate IV/);
  assert.equal(items[1].dst, "![plate](pdf-image:book/2/0,0,100,100)");
  assert.equal(items[2].dst, "Text only");
  assert.equal(f.launches.length, 0);
});

test("regular OCR lines on full-page scans are text, not illustrations", () => {
  const metrics = { width: 200, height: 400, ink: 0.09, color: 0, bands: 12, largestImage: 1, embedded: 0 };
  const rows = Array.from({ length: 12 }, (_, i) => row("a regular text line", i * 28));
  assert.equal(classifyPage(metrics, rows, 0.8).type, "text");
  assert.equal(classifyPage(metrics, [], 0.8).type, "uncertain");
});
