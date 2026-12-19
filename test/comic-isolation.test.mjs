import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PDFDocument } from "mupdf";
import { convertGenericPackageToMarkdown, readPdfDocument } from "../src/index.mjs";

async function fixture(t, count = 2) {
  const dir = await mkdtemp(path.join(tmpdir(), "comic-isolation-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pdf = new PDFDocument();
  for (let n = 0; n < count; n++) {
    const page = pdf.addPage([0, 0, 200, 200], 0, {}, "");
    pdf.insertPage(-1, page);
    page.destroy();
  }
  const saved = pdf.saveToBuffer();
  const bytes = Buffer.from(saved.asUint8Array());
  saved.destroy();
  pdf.destroy();
  const meta = readPdfDocument(bytes);
  const items = meta.pages.map(page => ({ ...page, message: "", status: "PENDING" }));
  await writeFile(path.join(dir, "source.pdf"), bytes);
  await writeFile(path.join(dir, "pdf.json"), JSON.stringify(meta));
  await writeFile(path.join(dir, "items.json"), JSON.stringify(items));
  const read = async file => JSON.parse(await readFile(path.join(dir, file), "utf8"));
  const convert = (force = false, onProgress = null) => convertGenericPackageToMarkdown(dir, {
    onProgress,
    mode: "comic", backend: "api", apiKey: "test", baseUrl: "https://mock.invalid", maxEdge: 200, force,
    comic: { regionRecognition: false, secondPassReview: false, tileScan: false, pixelCalibration: false },
  });
  return { convert, items: () => read("items.json"), report: () => read("logs/comic-report.json") };
}

function layout(page, source, uncertain = false) {
  const region = { id: 1, kind: "dialogue", box: [100, 100, 400, 300], source, translation: "", uncertain };
  const panels = [{ box: [0, 0, 1000, 1000], regions: [region] }];
  const content = JSON.stringify({ pages: [{ page, noText: false, panels }] });
  return Response.json({ choices: [{ message: { content } }] });
}

test("failed pages are reported incrementally; later pages commit and survive resume", async t => {
  const { items, report, convert } = await fixture(t, 3);
  const first = new Error("broken page one");
  const replies = [first, layout(2, "second", true), new Error("broken page three"), layout(1, "first"), layout(3, "third")];
  let interim;
  t.mock.method(globalThis, "fetch", async () => {
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    if (!interim) interim = await report();
    return reply;
  });
  const events = [];
  await assert.rejects(convert(false, p => events.push(p)), err => {
    assert.ok(err instanceof AggregateError);
    assert.match(err.message, /1, 3.*broken page one.*comic-report\.json/);
    assert.match(err.cause.message, /broken page one/);
    assert.equal(err.errors.length, 2);
    return true;
  });
  assert.deepEqual(events.map(p => p.event), ["plan", "start", "failed", "start", "success", "start", "failed"]);
  assert.equal(events[2].error, "broken page one");
  assert.equal(events[4].batchStart, 2);
  assert.equal(events[4].completedPages, 1);
  assert.equal(events[4].failedCount, 1);
  assert.deepEqual(interim.pages.map(p => p.status), ["FAILED", "PENDING", "PENDING"]);
  assert.deepEqual((await items()).map(item => item.status), ["PENDING", "PROCESSED", "PENDING"]);
  const failed = await report();
  assert.equal(failed.summary.failedPages, 2);
  assert.match(failed.pages[2].error, /broken page three/);
  const second = failed.pages[1];
  assert.equal(second.page, 2);
  assert.deepEqual(second.uncertainIds, [1]);
  assert.deepEqual(second.manualReviewIds, [1]);
  assert.equal(second.stats.requests, 1);
  const { recovery } = (await items())[1].comic;
  assert.deepEqual(second.events, recovery.events);
  assert.deepEqual(second.responses, recovery.responses);

  const resumed = await convert(false, p => events.push(p));
  assert.deepEqual(events[7].byBackend, { api: 1 });
  assert.equal(events[7].totalPending, 2);
  assert.equal(events.at(-1).completedPages, 3);
  assert.equal(events.at(-1).convertedCount, 2);
  assert.equal(resumed.convertedCount, 2);
  assert.match(resumed.comicReportPath, /comic-report\.json$/);
  const completed = await report();
  assert.deepEqual(completed.pages[1], second);
  assert.deepEqual(completed.summary, resumed.comicSummary);
  assert.equal(completed.summary.processedPages, 3);
  assert.equal(completed.summary.failedPages, 0);
  assert.equal(completed.summary.uncertainRegions, 1);
  assert.equal((await convert()).convertedCount, 0);
  assert.deepEqual(await report(), completed);
  assert.equal(replies.length, 0);
});

test("failed forced refresh keeps old data without using it as context or skipping a retry", async t => {
  const { items, convert } = await fixture(t);
  const prompts = [];
  const replies = [layout(1, "OLD-CONTEXT"), layout(2, "second"), new Error("failed refresh"), layout(2, "updated"), layout(1, "fixed")];
  t.mock.method(globalThis, "fetch", async (_, { body }) => {
    prompts.push(JSON.parse(body).messages[1].content[0].text);
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply;
  });
  await convert();
  const [original] = await items();
  await assert.rejects(convert(true), /failed refresh/);
  const [pending, updated] = await items();
  assert.deepEqual(pending, { ...original, status: "PENDING" });
  assert.match(updated.dst, /updated/);
  assert.match(prompts[1], /OLD-CONTEXT/);
  assert.doesNotMatch(prompts[3], /OLD-CONTEXT/);
  assert.equal((await convert()).convertedCount, 1);
  assert.match((await items())[0].dst, /fixed/);
  assert.equal(prompts.length, 5);
});

test("authentication, launch and storage errors abort before the next page", async t => {
  const { convert, items } = await fixture(t);
  const failures = [new Response("denied", { status: 401 }), new Error('Failed to launch "pi"'),
    Object.assign(new Error("disk full"), { code: "ENOSPC" })];
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    const failure = failures[calls++];
    if (failure instanceof Error) throw failure;
    return failure;
  });
  await assert.rejects(convert(), /401/);
  assert.equal(calls, 1);
  await assert.rejects(convert(), /Failed to launch/);
  assert.equal(calls, 2);
  await assert.rejects(convert(), /disk full/);
  assert.equal(calls, 3);
  assert.deepEqual((await items()).map(item => item.status), ["PENDING", "PENDING"]);
});
