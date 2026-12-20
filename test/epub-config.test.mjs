import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { normalizeEpubOptions, resolveRuntimeOptions } from "../src/config.mjs";

test("EPUB defaults match the example and do not affect ordinary runs", async () => {
  const example = JSON.parse(await readFile(new URL("../config.example.json", import.meta.url), "utf8"));
  const defaults = normalizeEpubOptions();
  assert.deepEqual(defaults, { ...example.epub, readingDirection: "auto", maxEdge: 4096, sourceTitle: "" });
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.textSource, "original");
  assert.equal(defaults.textMode, "transparent");
  assert.equal(defaults.coordinateLevel, "word");
  const opts = resolveRuntimeOptions({}, example);
  assert.deepEqual(opts.epub, defaults);
  assert.equal(opts.mode, "comic");
  assert.deepEqual(opts.ocrPdf, { enabled: true, coordinateLevel: "word", out: "" });
  assert.deepEqual(example.ocrPdf, opts.ocrPdf);
});

test("translation defaults to off and CLI target flags override config in every mode", () => {
  const config = { targetLang: "中文" };
  for (const flags of [{}, { mode: "comic" }, { epub: true }]) {
    assert.equal(resolveRuntimeOptions(flags).targetLang, null);
    assert.equal(resolveRuntimeOptions(flags, config).targetLang, "中文");
    assert.equal(resolveRuntimeOptions({ ...flags, target: "fr" }, config).targetLang, "fr");
    assert.equal(resolveRuntimeOptions({ ...flags, target: false }, config).targetLang, null);
    assert.throws(() => resolveRuntimeOptions({ ...flags, target: true }, config), /--target/);
  }
});

test("standalone EPUB export implies comic OCR and keeps original text even when translating", () => {
  const config = { mode: "document", targetLang: "中文", comic: { typeset: true, readingDirection: "rtl", maxEdge: 3200 } };
  const opts = resolveRuntimeOptions({ epub: true }, config);
  assert.equal(opts.mode, "comic");
  assert.equal(opts.epub.enabled, true);
  assert.equal(opts.batchSize, 1);
  assert.equal(opts.targetLang, "中文");
  assert.equal(opts.epub.textSource, "original");
  assert.equal(opts.typeset, false);
  assert.equal(opts.epub.readingDirection, "rtl");
  assert.equal(opts.epub.maxEdge, 3200);
  assert.equal(resolveRuntimeOptions({ epub: true, typeset: true }, config).targetLang, "中文");
  assert.throws(() => resolveRuntimeOptions({ epub: true, mode: "document" }), /--mode comic/);
});

test("EPUB CLI overrides, shared rendering settings and --no-epub", () => {
  const config = {
    targetLang: "es",
    epub: { enabled: true, textMode: "replace", title: "old", imageFormat: "jpeg", validate: false },
  };
  const opts = resolveRuntimeOptions({
    epub: true, "reading-direction": "ltr", "max-edge": "3000", "text-mode": "debug", "coordinate-level": "line",
    "epub-out": "custom.epub", title: "漫画", author: "作者", language: "ja",
  }, config);
  assert.equal(opts.mode, "comic");
  assert.equal(opts.targetLang, "es");
  assert.equal(resolveRuntimeOptions({ target: false }, config).targetLang, null);
  assert.equal(opts.comic.readingDirection, "ltr");
  assert.equal(opts.maxEdge, 3000);
  assert.deepEqual(opts.epub, {
    ...normalizeEpubOptions(), enabled: true, imageFormat: "jpeg", validate: false,
    readingDirection: "ltr", maxEdge: 3000, textMode: "debug", coordinateLevel: "line",
    out: "custom.epub", title: "漫画", author: "作者", language: "ja",
  });
  const off = resolveRuntimeOptions({}, config);
  assert.equal(off.epub.enabled, false);
  assert.equal(off.mode, "document");
  assert.equal(off.targetLang, "es");
});

test("comic OCR PDF is independent of legacy EPUB settings and export toggles", () => {
  const config = { mode: "comic", epub: { enabled: true, coordinateLevel: "region" } };
  const opts = resolveRuntimeOptions({}, config);
  assert.equal(opts.epub.enabled, false);
  assert.deepEqual(opts.ocrPdf, { enabled: true, coordinateLevel: "word", out: "" });
  assert.equal(resolveRuntimeOptions({ mode: "document" }, config).ocrPdf.enabled, false);
  config.ocrPdf = { enabled: false, coordinateLevel: "line", out: "book.pdf" };
  assert.deepEqual(resolveRuntimeOptions({}, config).ocrPdf, config.ocrPdf);
  assert.deepEqual(resolveRuntimeOptions({ "ocr-pdf": true, "coordinate-level": "region", "ocr-out": "new.pdf" }, config).ocrPdf,
    { enabled: true, coordinateLevel: "region", out: "new.pdf" });
  for (const flags of [{ "coordinate-level": true }, { "coordinate-level": "char" }, { "ocr-out": "out.epub" }, { "ocr-out": true }]) {
    assert.throws(() => resolveRuntimeOptions(flags, config), /--coordinate-level|--ocr-out/);
  }
  assert.throws(() => resolveRuntimeOptions({}, { ocrPdf: { enabled: "yes" } }), /ocrPdf.enabled/);
});

test("invalid EPUB settings fail before conversion", () => {
  for (const [key, value] of Object.entries({
    enabled: "yes", layout: "flow", textSource: "translated", textMode: "hidden", coordinateLevel: "glyph",
    imageFormat: "gif", imageQuality: 101, maxEdge: -1, readingDirection: "vertical", language: "not a tag",
    title: true, author: 4, validate: "no", autoWritingMode: 0, generateToc: "false", out: "book.pdf",
  })) {
    assert.throws(() => normalizeEpubOptions({ [key]: value }), new RegExp(key));
  }
});
