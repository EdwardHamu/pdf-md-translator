import assert from "node:assert/strict";
import test from "node:test";
import { normalizeComicOptions, resolveRuntimeOptions } from "../src/config.mjs";

test("document is still the default and ignores comic rendering and typesetting", () => {
  const opts = resolveRuntimeOptions({}, {
    batchSize: 3, maxEdge: 1440, comic: { maxEdge: 5000, typeset: true },
  });
  assert.equal(opts.mode, "document");
  assert.equal(opts.batchSize, 3);
  assert.equal(opts.maxEdge, 1440);
  assert.equal(opts.typeset, false);
});

test("comic conversion is single-page and does not inherit document maxEdge", () => {
  const opts = resolveRuntimeOptions({ mode: "comic", "batch-size": "7" }, { maxEdge: 1920 });
  assert.equal(opts.batchSize, 1);
  assert.equal(opts.maxEdge, 4096);
  assert.deepEqual(opts.comic, {
    readingDirection: "auto",
    detectHandwriting: true,
    detectOutsideBubbleText: true,
    detectSoundEffects: true,
    regionRecognition: true,
    refineStrategy: "auto",
    regionBatchSize: 6,
    concurrency: 2,
    tileScan: true,
    refineReviewAdditions: true,
    pixelCalibration: true,
    stageCache: true,
    secondPassReview: true,
    markUncertainText: true,
  });
});

test("comic settings honor false toggles and CLI overrides", () => {
  const config = {
    mode: "comic",
    comic: { maxEdge: 3600, typeset: true, readingDirection: "rtl", secondPassReview: false },
  };
  const defaults = resolveRuntimeOptions({}, config);
  assert.equal(defaults.maxEdge, 3600);
  assert.equal(defaults.typeset, true);
  assert.equal(defaults.comic.readingDirection, "rtl");
  const opts = resolveRuntimeOptions({
    "max-edge": "4800", "reading-direction": "ltr", typeset: false, target: "中文", force: true,
  }, config);
  assert.equal(opts.maxEdge, 4800);
  assert.equal(opts.typeset, false);
  assert.equal(opts.targetLang, "中文");
  assert.equal(opts.force, true);
  assert.deepEqual(opts.comic, {
    ...normalizeComicOptions(), readingDirection: "ltr", secondPassReview: false,
  });
});

test("comic refinement supports config settings and CLI overrides at both limits", () => {
  const config = { mode: "comic", comic: {
    refineStrategy: "all", regionBatchSize: 1, concurrency: 1,
    tileScan: true, refineReviewAdditions: true, pixelCalibration: true, stageCache: true,
  } };
  assert.deepEqual(resolveRuntimeOptions({}, config).comic, { ...normalizeComicOptions(), ...config.comic });
  const { comic } = resolveRuntimeOptions({
    "refine-strategy": "auto", "region-batch-size": "12", concurrency: "8",
    "tile-scan": false, "refine-review-additions": false, "pixel-calibration": false, "stage-cache": false,
  }, config);
  assert.deepEqual(comic, {
    ...normalizeComicOptions(), refineStrategy: "auto", regionBatchSize: 12, concurrency: 8,
    tileScan: false, refineReviewAdditions: false, pixelCalibration: false, stageCache: false,
  });
  assert.deepEqual(resolveRuntimeOptions({}, { mode: "comic", comic }).comic, comic);
});

test("comic refinement rejects invalid settings and missing CLI values", () => {
  for (const [key, values] of Object.entries({
    refineStrategy: ["none", true], regionBatchSize: [0, 13, 2.5, "3"], concurrency: [0, 9, 1.5, "2"],
    tileScan: [1], refineReviewAdditions: ["false"], pixelCalibration: [0], stageCache: ["true"],
  })) {
    for (const value of values) {
      assert.throws(() => normalizeComicOptions({ [key]: value }), new RegExp(key));
    }
  }
  for (const flag of ["region-batch-size", "concurrency", "refine-strategy"]) {
    for (const value of [true, "bad"]) {
      assert.throws(() => resolveRuntimeOptions({ [flag]: value }), new RegExp(`--${flag}`));
    }
  }
});

test("invalid mode, comic direction, toggles and edge fail early", () => {
  assert.throws(() => resolveRuntimeOptions({ mode: "other" }), /--mode/);
  assert.throws(() => normalizeComicOptions({ readingDirection: "vertical" }), /readingDirection/);
  assert.throws(() => normalizeComicOptions({ markUncertainText: "false" }), /markUncertainText/);
  assert.throws(() => resolveRuntimeOptions({ mode: "comic", "max-edge": "0" }), /maxEdge/);
});
