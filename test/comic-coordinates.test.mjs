import assert from "node:assert/strict";
import test from "node:test";
import { repairCoordinates } from "../src/comic-coordinates.mjs";
import { reconcileReview } from "../src/comic-match.mjs";

const draft = { id: 10, box: [270, 444, 321, 465], kind: "dialogue", source: "Salut!", translation: "你好！", uncertain: false };
const page = (regions, box = [83, 347, 891, 631]) => ({ panels: [{ box, regions }] });

test("empty review placeholder restores its earlier box, source and translation, without mutating the raw response", () => {
  const review = page([{ ...draft, source: "", translation: "", box: null, lines: [], uncertain: true }]);
  const events = [];
  const result = repairCoordinates(review, page([draft]).panels, events);
  assert.deepEqual(result.panels[0].regions[0], { ...draft, uncertain: true });
  assert.equal(review.panels[0].regions[0].box, null);
  assert.equal(events[0].method, "draft-id");
});

test("complete word positions reconstruct line, region and panel without estimating widths", () => {
  const words = [{ text: "Sa", box: [270, 444, 280, 465] }, { text: "lut!", box: [281, 444, 321, 465] }];
  const row = { ...draft, box: null, lines: [{ text: draft.source, box: null, words }] };
  const events = [];
  const { panels: [panel] } = repairCoordinates(page([row], null), [], events);
  for (const part of [panel, panel.regions[0], panel.regions[0].lines[0]]) assert.deepEqual(part.box, draft.box);
  assert.deepEqual(events.map(e => e.method), ["words", "lines", "regions"]);
  words.pop();
  assert.throws(() => repairCoordinates(page([row]), [], []), /区域 10/);
});

test("renumbered boxes require a unique text match in the right panel", () => {
  const review = page([{ ...draft, id: 99, box: null }]);
  const events = [];
  repairCoordinates(review, page([draft]).panels, events);
  assert.equal(events[0].method, "draft-text");
  assert.throws(() => repairCoordinates(review, page([draft, { ...draft, id: 11 }]).panels, []), /坐标无效/);
  assert.throws(() => repairCoordinates(review, page([{ ...draft, box: [5, 5, 20, 20] }]).panels, []), /坐标无效/);
});

test("a complete reading can correct an uncertain clipped crop without remapping unrelated text", () => {
  const row = { ...draft, uncertain: true, box: [695, 129, 811, 259], source: "A long sentence about a small" };
  const review = { ...row, uncertain: false, box: [694, 185, 827, 302], source: row.source + " village" };
  const match = source => reconcileReview(page([row]).panels, page([{ ...review, source }]).panels);
  assert.deepEqual(match(review.source).missing, []);
  assert.deepEqual(match("Blackbirds perched on a fence in the park").missing, [10]);
});
