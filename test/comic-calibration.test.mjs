import assert from "node:assert/strict";
import test from "node:test";
import * as mupdf from "mupdf";
import { calibrateComicBoxes } from "../src/comic-calibration.mjs";

// Fixtures are in pixels on a non-square page; OCR boxes are absolute page units.
const box = (l, t, r, b) => [l * 5, t * 10, r * 5, b * 10];
const panel = (...regions) => ({ box: box(0, 0, 200, 100), regions });
const dialogue = () => ({ source: "AB CD", kind: "dialogue", box: box(34, 20, 136, 62) });

function png(draw, space = mupdf.ColorSpace.DeviceRGB, alpha = false) {
  const pixmap = new mupdf.Pixmap(space, [0, 0, 200, 100], alpha);
  try {
    pixmap.clear(255);
    const stride = pixmap.getStride(), channels = pixmap.getNumberOfComponents();
    const pixels = pixmap.getPixels();
    draw((l, t, r, b, color = 0) => {
      for (let y = t; y < b; y++) {
        for (let x = l; x < r; x++) {
          const p = y * stride + x * channels;
          if (Array.isArray(color)) pixels.set(color, p);
          else pixels.fill(color, p, p + channels - Number(alpha));
        }
      }
    });
    return Buffer.from(pixmap.asPNG());
  } finally {
    pixmap.destroy();
  }
}

function strokes(fill) {
  for (const x of [54, 66, 96, 113]) fill(x, 33, x + 3, 49);
}

test("refines nested absolute boxes, preserves object identity and reading order, and counts only changes", () => {
  const image = png(strokes);
  const words = [{ text: "AB", box: box(42, 26, 78, 56) }, { text: "CD", box: box(87, 26, 126, 56) }];
  const line = { text: "AB CD", angle: 0, box: box(39, 23, 130, 57), words };
  const region = { ...dialogue(), angle: 0, lines: [line] };
  const panels = [panel(region)];
  assert.equal(calibrateComicBoxes(image, panels), 4);
  assert.deepEqual(panels[0].box, box(0, 0, 200, 100));
  assert.equal(panels[0].regions[0], region);
  assert.equal(region.lines[0], line);
  assert.equal(line.words, words);
  assert.deepEqual(region.box, box(51, 30, 119, 52));
  assert.deepEqual(line.box, box(53, 32, 117, 50));
  assert.deepEqual(words, [{ text: "AB", box: box(53, 32, 70, 50) }, { text: "CD", box: box(95, 32, 117, 50) }]);
  assert.equal(calibrateComicBoxes(image, panels), 0);
});

test("keeps a faint punctuation box inside both parents, without fabricating word locations", () => {
  const punctuation = { text: "!", box: box(120, 29, 129, 53) };
  const line = { text: "AB CD!", box: box(39, 23, 130, 57), words: [
    { text: "AB CD", box: box(43, 26, 118, 55) }, punctuation,
  ] };
  const region = { ...dialogue(), source: line.text, lines: [line] };
  const image = png(fill => { strokes(fill); fill(123, 46, 125, 48, 190); });
  assert.equal(calibrateComicBoxes(image, [panel(region)]), 3);
  assert.deepEqual(punctuation.box, box(120, 29, 129, 53));
  assert.deepEqual(line.box, box(53, 29, 129, 53));
  assert.deepEqual(region.box, box(51, 29, 129, 53));
});

test("follows a clipped stroke to a white rim but not across a gap to unrelated ink", () => {
  const region = { ...dialogue(), box: box(56, 24, 126, 58) };
  const image = png(fill => {
    strokes(fill);
    fill(53, 33, 54, 49, 200);
    fill(45, 33, 51, 49);
  }, mupdf.ColorSpace.DeviceGray);
  assert.equal(calibrateComicBoxes(image, [panel(region)]), 1);
  assert.deepEqual(region.box, box(52, 30, 119, 52));
});

test("retains room for typesetting around bold anti-aliased glyphs rendered by MuPDF", () => {
  const rgb = mupdf.ColorSpace.DeviceRGB;
  const pixmap = new mupdf.Pixmap(rgb, [0, 0, 200, 100], false);
  const font = new mupdf.Font("Helvetica-Bold");
  const text = new mupdf.Text();
  const device = new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap);
  try {
    pixmap.clear(255);
    text.showString(font, [22, 0, 0, -22, 51, 49], "AB CD");
    device.fillText(text, mupdf.Matrix.identity, rgb, [0, 0, 0], 1);
    device.close();
    const region = dialogue();
    assert.equal(calibrateComicBoxes(Buffer.from(pixmap.asPNG()), [panel(region)]), 1);
    const [l, t, r, b] = region.box.map((n, i) => n / (i % 2 ? 10 : 5));
    assert.ok(l > 34 && t > 20 && r < 136 && b < 62);
    const pixels = pixmap.getPixels();
    let ink = 0;
    for (let y = 0; y < 100; y++) {
      for (let x = 0; x < 200; x++) {
        if (pixels[(y * 200 + x) * 3] >= 230) continue;
        ink++;
        assert.ok(x >= l + 2 && x < r - 2 && y >= t + 2 && y < b - 2);
      }
    }
    assert.ok(ink > 0 && ink <= (r - l) * (b - t) * 0.35);
  } finally {
    device.destroy();
    text.destroy();
    font.destroy();
    pixmap.destroy();
  }
});

test("handles upright vertical text and transparent white paper", () => {
  const region = { source: "字", kind: "caption", writingMode: "vertical-rl", box: box(74, 8, 106, 92) };
  const image = png(fill => {
    fill(0, 0, 200, 100, [0, 0, 0, 0]);
    for (const y of [19, 34, 63, 78]) fill(82, y, 98, y + 3, [0, 0, 0, 255]);
  }, mupdf.ColorSpace.DeviceRGB, true);
  assert.equal(calibrateComicBoxes(image, [panel(region)]), 1);
  assert.deepEqual(region.box, box(79, 16, 101, 84));
});

test("leaves uncertain pixel evidence, complex paper and frame outlines alone", () => {
  for (const [name, draw] of Object.entries({
    blank() {},
    speck: fill => fill(84, 39, 86, 41),
    distant: fill => fill(35, 33, 56, 49),
    dark: fill => fill(36, 21, 130, 60),
    dots(fill) {
      for (let y = 27; y < 56; y += 3) {
        for (let x = 45; x < 126; x += 3) fill(x, y, x + 1, y + 1);
      }
    },
    gray(fill) { fill(34, 20, 136, 62, 210); strokes(fill); },
    color(fill) { strokes(fill); fill(74, 33, 84, 49, [255, 190, 155]); },
    crossing(fill) { strokes(fill); fill(0, 36, 200, 39); },
    frame(fill) { fill(39, 25, 131, 57); fill(40, 26, 130, 56, 255); strokes(fill); },
  })) {
    const panels = [panel(dialogue())];
    assert.equal(calibrateComicBoxes(png(draw), panels), 0, name);
    assert.deepEqual(panels, [panel(dialogue())], name);
  }
});

test("avoids rotated text, artwork, overlapping annotations and strokes crossing panel or region limits", () => {
  const image = png(strokes);
  const clipped = { ...dialogue(), box: box(56, 24, 126, 58) };
  for (const panels of [
    [panel({ ...dialogue(), angle: 5 })],
    [panel({ ...dialogue(), lines: [{ angle: -10, text: "AB CD", box: box(39, 23, 130, 57) }] })],
    [panel({ ...dialogue(), kind: "sfx" })],
    [panel(dialogue()), panel({ ...dialogue(), box: box(110, 45, 150, 76) })],
    [{ box: box(55, 0, 200, 100), regions: [clipped] }],
    [panel(clipped), panel({ ...dialogue(), box: box(35, 24, 54, 58) })],
  ]) {
    const original = structuredClone(panels);
    assert.equal(calibrateComicBoxes(image, panels), 0);
    assert.deepEqual(panels, original);
  }
});
