import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { PDFDocument } from "mupdf";
import JSZip from "jszip";
import { DOMParser } from "@xmldom/xmldom";
import { exportComicEpub } from "../src/epub.mjs";
import { renderPdfPage } from "../src/document.mjs";

const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const region = { id: 1, box: [100, 100, 800, 300], kind: "dialogue", source: "A & B", translation: "NOT THE SOURCE", uncertain: false,
  writingMode: "horizontal-tb", angle: 0, lines: [{ text: "A & B", writingMode: "horizontal-tb", angle: 0, box: [100, 100, 800, 300],
    words: [{ text: "A", box: [100, 100, 200, 300] }, { text: "&", box: [300, 100, 400, 300] }, { text: "B", box: [500, 100, 600, 300] }] }] };
const panels = [{ box: [0, 0, 1000, 1000], regions: [region] }];

async function fixture(t, count = 2) {
  const cwd = await mkdtemp(path.join(tmpdir(), "comic-epub-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const pdf = new PDFDocument();
  const items = [];
  for (let i = 0; i < count; i++) {
    const page = pdf.addPage([0, 0, 200, 300], i ? 90 : 0, {}, "0 g 35 230 7 22 re f");
    pdf.insertPage(-1, page);
    page.destroy();
    items.push({ page: i + 1, status: "PROCESSED", comic: { readingDirection: "rtl", panels: i ? [{ ...panels[0], regions: [] }] : panels } });
  }
  const saved = pdf.saveToBuffer();
  const bytes = Buffer.from(saved.asUint8Array());
  saved.destroy();
  pdf.destroy();
  await writeFile(path.join(cwd, "source.pdf"), bytes);
  await writeFile(path.join(cwd, "items.json"), JSON.stringify(items.reverse()));
  const output = path.join(cwd, "book.epub");
  const run = async (...args) => JSON.parse((await promisify(execFile)(process.execPath, [cli, ...args], { cwd, timeout: 30000 })).stdout);
  return { cwd, bytes, output, run };
}

async function unzip(file) {
  const bytes = await readFile(file);
  assert.equal(bytes.subarray(30, 58).toString(), "mimetypeapplication/epub+zip");
  assert.equal(bytes.readUInt16LE(8), 0);
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const xml = async name => new DOMParser().parseFromString(await zip.file(`EPUB/${name}`).async("text"), "application/xml");
  return { zip, xml };
}

test("FXL: original pixels, selectable source only, rotated page, cover, TOC, RTL spine and valid ZIP", async t => {
  const { cwd, output, bytes } = await fixture(t);
  const summary = await exportComicEpub(cwd, output, { maxEdge: 300, language: "ja", title: "<本> & 漫画", author: "A&B" });
  assert.equal(summary.validated, true);
  assert.equal(summary.counts.words, 3);
  const { zip, xml } = await unzip(output);
  const opf = await xml("package.opf");
  assert.equal(opf.getElementsByTagName("dc:title")[0].textContent, "<本> & 漫画");
  assert.equal(opf.getElementsByTagName("spine")[0].getAttribute("page-progression-direction"), "rtl");
  assert.match(opf.toString(), /pre-paginated/);
  assert.match(opf.toString(), /cover-image/);
  assert.equal((await xml("nav.xhtml")).getElementsByTagName("a").length, 2);
  const first = await xml("pages/p00001.xhtml");
  assert.equal(first.getElementsByTagName("body")[0].textContent.replace(/\s+/g, ""), "A&B");
  assert.doesNotMatch(first.toString(), /NOT THE SOURCE/);
  assert.match((await xml("pages/p00002.xhtml")).toString(), /width=300,\s*height=200/);
  assert.deepEqual(await zip.file("EPUB/images/p00001.png").async("nodebuffer"), renderPdfPage(bytes, { page: 1 }));
  await assert.rejects(exportComicEpub(cwd, output), /EEXIST/);
});

test("invalid inputs do not leave an incomplete EPUB", async t => {
  const { cwd, output } = await fixture(t);
  await assert.rejects(exportComicEpub(cwd, output, { maxEdge: 99999 }), /32M/);
  await assert.rejects(readFile(output), /ENOENT/);
  await writeFile(path.join(cwd, "items.json"), "[]");
  await assert.rejects(exportComicEpub(cwd, output), /incomplete/);
});

test("comic run writes source-only OCR PDF, not EPUB, while legacy standalone export remains offline", async t => {
  const { cwd, run } = await fixture(t, 1);
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    for await (const chunk of req) raw += chunk;
    calls.push(JSON.parse(raw));
    const result = { pages: [{ page: 1, noText: false, readingDirection: "rtl", panels }] };
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const config = { backend: "api", targetLang: "中文", api: { apiKey: "test", baseUrl: `http://127.0.0.1:${server.address().port}/v1` },
    comic: { maxEdge: 300, regionRecognition: false, secondPassReview: false, tileScan: false, pixelCalibration: false } };
  await writeFile(path.join(cwd, "config.json"), JSON.stringify(config));
  const result = await run("run", "source.pdf", "--mode", "comic");
  assert.equal(calls.length, 1);
  assert.match(calls[0].messages[0].content, /中文译文/);
  const work = path.join(cwd, "work/source.comic");
  await assert.rejects(readFile(path.join(work, "source.epub")), /ENOENT/);
  assert.equal(result.ocrPdfOutput, path.join(work, "source.ocr.pdf"));
  assert.equal(result.markdownOutput, null);
  const pdf = new PDFDocument(await readFile(result.ocrPdfOutput));
  const page = pdf.loadPage(0);
  const text = page.toStructuredText("");
  assert.equal(text.asText().replace(/\s/g, ""), "A&B");
  text.destroy(); page.destroy(); pdf.destroy();
  const [{ comic }] = JSON.parse(await readFile(path.join(work, "package/items.json"), "utf8"));
  assert.equal(comic.targetLang, "中文");
  assert.equal(comic.panels[0].regions[0].translation, region.translation);
  assert.equal(comic.coordinateLevel, "word");
  assert.equal(comic.panels[0].regions[0].lines[0].words.length, 3);
  config.epub = { imageFormat: "jpeg", generateCover: false, generateToc: false };
  await writeFile(path.join(cwd, "config.json"), JSON.stringify(config));
  const report = await run("export-epub", path.join(work, "package"), "--text-mode", "debug", "--out", "debug.epub");
  assert.equal(calls.length, 1);
  assert.equal(report.textMode, "debug");
  const { zip, xml } = await unzip(report.outputPath);
  assert.doesNotMatch((await xml("package.opf")).toString(), /cover-image/);
  assert.equal((await zip.file("EPUB/images/p00001.jpg").async("nodebuffer")).readUInt16BE(), 0xffd8);
});
