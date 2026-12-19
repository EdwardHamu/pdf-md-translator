import assert from "node:assert/strict";
import test from "node:test";
import { scanComicTiles } from "../src/comic-tiles.mjs";

const panel = (regions = []) => ({ box: [0, 0, 1000, 1000], regions });
const text = (source, box, tile = 1) => ({ tile, box, source, translation: "", uncertain: false, kind: "dialogue" });
const scan = (panels, regions, options = {}) => scanComicTiles({
  page: 7, panels, readingDirection: "ltr", image: async name => name,
  request: async () => ({ page: 7, regions }), ...options,
});

test("four overlapping crops form one independent request with a single-page schema", async () => {
  const prior = { id: 4, source: "PRIVATE DRAFT", box: [0, 0, 50, 50] };
  const panels = [panel([prior])];
  const crops = [];
  let requests = 0;
  const added = await scan(panels, [], {
    targetLang: "中文",
    async image(name, box, edge) {
      assert.equal(name, `-tile-${crops.length + 1}`);
      assert.equal(edge, 2048);
      crops.push(box);
      return `${name}.png`;
    },
    async request(stage, task, paths, schema) {
      requests++;
      assert.equal(stage, "tiles");
      assert.deepEqual(paths, [1, 2, 3, 4].map(i => `-tile-${i}.png`));
      assert.doesNotMatch(task, /PRIVATE DRAFT/);
      assert.match(task, /局部.*1000/);
      assert.match(task, /不输出.*lines.*words/);
      const pages = schema.properties.pages;
      assert.equal(pages.maxItems, 1);
      assert.deepEqual(pages.items.required, ["page", "regions"]);
      const item = pages.items.properties.regions.items;
      assert.deepEqual([...item.required].sort(), ["box", "kind", "source", "tile", "translation", "uncertain"]);
      assert.equal(item.additionalProperties, false);
      return { page: 7, regions: [{ ...text("  きゃ  ", [100, 200, 300, 400], 4), translation: " 呀 ", kind: "sfx" }] };
    },
  });
  assert.equal(requests, 1);
  assert.deepEqual(crops, [[0, 0, 600, 600], [400, 0, 1000, 600], [0, 400, 600, 1000], [400, 400, 1000, 1000]]);
  assert.deepEqual(added, [5]);
  assert.deepEqual(panels[0].regions, [prior, { id: 5, box: [460, 520, 580, 640], kind: "sfx", source: "きゃ", translation: "呀", uncertain: false }]);
});

test("merge geometry and normalized text across tiles, retaining distant repetitions and complete readings", async () => {
  const prior = { id: 8, source: "Hello!", box: [60, 60, 120, 120] };
  const panels = [panel([prior])];
  const rows = [
    text("wrong OCR", [105, 105, 195, 195]),
    text(" ＨＥＬ ＬＯ ", [160, 100, 260, 200]),
    text("Hello!", [600, 100, 700, 200]),
    text("HELLO", [100, 300, 200, 400]),
    text("world", [800, 800, 1000, 900]),
    text("Hello world", [50, 800, 360, 900], 2),
    text("Hello world", [52, 132, 362, 232], 4),
  ];
  assert.deepEqual(await scan(panels, rows), [9, 10, 11]);
  assert.equal(panels[0].regions[0], prior);
  assert.deepEqual(panels[0].regions.map(r => r.source), ["Hello!", "Hello!", "HELLO", "Hello world"]);
  assert.deepEqual(await scan(panels, rows), []);
});

for (const readingDirection of ["ltr", "rtl"]) {
  test(`insert by ${readingDirection} order into the nearest panel even in a gutter`, async () => {
    const prior = { id: 1, source: "center", box: [220, 80, 280, 130] };
    const panels = [
      { box: [0, 0, 1000, 250], regions: [] },
      { box: [0, 300, 1000, 1000], regions: [] },
    ];
    panels[0].regions.push(prior);
    const rows = [
      text("right", [550, 150, 650, 220]), text("left", [100, 140, 200, 230]),
      text("below", [600, 150, 700, 250], 3), text("gap", [150, 470, 250, 490]),
    ];
    await scan(panels, rows, { readingDirection });
    assert.deepEqual(panels[0].regions.map(r => r.source), readingDirection === "ltr" ? ["left", "center", "right"] : ["right", "center", "left"]);
    assert.deepEqual(panels[1].regions.map(r => r.source), ["gap", "below"]);
  });
}

test("no invented regions on an empty page; IDs safely wrap past MAX_SAFE_INTEGER", async () => {
  const panels = [panel()];
  assert.deepEqual(await scan(panels, []), []);
  assert.deepEqual(await scan(panels, [{ ...text("  ", [1, 1, 2, 2]), uncertain: true }]), []);
  assert.deepEqual(panels, [panel()]);
  panels[0].regions.push({ id: 1, source: "a", box: [0, 0, 5, 5] }, { id: Number.MAX_SAFE_INTEGER, source: "b", box: [10, 0, 15, 5] });
  assert.deepEqual(await scan(panels, [{ ...text("x", [100, 100, 200, 200]), translation: "ignored" }]), [2]);
  assert.equal(panels[0].regions.at(-1).translation, "");
});

test("reject wrong pages and malformed batches before making any changes", async () => {
  const panels = [panel()];
  const good = text("valid", [50, 50, 100, 100]);
  for (const result of [{ page: 8, regions: [good] }, { pages: [{ page: 7, regions: [] }] }, { page: 7, regions: null }]) {
    await assert.rejects(scan(panels, [], { request: async () => result }));
  }
  for (const bad of [
    { tile: 0 }, { tile: 5 }, { tile: 1.1 }, { tile: "1" }, { box: [0, 0, 1001, 400] }, { box: [50, 0, 50, 100] },
    { box: [0, NaN, 10, 20] }, { box: [1, 2, 3] }, { kind: "bad" }, { source: 1 }, { translation: null }, { uncertain: 0 }, { source: "" },
  ]) {
    await assert.rejects(scan(panels, [good, { ...good, ...bad }]));
  }
  await assert.rejects(scan(panels, [good], { targetLang: "中文" }));
  assert.deepEqual(panels, [panel()]);
});
