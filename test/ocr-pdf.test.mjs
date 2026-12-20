import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PDFDocument } from "mupdf";
import { exportOcrPdf } from "../src/ocr-pdf.mjs";
import { readPdfDocument, renderPdfPage } from "../src/document.mjs";

const box = [100, 200, 900, 400];
const source = "Bonjour à Noël! 你好 œ 學 ᵉ ♫";
async function sample(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "ocr-overlay-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pdf = new PDFDocument();
  const resources = pdf.addObject({ Font: { ComicOCR: { Type: "Font", Subtype: "Type1", BaseFont: "Helvetica" } } });
  for (const angle of [0, 90, 180, 270]) {
    const page = pdf.addPage([20, 40, 220, 140], angle, resources, "0 0 100 100 re f\n");
    if (angle === 90) page.put("Contents", [page.get("Contents"), pdf.addStream("1 0 0 rg 90 60 30 20 re f", {})]);
    if (angle === 180) page.put("CropBox", [25, 55, 205, 130]);
    pdf.insertPage(-1, page);
    page.destroy();
  }
  const saved = pdf.saveToBuffer("");
  const bytes = Buffer.from(saved.asUint8Array());
  saved.destroy(); resources.destroy(); pdf.destroy();
  const meta = readPdfDocument(bytes);
  const items = meta.pages.map(({ page }) => ({ page, status: "PROCESSED", comic: { panels: [{ regions: [
    { source, box, translation: "DO NOT EMBED" }, { source: "", uncertain: true, box },
  ] }] } }));
  await writeFile(path.join(dir, "source.pdf"), bytes);
  await writeFile(path.join(dir, "pdf.json"), JSON.stringify(meta));
  const save = () => writeFile(path.join(dir, "items.json"), JSON.stringify(items));
  await save();
  return { dir, bytes, items, save, out: path.join(dir, "result.pdf") };
}

test("invisible Unicode source survives rotated and cropped pages, original streams and pixels are unchanged", async t => {
  const { dir, bytes, out } = await sample(t);
  const summary = await exportOcrPdf(dir, out);
  assert.equal(summary.textPages, 4);
  assert.equal(summary.counts.unreadable, 4);
  const output = await readFile(out);
  assert.deepEqual(output.subarray(0, bytes.length), bytes);
  const pdf = new PDFDocument(output);
  try {
    for (let i = 0; i < 4; i++) {
      const page = pdf.loadPage(i);
      const text = page.toStructuredText("");
      assert.equal(text.asText().trim(), source);
      const [[quad]] = text.search("Bonjour", "");
      const [x, y, right, bottom] = page.getBounds();
      assert.ok(Math.abs(quad[0] - (x + (right - x) * 0.1)) < 0.1);
      assert.ok(Math.abs(quad[1] - (y + (bottom - y) * 0.2)) < 0.1);
      const layer = page.getObject().get("Contents", 0).readStream();
      assert.match(layer.asString(), /\/ComicOCR_ 1 Tf\n3 Tr/);
      layer.destroy(); text.destroy(); page.destroy();
      assert.deepEqual(renderPdfPage(output, { page: i + 1 }), renderPdfPage(bytes, { page: i + 1 }));
    }
  } finally { pdf.destroy(); }
});

test("word boxes produce searchable text and missing segmentation falls back to source", async t => {
  const { dir, out, items, save } = await sample(t);
  const rows = items.map(item => item.comic.panels[0].regions[0]);
  rows[0].source = "Two words";
  rows[0].lines = [{ text: "Two words", box, words: [{ text: "Two", box: [100, 200, 400, 400] }, { text: "words", box: [450, 200, 900, 400] }] }];
  rows[1].lines = [{ text: "stale", box }];
  rows[2].source = "海岸"; rows[2].writingMode = "vertical-rl";
  rows[3].source = "angle"; rows[3].angle = -18;
  await save();
  const result = await exportOcrPdf(dir, out);
  assert.equal(result.counts.words, 2);
  const pages = readPdfDocument(await readFile(out)).pages;
  assert.match(pages[0].text, /Two\s+words/);
  assert.equal(pages[1].text, source);
  assert.equal(pages[2].text, "海岸");
  assert.equal(pages[3].text, "angle");
});

test("refuses overwrite, mismatched source and unfinished pages", async t => {
  const { dir, bytes, out, items, save } = await sample(t);
  await assert.rejects(exportOcrPdf(dir, path.join(dir, "source.pdf")), /EEXIST/);
  assert.deepEqual(await readFile(path.join(dir, "source.pdf")), bytes);
  items[0].status = "PENDING";
  await save();
  await assert.rejects(exportOcrPdf(dir, out), /page 1/);
  await writeFile(path.join(dir, "pdf.json"), '{"digest":"wrong"}');
  await assert.rejects(exportOcrPdf(dir, out), /do not match/);
  await assert.rejects(readFile(out), /ENOENT/);
});
