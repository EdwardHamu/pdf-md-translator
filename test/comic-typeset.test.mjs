import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import * as mupdf from "mupdf";
import { exportComicPdf } from "../src/comic-typeset.mjs";

const bubble = [100, 100, 500, 325]; // pixels [50, 40, 250, 130] at maxEdge 500
function region(box = bubble, overrides = {}) {
  return { box, kind: "dialogue", source: "HELLO", translation: "你好", uncertain: false, ...overrides };
}

function items(regions) {
  return [
    { page: 2, status: "PROCESSED", comic: { targetLang: "zh-Hans", panels: [] } },
    { page: 1, status: "PROCESSED", comic: { targetLang: "zh-Hans", panels: [
      { box: [50, 50, 950, 950], regions },
    ] } },
  ];
}

async function fixture(t, regions) {
  const dir = await mkdtemp(path.join(tmpdir(), "comic-typeset-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const pdf = new mupdf.PDFDocument();
  const face = new mupdf.Font("Helvetica");
  const font = pdf.addSimpleFont(face);
  const first = pdf.addPage([0, 0, 500, 400], 0, { Font: { F: font } }, `
    2 w 42 262 216 106 re S
    BT /F 24 Tf 58 302 Td (HELLO) Tj ET
    BT /F 24 Tf 310 302 Td (WAIT) Tj ET
    0.7 g 50 140 200 80 re f
    0 g BT /F 24 Tf 60 165 Td (DANGER) Tj ET
    0 0.3 1 rg 330 145 50 60 re f
    0 G 10 75 m 300 75 l S
  `);
  const second = pdf.addPage([0, 0, 500, 300], 90, {}, "1 0 0 rg 25 60 100 130 re f");
  pdf.insertPage(-1, first);
  pdf.insertPage(-1, second);
  const buffer = pdf.saveToBuffer("compress");
  const bytes = Buffer.from(buffer.asUint8Array());
  for (const obj of [buffer, second, first, font, face, pdf]) obj.destroy();
  const source = path.join(dir, "source.pdf");
  const json = path.join(dir, "items.json");
  await writeFile(source, bytes);
  await writeFile(json, JSON.stringify(items(regions)));
  return { dir, bytes, source, json, output: path.join(dir, "subdir", "translated.pdf") };
}

function inspect(bytes) {
  const doc = new mupdf.PDFDocument(bytes);
  try {
    return Array.from({ length: doc.countPages() }, (_, i) => {
      const page = doc.loadPage(i);
      const pix = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false);
      const text = page.toStructuredText("");
      try {
        return { bounds: page.getBounds(), pixels: Buffer.from(pix.getPixels()), text: text.asText() };
      } finally {
        text.destroy();
        pix.destroy();
        page.destroy();
      }
    });
  } finally {
    doc.destroy();
  }
}

function ink(pixels, x0, y0, x1, y1) {
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) if (pixels[3 * (500 * y + x)] < 128) count++;
  }
  return count;
}

test("removes old ink, centers Chinese inside the tight box and preserves art and rotated pages", async (t) => {
  const { dir, output, source, bytes } = await fixture(t, [
    region(),
    region([600, 100, 900, 325], { uncertain: true, source: "", translation: "" }),
    region([100, 450, 500, 650], { kind: "caption" }),
    region([600, 450, 900, 650], { kind: "thought" }),
    region([100, 750, 500, 875], { kind: "handwriting" }),
    region([600, 750, 900, 875], { kind: "sfx" }),
  ]);
  const summary = await exportComicPdf(dir, output, { maxEdge: 500 });
  assert.deepEqual(JSON.parse(JSON.stringify(summary)), summary);
  assert.equal(summary.outputPath, output);
  assert.equal(summary.pages, 2);
  assert.equal(summary.regions, 6);
  assert.equal(summary.typeset, 1);
  assert.deepEqual(summary.skipped.map(({ page, panel, region, reason }) => [page, panel, region, reason]), [
    [1, 1, 2, "uncertain"], [1, 1, 3, "complex-background"], [1, 1, 4, "complex-background"],
    [1, 1, 5, "complex-background"], [1, 1, 6, "artwork"],
  ]);
  assert.deepEqual(await readFile(source), bytes);
  const [before, rotated] = inspect(bytes);
  const result = inspect(await readFile(output));
  assert.equal(result.length, 2);
  assert.deepEqual(result[1], rotated);
  assert.deepEqual(result[0].bounds, before.bounds);
  assert.match(before.text, /HELLO/);
  assert.equal(result[0].text.trim(), "");
  const { pixels } = result[0];
  assert.ok(ink(before.pixels, 50, 40, 75, 130) > 30);
  assert.equal(ink(pixels, 50, 40, 75, 130), 0);
  assert.ok(ink(pixels, 75, 40, 150, 130) > 150);
  assert.ok(ink(pixels, 150, 40, 225, 130) > 150);
  // Ignore only the approved box and compare every other pixel, including all skipped regions.
  for (let y = 40; y < 130; y++) {
    const start = (y * 500 + 50) * 3;
    pixels.copy(before.pixels, start, start, start + 200 * 3);
  }
  assert.ok(before.pixels.equals(pixels));
});

test("wraps a longer translation and leaves unrenderable or overlapping regions untouched", async (t) => {
  const { dir, output, bytes, json } = await fixture(t, [
    region(bubble, { kind: "handwriting", translation: "明天一起去图书馆吧！\n你觉得怎么样？" }),
    region([600, 100, 900, 325], { translation: "😀" }),
  ]);
  const summary = await exportComicPdf(dir, output, { maxEdge: 500 });
  assert.equal(summary.typeset, 1);
  assert.equal(summary.skipped[0].reason, "unsupported-glyph");
  const [{ pixels }] = inspect(await readFile(output));
  assert.ok(ink(pixels, 50, 40, 250, 69) > 50);
  assert.ok(ink(pixels, 50, 101, 250, 130) > 50);
  await writeFile(json, JSON.stringify(items([
    region(), region([110, 110, 400, 300], { uncertain: true }),
    region([600, 100, 900, 325], { translation: "好".repeat(2000) }),
    region([600, 750, 900, 875], { translation: " " }),
  ])));
  const other = path.join(dir, "unchanged.pdf");
  const report = await exportComicPdf(dir, other, { maxEdge: 500 });
  assert.deepEqual(report.skipped.map((s) => s.reason), ["overlap", "uncertain", "text-does-not-fit", "missing-text"]);
  assert.ok(inspect(await readFile(other))[0].pixels.equals(inspect(bytes)[0].pixels));
});

test("requires all pages to have consistent, completed comic data; never overwrites an input", async (t) => {
  const { dir, output, source, json, bytes } = await fixture(t, [region()]);
  await assert.rejects(exportComicPdf(dir, source, { maxEdge: 500 }), { code: "EEXIST" });
  assert.deepEqual(await readFile(source), bytes);
  await assert.rejects(exportComicPdf(dir, output, { maxEdge: NaN }), /maxEdge/);
  await assert.rejects(exportComicPdf(dir, output, { maxEdge: 10000 }), /32M/);
  for (const change of [
    (list) => list.pop(),
    (list) => { list[0].page = 1; },
    (list) => { list[0].page = 3; },
    (list) => { list[0].status = "NONE"; },
    (list) => { delete list[0].comic; },
    (list) => { list[0].comic.targetLang = "ja"; },
    (list) => { list[1].comic.panels[0].regions[0].box = [0, 0, 1500, 400]; },
    (list) => { delete list[1].comic.panels[0].regions[0].translation; },
  ]) {
    const list = items([region()]);
    change(list);
    await writeFile(json, JSON.stringify(list));
    await assert.rejects(exportComicPdf(dir, output, { maxEdge: 500 }), /page|translation/i);
  }
  await assert.rejects(readFile(output), { code: "ENOENT" });
});
