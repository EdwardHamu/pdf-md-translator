import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PDFDocument } from "mupdf";
import { recognizeComicPage } from "../src/comic.mjs";

const region = { id: 1, kind: "dialogue", box: [0, 108, 192, 492], source: "你好", translation: "Hello", uncertain: false };
const vertical = { writingMode: "vertical-rl", angle: -7.5 };
const layout = (regions, readingDirection) => ({ page: 1, noText: !regions.length, readingDirection,
  panels: [{ box: [0, 0, 1000, 1000], regions }] });

async function recognize(t, coordinateLevel, replies, settings = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "epub-ocr-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pdf = new PDFDocument();
  t.after(() => pdf.destroy());
  const page = pdf.addPage([0, 0, 200, 350], 0, {}, "");
  pdf.insertPage(-1, page);
  page.destroy();
  const calls = [];
  const result = await recognizeComicPage({
    pdf, item: { page: 1, width: 200, height: 350 }, digest: "sample", maxEdge: 250,
    settings: { readingDirection: "auto", ...settings }, targetLang: "English", coordinateLevel,
    directory, cropDir: directory, ask: async request => {
      calls.push(request);
      return { pages: [replies.shift()] };
    },
  });
  assert.equal(replies.length, 0);
  return { ...result, calls, regions: result.panels[0].regions };
}

test("word OCR maps padded edge crops to page space and retains precision through review", async t => {
  const local = { id: 1, source: "你好", translation: "Hi", uncertain: false, ...vertical, lines: [
    { text: "你好", box: [100, 100, 900, 900], ...vertical, words: [
      { text: "你", box: [100, 100, 900, 450] }, { text: "好", box: [100, 550, 900, 900] },
    ] },
  ] };
  const coarse = { ...region, translation: "Greetings", lines: [{ text: "你好", box: region.box, words: [] }] };
  const { calls, regions, markdown, readingDirection } = await recognize(t, "word", [
    layout([region], "rtl"), { page: 1, regions: [local] }, layout([coarse]),
  ], { regionRecognition: true, secondPassReview: true });
  assert.equal(readingDirection, "rtl");
  assert.match(markdown, /你好 → Greetings/);
  assert.deepEqual(regions[0], { ...region, translation: "Greetings", ...vertical, lines: [
    { text: "你好", box: [20, 140, 180, 460], ...vertical, words: [
      { text: "你", box: [20, 140, 180, 280] }, { text: "好", box: [20, 320, 180, 460] },
    ] },
  ] });
  for (const call of calls) {
    const schema = call.outputSchema.properties.pages.items.properties;
    const fields = (schema.regions ?? schema.panels.items.properties.regions).items.properties;
    assert.deepEqual(fields.lines.items.properties.words.items.required, ["text", "box"]);
    assert.match(call.batchPromptText, /"words"/);
    if (schema.panels) assert.deepEqual(schema.readingDirection.enum, ["ltr", "rtl"]);
  }
  assert.match(calls[1].batchPromptText, /放大图左上角/);
  assert.match(calls[2].batchPromptText, /\[20,140,180,460\]/);
});

test("line OCR uses source order, page coordinates and explicit direction; never requests words", async t => {
  const lines = [{ text: "你", box: [10, 120, 80, 400] }, { text: "好", box: [85, 120, 175, 400], angle: 12 }];
  const row = { ...region, source: "你\n好", writingMode: "vertical-lr", angle: 2, lines };
  const { calls, regions, readingDirection } = await recognize(t, "line", [layout([row], "rtl")], { readingDirection: "ltr" });
  assert.equal(readingDirection, "ltr");
  assert.deepEqual(regions[0].lines, lines.map(line => ({ writingMode: "vertical-lr", angle: 2, ...line, words: [] })));
  assert.doesNotMatch(JSON.stringify(calls[0]), /words/);
});

test("invalid or incomplete detail degrades at the affected level, never to fabricated boxes", async t => {
  const line = { text: "你好", box: [0, 110, 185, 470] };
  const invalid = [null, { ...line, text: "Hello" }, { ...line, text: "好" }, { ...line, box: [0, 0, 185, 470] },
    { ...line, box: [10, 200, 10, 300] }, { ...line, box: [2, 3, 4, 1001] }];
  const rows = invalid.map((part, i) => ({ ...region, id: i + 1, lines: [part] }));
  rows.push({ ...region, id: 10, angle: Infinity, writingMode: "invalid", lines: [{ ...line, words: [{ ...line, text: "你" }] }] },
    { ...region, id: 11, lines: [{ ...line, words: [{ ...line, box: region.box }] }] });
  const { regions } = await recognize(t, "word", [layout(rows)]);
  for (const row of regions.slice(0, invalid.length)) assert.deepEqual(row.lines, []);
  for (const row of regions.slice(-2)) {
    assert.deepEqual(row.lines, [{ ...line, writingMode: "horizontal-tb", angle: 0, words: [] }]);
  }
});

test("review matches by id, recovers uncertain text and discards stale positions after edits", async t => {
  const row = { ...region, ...vertical, lines: [{ text: "你好", box: region.box }] };
  const { regions, readingDirection } = await recognize(t, "line", [
    layout([row, { ...row, id: 2 }, { ...row, id: 3 }]),
    layout([{ ...region, id: 2, source: "再见" }, { ...region, source: "", uncertain: true },
      { ...region, id: 3, box: [450, 400, 800, 600] }], "rtl"),
  ], { secondPassReview: true });
  assert.equal(readingDirection, "rtl");
  assert.deepEqual(regions[0].lines, []);
  assert.equal(regions[1].source, "你好");
  assert.deepEqual(regions[1].lines[0].box, region.box);
  assert.deepEqual(regions[2].lines, []);
});

test("default mode keeps the original schema, prompt shape and region fields", async t => {
  const { calls, regions } = await recognize(t, undefined, [layout([region])]);
  assert.deepEqual(regions, [region]);
  assert.doesNotMatch(JSON.stringify(calls[0]), /readingDirection|writingMode|lines|words/);
});
