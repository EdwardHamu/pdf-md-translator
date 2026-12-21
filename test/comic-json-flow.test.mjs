import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PDFDocument } from "mupdf";
import { convertGenericPackageToMarkdown, readPdfDocument } from "../src/index.mjs";
import { resolveRuntimeOptions } from "../src/config.mjs";
import { exportMarkdownFromPackage } from "../src/agent-translator.mjs";
import { blockedItem, containsBlocked } from "../src/blocked-output.mjs";

function row(id, source = `word${id}`) {
  return { id, source, translation: "", uncertain: false, box: [100, id * 100, 500, id * 100 + 80], kind: "dialogue" };
}
function layout(regions, page = 1) {
  return JSON.stringify({ pages: [{ page, noText: !regions.length, panels: [{ box: [0, 0, 1000, 1000], regions }] }] });
}
async function fixture(t, statuses = ["PENDING"]) {
  const dir = await mkdtemp(path.join(tmpdir(), "comic-json-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pdf = new PDFDocument();
  for (const _ of statuses) {
    const page = pdf.addPage([0, 0, 100, 100], 0, {}, "");
    pdf.insertPage(-1, page);
    page.destroy();
  }
  const buf = pdf.saveToBuffer(), bytes = Buffer.from(buf.asUint8Array());
  buf.destroy(); pdf.destroy();
  const meta = readPdfDocument(bytes);
  const items = meta.pages.map((p, i) => ({ ...p, status: statuses[i], message: "" }));
  await writeFile(path.join(dir, "source.pdf"), bytes);
  await writeFile(path.join(dir, "pdf.json"), JSON.stringify(meta));
  await writeFile(path.join(dir, "items.json"), JSON.stringify(items));
  const calls = [], replies = [];
  t.mock.method(globalThis, "fetch", async (_url, request) => {
    calls.push(JSON.parse(request.body).messages);
    const content = replies.shift();
    assert.notEqual(content, undefined, "unexpected additional request");
    if (content instanceof Error) throw content;
    return Response.json({ choices: [{ message: { content } }] });
  });
  const read = async f => JSON.parse(await readFile(path.join(dir, f), "utf8"));
  const run = ({ comic, ...options } = {}) => convertGenericPackageToMarkdown(dir, {
    backend: "api", mode: "comic", apiKey: "fake", maxEdge: 128, ...options,
    comic: { regionRecognition: false, secondPassReview: false, tileScan: false, pixelCalibration: false, ...comic },
  });
  return { dir, calls, replies, run, read, item: async () => (await read("items.json"))[0] };
}

const blocked = "Blocked by content safety filters";

test("notice before the blocked verb: scan, export warning, retry and live isolation agree", async t => {
  const notice = "[Content safety filter notice: verbatim transcription of this page was blocked.]";
  const { dir, replies, run, read } = await fixture(t, ["PROCESSED", "PROCESSED"]);
  const items = await read("items.json");
  items[0].dst = notice + "\n\nSummary";
  items[1].dst = "A discussion of content safety filters and safety nets.";
  await writeFile(path.join(dir, "items.json"), JSON.stringify(items));
  assert.deepEqual(items.filter(blockedItem).map(i => i.page), [1]);
  assert.ok(containsBlocked("**CONTENT SAFETY\\nFILTER NOTICE**: blocked"));
  assert.ok(containsBlocked("Blocked by the content safety filter."));
  const out = path.join(dir, "test.md");
  assert.deepEqual((await exportMarkdownFromPackage(dir, out)).skippedBlockedPages, [1]);
  assert.equal((await readFile(out, "utf8")).trim(), items[1].dst);
  replies.push(JSON.stringify({ pages: [{ page: 1, markdown: notice }] }));
  await assert.rejects(run({ mode: "document", retryPages: "blocked" }), /第 1 页/);
  replies.push(JSON.stringify({ pages: [{ page: 1, markdown: "restored text" }] }));
  assert.equal((await run({ mode: "document", retryPages: "blocked" })).convertedCount, 1);
  assert.deepEqual((await exportMarkdownFromPackage(dir, out)).skippedBlockedPages, []);
  assert.match(await readFile(out, "utf8"), /^restored text/);
});

test("document isolates refused pages and never propagates their text as context", async t => {
  const { replies, run, calls, read } = await fixture(t, ["NONE", "NONE", "NONE"]);
  replies.push(JSON.stringify({ pages: [{ page: 1, markdown: "ok" },
    { page: 2, markdown: "partial [BLOCKED by content\nsafety filters.]" }] }),
    JSON.stringify({ pages: [{ page: 3, markdown: "after" }] }));
  await assert.rejects(run({ mode: "document", batchSize: 2 }), /第 2 页.*blocked by/);
  const items = await read("items.json");
  assert.deepEqual(items.map(i => i.status), ["PROCESSED", "PENDING", "PROCESSED"]);
  assert.equal(items[1].dst, undefined);
  assert.match(items[1].blockedError, /blocked by/);
  assert.doesNotMatch(JSON.stringify(calls[1]), /partial/);
  replies.push(JSON.stringify({ pages: [{ page: 2, markdown: "fixed" }] }));
  assert.equal((await run({ mode: "document", retryPages: "blocked" })).convertedCount, 1);
  assert.equal((await run({ mode: "document", retryPages: "blocked" })).convertedCount, 0);
  assert.deepEqual((await read("items.json")).map(i => i.dst), ["ok", "fixed", "after"]);
  assert.equal(calls.length, 3);
});

test("historical blocked results are pending before requests; blocked retry is scoped and one page at a time", async t => {
  const { dir, replies, run, read, calls } = await fixture(t, ["PROCESSED", "PENDING", "PROCESSED", "PROCESSED"]);
  const items = await read("items.json");
  items[0].message = blocked;
  items[2].dst = items[3].dst = "prefix " + blocked;
  await writeFile(path.join(dir, "items.json"), JSON.stringify(items));
  replies.push(new Error("interrupted"));
  await assert.rejects(run({ mode: "document", retryPages: "blocked" }), /interrupted/);
  assert.deepEqual((await read("items.json")).map(i => i.status), ["PROCESSED", "PENDING", "PENDING", "PENDING"]);
  replies.push(blocked, JSON.stringify({ pages: [{ page: 4, markdown: "fixed" }] }));
  await assert.rejects(run({ mode: "document", retryPages: "blocked" }), /第 3 页/);
  assert.equal(calls.length, 3);
  const after = await read("items.json");
  assert.deepEqual(after.slice(0, 2), items.slice(0, 2));
  assert.equal(after[3].dst, "fixed");
  assert.equal(after[3].blockedError, undefined);
});

test("comic refusal is not repaired or accepted as review fallback, and scoped retry skips its cached layout", async t => {
  const { replies, run, read, calls } = await fixture(t, ["NONE", "NONE"]);
  const comic = { secondPassReview: true };
  replies.push(layout([row(1)]), layout([row(1, blocked)]), layout([row(1)], 2), layout([row(1)], 2));
  await assert.rejects(run({ comic }), /blocked by content safety filters/);
  assert.equal(calls.length, 4);
  assert.deepEqual((await read("items.json")).map(i => i.status), ["PENDING", "PROCESSED"]);
  assert.equal((await read("logs/comic-report.json")).pages[0].status, "FAILED");
  replies.push(layout([row(1, "fresh")]), layout([row(1, "fresh")]));
  await run({ comic, retryPages: "blocked" });
  assert.equal(calls.length, 6);
  assert.equal((await read("items.json"))[0].blockedError, undefined);
});

test("archive exact unparseable OCR content before repairing controls and missing commas", async t => {
  const { dir, replies, run, item, calls } = await fixture(t);
  const raw = layout([row(1, "first\nline"), row(2)]).replace("\\n", "\n").replace("},{", "}{");
  replies.push(raw);
  await run();
  const { comic } = await item();
  assert.equal(calls.length, 1);
  assert.equal(comic.stats.jsonRepairs, 1);
  assert.equal(comic.panels[0].regions[0].source, "first\nline");
  assert.equal(await readFile(path.join(dir, comic.recovery.rawResponses[0]), "utf8"), raw);
});

test("a model can restore a missing separator without changing the data", async t => {
  const { replies, run, item, calls } = await fixture(t);
  const fixed = layout([]);
  replies.push(fixed.replace('"noText":true', '"noText"true'), fixed);
  await run();
  const { comic } = await item();
  assert.equal(calls.length, 2);
  assert.equal(comic.stats.jsonRepairs, 1);
  assert.equal(comic.recovery.events.at(-1).method, "model");
});

test("format model sees no images, cannot change source; next OCR retry uses original image", async t => {
  const { replies, run, item, calls } = await fixture(t);
  replies.push(layout([row(1)]).replace('"source":', '"source":@'), layout([row(1, "tampered")]), layout([row(1)]));
  await run();
  const { comic } = await item();
  assert.deepEqual(calls.map(c => c[1].content.filter(o => o.type === "image_url").length), [1, 0, 1]);
  assert.equal(comic.stats.jsonRetries, 1);
  assert.equal(comic.panels[0].regions[0].source, "word1");
  assert.ok(comic.recovery.events.some(e => e.action === "json-repair-rejected"));
});

test("invalid crop JSON splits recursively and joins results by ID under the original worker limit", async t => {
  const { replies, run, item, calls } = await fixture(t);
  const crop = ids => JSON.stringify({ pages: [{ page: 1, regions: ids.map(id => row(id, `new${id}`)) }] });
  replies.push(layout([row(1), row(2), row(3)]), '{"pages":[', '{"pages":[', crop([1]), crop([2]), crop([3]));
  await run({ comic: { regionRecognition: true, refineStrategy: "all" }, jsonRecovery: { retries: 0, modelRepair: false } });
  const { comic } = await item();
  assert.equal(calls.length, 6);
  assert.equal(comic.stats.jsonSplits, 2);
  assert.deepEqual(comic.panels[0].regions.map(r => r.source), ["new1", "new2", "new3"]);
});

test("unparseable review falls back to validated draft, strict policy and transport errors cannot silently pass", async t => {
  const { replies, run, item, read } = await fixture(t);
  const options = { comic: { secondPassReview: true }, jsonRecovery: { retries: 0, modelRepair: false } };
  replies.push(layout([row(1)]), '{"pages":[');
  await run(options);
  const { comic } = await item();
  assert.equal(comic.stats.reviewFallback, true);
  assert.equal(comic.panels[0].regions[0].uncertain, true);
  assert.deepEqual((await read("logs/comic-report.json")).pages[0].manualReviewIds, [1]);
  replies.push(layout([row(1)]), '{"pages":[');
  await assert.rejects(run({ ...options, force: true, jsonRecovery: { ...options.jsonRecovery, reviewFallback: false } }), /review JSON/);
  replies.push(new Error("authorization failed"));
  await assert.rejects(run(options), /authorization failed/);
});

test("retry selects only failed items or explicit pages, preserving other failures and unattempted pages", async t => {
  const { replies, run, read, calls } = await fixture(t, ["PENDING", "PENDING", "NONE"]);
  const broken = { retryPages: "failed", jsonRecovery: { retries: 0 } };
  replies.push("{", "{");
  await assert.rejects(run(broken), /第 1, 2 页/);
  const previous = await read("logs/comic-report.json");
  replies.push(layout([row(1)]));
  const one = await run({ retryPages: [1] });
  assert.equal(one.convertedCount, 1);
  assert.equal(one.comicSummary.failedPages, 1);
  assert.equal(one.comicSummary.pendingPages, 1);
  assert.deepEqual((await read("logs/comic-report.json")).pages[1], previous.pages[1]);
  replies.push(layout([row(1)], 2));
  assert.equal((await run(broken)).convertedCount, 1);
  assert.equal((await run(broken)).convertedCount, 0);
  assert.deepEqual((await read("items.json")).map(i => i.status), ["PROCESSED", "PROCESSED", "NONE"]);
  await assert.rejects(run({ retryPages: [4] }), /Invalid --pages/);
  assert.equal(calls.length, 4);
});

test("CLI policy can disable retries, model repair and draft fallback", () => {
  assert.deepEqual(resolveRuntimeOptions({ "json-retries": "0", "model-json-repair": false, "review-fallback": false }).jsonRecovery,
    { retries: 0, modelRepair: false, reviewFallback: false });
  assert.throws(() => resolveRuntimeOptions({ "json-retries": "4" }), /retries/);
});
