import test from "node:test";
import assert from "node:assert/strict";
import { duplicateRegion, reconcileReview } from "../src/comic-match.mjs";

const left = [20, 40, 120, 100], right = [120, 40, 220, 100], both = [20, 40, 220, 100];
const row = (id, source, box = left, extra = {}) => ({ id, box, source, kind: "dialogue", translation: "", uncertain: false, ...extra });
const panel = (...regions) => ({ box: [0, 0, 1000, 1000], regions });
const reconcile = (draft, review) => reconcileReview([panel(...draft)], [panel(...review)]);
const ids = result => result.panels.flatMap(p => p.regions.map(r => r.id));
const event = (action, id, into) => ({ action, id, into });

function checkDuplicate(a, b, expected) {
  assert.equal(duplicateRegion(a, b), expected);
  assert.equal(duplicateRegion(b, a), expected);
}

test("reconcile a renumbered review without mutating inputs or discarding reviewed metadata", () => {
  const draft = [panel(row(7, "Hello!")), panel()];
  const review = [panel(), panel(row(30, "ＨＥＬ ＬＯ", [22, 38, 122, 102], {
    translation: "你好", lines: [{ text: "ＨＥＬ ＬＯ", box: [22, 38, 122, 102] }],
  }))];
  const before = structuredClone({ draft, review });
  const result = reconcileReview(draft, review);
  assert.deepEqual(result, { panels: [panel(), panel({ ...review[1].regions[0], id: 7 })], missing: [], events: [event("remapped", 30, 7)] });
  result.panels[1].regions[0].lines[0].box[0] = 0;
  assert.deepEqual({ draft, review }, before);
});

test("handle swapped and cyclic IDs across panel boundaries in reviewed reading order", () => {
  const a = row(1, "go!"), b = row(2, "go!", right), c = row(3, "Third", [20, 300, 120, 400]);
  const result = reconcileReview([panel(a, b), panel(c)], [panel({ ...c, id: 1 }), panel({ ...b, id: 3 }, { ...a, id: 2 })]);
  assert.deepEqual(result.panels, [panel(c), panel(b, a)]);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.events, [event("remapped", 1, 3), event("remapped", 3, 2), event("remapped", 2, 1)]);
  assert.deepEqual(ids(reconcile([a, b], [{ ...b, id: 1 }, { ...a, id: 2 }])), [2, 1]);
});

test("reserve missing IDs and novel IDs, including on safe integer wraparound", () => {
  const prior = [row(1, "Alpha"), row(2, "Beta", right)];
  const review = [row(1, "Novel", [500, 500, 600, 600]), row(3, "Gamma", [0, 600, 70, 700]), row(Number.MAX_SAFE_INTEGER, "Alpha")];
  const result = reconcile(prior, review);
  assert.deepEqual(ids(result), [4, 3, 1]);
  assert.deepEqual(result.missing, [2]);
  assert.deepEqual(result.events, [event("remapped", 1, 4), event("remapped", Number.MAX_SAFE_INTEGER, 1)]);
  assert.deepEqual(result.panels[0].regions.map(r => r.source), ["Novel", "Gamma", "Alpha"]);
  const collision = reconcile(prior, [row(2, "Novel", [500, 500, 600, 600])]);
  assert.deepEqual(collision.missing, [1, 2]);
  assert.deepEqual(ids(collision), [3]);
});

test("combine several drafts into one review with a stable or renumbered anchor", () => {
  const rows = [row(6, "First", left), row(4, "Second", right), row(8, "Third!", [220, 40, 320, 100])];
  for (const id of [4, 90]) {
    const result = reconcile(rows, [row(id, "First, second, third!", [20, 40, 320, 100])]);
    const [anchor] = ids(result);
    if (id === 4) assert.equal(anchor, 4);
    assert.ok([4, 6, 8].includes(anchor));
    assert.deepEqual(result.missing, []);
    assert.deepEqual(result.events.filter(e => e.action === "merged"), rows.filter(r => r.id !== anchor).map(r => event("merged", r.id, anchor)));
  }
});

test("multi-line tile fragments with gaps and OCR errors are covered by the full reading", () => {
  const full = row(1, "Northbound trains depart at noon. Southbound trains return by sunset. Tickets must be purchased in advance.", [73, 53, 948, 81]);
  const a = row(19, "Northbound trains depurt Southbound trains return Tickets must be purchased", [73.2, 48, 600, 70.8]);
  const b = row(21, "depart at noon return by sunsat purchased in advance", [400, 48, 895, 70.8]);
  checkDuplicate(a, full, true);
  checkDuplicate(b, full, true);
  checkDuplicate(a, b, false);
  const result = reconcile([a, full, b], [full]);
  assert.deepEqual(result, { panels: [panel(full)], missing: [], events: [event("merged", 19, 1), event("merged", 21, 1)] });
});

test("review duplicates retain the complete reading and refer to its final ID", () => {
  const full = row(37, "Hello world", both, { translation: "你好世界" });
  const result = reconcileReview([panel(row(1, "Hello world", both))], [panel(row(1, "Hello")), panel(full, row(95, "World", right))]);
  assert.deepEqual(result.panels, [panel(), panel({ ...full, id: 1 })]);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.events, [event("remapped", 37, 1), event("duplicate", 1, 1), event("duplicate", 95, 1)]);
});

test("prefer a confident review duplicate over a tentative one", () => {
  const first = row(5, "Greetings", left, { uncertain: true });
  const other = row(10, "GREETINGS!", [21, 41, 121, 101]);
  const result = reconcile([], [first, other]);
  assert.deepEqual(result.panels, [panel(other)]);
  assert.deepEqual(result.events, [event("duplicate", 5, 10)]);
});

test("distant repetitions, short substrings, unrelated overlapping text and unreadable rows survive", () => {
  const short = row(1, "Oh!"), another = row(2, "Oh!", [50, 40, 150, 100]);
  const full = row(3, "Oh, what a surprise!", both);
  const unrelated = row(4, "A new day", both);
  const empty = row(5, "", both, { uncertain: true });
  const rows = [short, another, full, unrelated, empty];
  checkDuplicate(short, another, false);
  checkDuplicate(short, full, false);
  checkDuplicate(short, { ...short, box: right }, false);
  checkDuplicate(full, empty, false);
  assert.deepEqual(reconcile(rows, rows), { panels: [panel(...rows)], events: [], missing: [] });
  assert.deepEqual(reconcile(rows, [full]).missing, [1, 2, 4, 5]);
});

test("one occurrence cannot cover two neighboring repeated phrases", () => {
  const result = reconcile([row(1, "Wait!"), row(2, "Wait!", right)], [row(1, "Wait for me", both)]);
  assert.deepEqual(result.missing, [2]);
  assert.deepEqual(result.events, []);
});

test("a more complete draft is not covered by a new clipped or tiny nested reading", () => {
  const full = row(1, "It's time to go!", both);
  const partial = row(2, "It's time", left);
  assert.deepEqual(reconcile([full], [partial]).missing, [1]);
  checkDuplicate(full, { ...partial, box: [21, 41, 40, 45] }, false);
  assert.deepEqual(reconcile([partial], [{ ...full, box: [100, 40, 320, 100] }]).missing, [2]);
});

test("allow local OCR corrections and fuzzy ID recovery, never use translation as source evidence", () => {
  const before = row(1, "The morning train", left, { translation: "same" });
  const corrected = row(7, "The monning train", left, { translation: "changed" });
  assert.deepEqual(ids(reconcile([before], [corrected])), [1]);
  assert.deepEqual(reconcile([before], [row(1, "Completely fixed")]).missing, []);
  assert.deepEqual(reconcile([before], [row(7, "Unrelated", left, { translation: "same" })]).missing, [1]);
});

test("empty pages and missing IDs retain draft order", () => {
  assert.deepEqual(reconcile([], []), { panels: [panel()], missing: [], events: [] });
  assert.deepEqual(reconcile([row(8, "One"), row(3, "Two", right)], []), { panels: [panel()], missing: [8, 3], events: [] });
});
