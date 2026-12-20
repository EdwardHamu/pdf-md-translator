import test from "node:test";
import assert from "node:assert/strict";
import * as mupdf from "mupdf";
import { DOMParser } from "@xmldom/xmldom";
import { renderEpubPage } from "../src/epub-page.mjs";

const full = [0, 0, 1000, 1000];
const base = { kind: "dialogue", uncertain: false, box: [100, 100, 900, 900], translation: "not the source" };
const region = {
  ...base, source: "  One  two!\n猫🐈",
  lines: [
    { text: "One two!", box: [200, 150, 750, 250], words: [
      { text: "One", box: [200, 150, 350, 250] }, { text: "two!", box: [400, 150, 750, 250] },
    ] },
    { text: "猫🐈", box: [300, 300, 400, 450] },
  ],
};

function render(regions, opts = {}) {
  return renderEpubPage({
    item: { page: 7, comic: { panels: [{ box: full, regions }] } }, width: 800, height: 1200,
    language: "ja", imageHref: "../images/p0007.png", ...opts,
  });
}

function parse(xhtml) {
  return new DOMParser({ onError: (_, message) => assert.fail(message) }).parseFromString(xhtml, "application/xml");
}
const spans = xhtml => Array.from(parse(xhtml).getElementsByTagName("span"), node =>
  `${node.getAttribute("class")} ${node.getAttribute("style")}`);
const text = xhtml => parse(xhtml).getElementsByTagName("body")[0].textContent;

test("default transparent page has a single selectable source layer with exact whitespace and responsive positions", () => {
  const { xhtml, counts } = render([region]);
  assert.deepEqual(counts, { words: 2, lines: 1, regions: 0, skipped: 0 });
  assert.equal(text(xhtml), region.source);
  assert.match(xhtml, /xmlns="http:\/\/www.w3.org\/1999\/xhtml" lang="ja" xml:lang="ja"/);
  assert.match(xhtml, /name="viewport" content="width=800, height=1200"/);
  assert.match(xhtml, /<img src="..\/images\/p0007.png" width="800" height="1200" alt="" \/>/);
  assert.match(xhtml, /user-select:text/);
  assert.match(xhtml, /\.transparent\{color:transparent/);
  assert.match(spans(xhtml)[0], /word transparent.*left:20%;top:15%;width:15%;height:10%/);
  assert.match(xhtml, /\.sheet img\{[^}]*width:100%;height:auto/);
  assert.match(xhtml, /\.sheet\{[^}]*max-width:66\.6666667vh/);
  assert.doesNotMatch(xhtml, /html,body\{[^}]*width:\d+px/);
  assert.doesNotMatch(xhtml, /not the source|<script|<link|class="paper"/);
});

test("preserves panel order, escapes attributes and XML text, drops invalid XML code points, skips unreadable text", () => {
  const panels = [
    { box: full, regions: [{ ...base, source: '<b> & "\'\u0000\ud800\r\n' }] },
    { box: full, regions: [{ ...base, source: "甲" }, { ...base, uncertain: true, source: "" }] },
  ];
  const { xhtml, counts } = render([], { item: { page: 1, comic: { panels } }, imageHref: '../images/a&".png' });
  assert.equal(text(xhtml), `<b> & "'��\r\n甲`);
  assert.match(xhtml, /src="..\/images\/a&amp;&quot;.png"/);
  assert.deepEqual(counts, { words: 0, lines: 0, regions: 2, skipped: 0 });
  assert.equal(spans(render([]).xhtml).length, 0);
});

test("coordinate level caps precision; a bad word falls back per line and a bad line per region", () => {
  const line = render([region], { coordinateLevel: "line" });
  assert.deepEqual(line.counts, { words: 0, lines: 2, regions: 0, skipped: 0 });
  assert.equal(text(line.xhtml), region.source);
  const coarse = render([region], { coordinateLevel: "region" });
  assert.equal(coarse.counts.regions, 1);
  assert.equal(text(coarse.xhtml), region.source);
  for (const change of [{ text: "too!" }, { box: full }, { box: [350, 150, 350, 200] }, { box: null }]) {
    const bad = structuredClone(region);
    Object.assign(bad.lines[0].words[1], change);
    const { counts, xhtml } = render([bad]);
    assert.deepEqual(counts, line.counts);
    assert.equal(text(xhtml), region.source);
  }
  for (const change of [{ text: "犬" }, { box: [1, 1, 5, 5] }, { box: undefined }]) {
    const bad = structuredClone(region);
    Object.assign(bad.lines[1], change);
    const { counts, xhtml } = render([bad]);
    assert.deepEqual(counts, coarse.counts);
    assert.equal(text(xhtml), region.source);
  }
});

test("debug spans inherit rotation and writing mode, allowing explicit line overrides", () => {
  const rotated = structuredClone(region);
  Object.assign(rotated, { angle: 90, writingMode: "vertical-lr" });
  Object.assign(rotated.lines[1], { angle: -15, writingMode: "horizontal-tb" });
  const { xhtml } = render([rotated], { textMode: "debug", width: 1000, height: 1000 });
  assert.match(spans(xhtml)[0], /word debug.*left:22\.5%;top:12\.5%;width:10%;height:15%.*vertical-lr.*rotate\(90deg\)/);
  assert.match(spans(xhtml)[2], /line debug.*horizontal-tb.*rotate\(-15deg\)/);
  assert.match(xhtml, /\.debug\{.*rgba/);
  assert.doesNotMatch(xhtml, /NaN|Infinity/);
});

test("automatic typography estimates CJK columns, explicit breaks and line spacing; switches are independent", () => {
  const tall = { ...base, box: [100, 100, 200, 700], source: "縦書き\n二列目" };
  const auto = spans(render([tall]).xhtml)[0];
  assert.match(auto, /writing-mode:vertical-rl;/);
  const [, em, lineHeight] = auto.match(/font-size:([\d.]+)em;line-height:([\d.]+)/);
  assert.ok(Math.abs(100 * Number(em) * Number(lineHeight) - 40) < 0.001);
  assert.doesNotMatch(auto, /font-size:0\.16em/);
  const fixed = spans(render([tall], { autoFontSize: false, autoWritingMode: false }).xhtml)[0];
  assert.match(fixed, /writing-mode:horizontal-tb;font-size:0\.16em/);
  const explicit = spans(render([{ ...tall, writingMode: "vertical-lr" }], { autoWritingMode: false }).xhtml)[0];
  assert.match(explicit, /writing-mode:vertical-lr/);
});

test("replace adds a backing only over safe white paper; never alters the image or duplicates the text", () => {
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 100, 100], false);
  try {
    const opts = { textMode: "replace", width: 100, height: 100, pixmap };
    const entry = { ...base, source: "Hello" };
    pixmap.clear(255);
    pixmap.getPixels().fill(0, 40 * 300 + 120, 40 * 300 + 150);
    const before = Buffer.from(pixmap.getPixels());
    const safe = render([entry], opts);
    assert.deepEqual(safe.counts, { words: 0, lines: 0, regions: 1, skipped: 0 });
    assert.match(safe.xhtml, /class="paper" style="left:10%;top:10%;width:80%;height:80%"/);
    assert.match(safe.xhtml, /class="ocr region replace"/);
    assert.equal(text(safe.xhtml), entry.source);
    assert.deepEqual(Buffer.from(pixmap.getPixels()), before);
    function unsafe(regions) {
      const { counts, xhtml } = render(regions, opts);
      assert.equal(counts.skipped, regions.length);
      assert.equal(counts.regions, regions.length);
      assert.doesNotMatch(xhtml, /class="paper"/);
      assert.match(xhtml, /class="ocr region transparent"/);
      assert.equal(text(xhtml), regions.map(r => r.source).join(""));
    }
    unsafe([entry, { ...entry, box: [100, 100, 200, 200] }]);
    for (const change of [{ uncertain: true }, { kind: "sfx" }, { kind: "other" }, { source: "a".repeat(1000) }]) {
      unsafe([{ ...entry, ...change }]);
    }
    pixmap.getPixels()[20 * 300 + 60] = 0; // colored interior
    unsafe([entry]);
    pixmap.getPixels()[20 * 300 + 60] = 255;
    pixmap.getPixels().fill(0, 10 * 300 + 60, 10 * 300 + 63); // ink touches rim
    unsafe([entry]);
    pixmap.clear(0);
    unsafe([entry]);
    pixmap.clear(255);
    unsafe([entry]);
  } finally {
    pixmap.destroy();
  }
});

test("bad dimensions, nonlocal resources and invalid region coordinates are rejected", () => {
  assert.throws(() => render([], { height: 0 }), /dimensions/);
  for (const imageHref of ["https://example.invalid/page.png", "//example.invalid/image", "data:image/png,abc"]) {
    assert.throws(() => render([], { imageHref }), /relative/);
  }
  assert.throws(() => render([{ ...region, box: [5, 5, 0, 0] }]), /region box/);
});
