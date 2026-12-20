import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { PDFDocument } from "mupdf";
import { convertGenericPackageToMarkdown, readPdfDocument } from "../src/index.mjs";

const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const region = { id: 1, kind: "dialogue", box: [100, 100, 400, 300], source: "Hi", translation: "嗨", uncertain: false };
const layout = (regions, page = 1) => ({ pages: [{ page, noText: !regions.length, panels: [{ box: [0, 0, 1000, 1000], regions }] }] });

async function sample(t) {
  const cwd = await mkdtemp(path.join(tmpdir(), "pdf-comic-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const pdf = new PDFDocument();
  const page = pdf.addPage([0, 0, 200, 200], 0, {}, "0 g 33 150 4 20 re f 46 150 4 20 re f");
  pdf.insertPage(-1, page);
  page.destroy();
  const saved = pdf.saveToBuffer();
  const bytes = Buffer.from(saved.asUint8Array());
  saved.destroy();
  pdf.destroy();
  await writeFile(path.join(cwd, "source.pdf"), bytes);
  const meta = readPdfDocument(bytes);
  await writeFile(path.join(cwd, "pdf.json"), JSON.stringify(meta));
  const items = path.join(cwd, "items.json");
  await writeFile(items, JSON.stringify([{ ...meta.pages[0], message: "[PAGE 1 - NO TEXT]", status: "PENDING" }]));
  return { cwd, bytes, item: async () => JSON.parse(await readFile(items, "utf8"))[0] };
}

function response(payload) {
  return { choices: [{ message: { content: JSON.stringify(payload) } }] };
}

test("CLI run: whole page → panel and crop → review adds missed text → bilingual Markdown and new PDF", async t => {
  const { cwd, bytes } = await sample(t);
  const calls = [];
  const replies = [layout([region]), { pages: [{ page: 1, regions: [{ id: 1, source: "Hi!", translation: "嗨！", uncertain: false }] }] },
    layout([{ ...region, source: "Hi!", translation: "嗨！" }, { ...region, id: 2, kind: "sfx", source: "", translation: "", uncertain: true, box: [460, 460, 700, 700] }])];
  const server = createServer(async (req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    for await (const chunk of req) raw += chunk;
    calls.push(JSON.parse(raw).messages);
    res.end(JSON.stringify(response(replies.shift())));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const config = { backend: "api", comic: { tileScan: false, refineStrategy: "all", refineReviewAdditions: false, pixelCalibration: false }, api: { apiKey: "test", baseUrl: `http://127.0.0.1:${server.address().port}/v1` } };
  await writeFile(path.join(cwd, "config.json"), JSON.stringify(config));
  const run = (...args) => promisify(execFile)(process.execPath, [cli, "run", "source.pdf", "--mode", "comic", "--reading-direction", "rtl", "--max-edge", "512", "--target", "中文", ...args], { cwd, timeout: 30000, env: { ...process.env, OPENAI_BASE_URL: config.api.baseUrl, OPENAI_API_KEY: "test" } });
  const result = JSON.parse((await run("--typeset")).stdout);
  assert.equal(calls.length, 3);
  assert.match(calls[0][0].content, /从右到左.*\n.*手写/);
  assert.match(calls[0][0].content, /气泡外/);
  assert.match(calls[0][0].content, /拟声词/);
  const images = calls.map(messages => messages[1].content.filter(x => x.type === "image_url").map(x => Buffer.from(x.image_url.url.split(",")[1], "base64")));
  assert.deepEqual(images.map(list => list.length), [1, 2, 1]);
  assert.equal(images[0][0].readUInt32BE(16), 512);
  assert.ok(images[1][1].readUInt32BE(16) > 512 * 0.3);
  assert.match(calls[2][1].content[0].text, /Hi!/);
  const md = await readFile(result.markdownOutput, "utf8");
  assert.match(md, /images\/page-1-1.png/);
  assert.match(md, /Hi! → 嗨！/);
  assert.match(md, /拟声词：\[辨认不清\].*待核对/);
  assert.equal(readPdfDocument(await readFile(result.comicPdfOutput)).pages.length, 1);
  assert.equal(result.comicReport.typeset, 1);
  assert.deepEqual(result.comicReport.skipped.map(entry => entry.reason), ["uncertain"]);
  await assert.rejects(run("--typeset", "--force"), /PDF already exists/);
  assert.deepEqual(await readFile(path.join(cwd, "source.pdf")), bytes);
  assert.equal(JSON.parse((await run("--no-ocr-pdf")).stdout).mode, "resume");
  assert.equal(calls.length, 3);
});

test("invalid boxes, missing crop and wrong physical page do not complete the item", async t => {
  const { cwd, item } = await sample(t);
  const replies = [layout([{ ...region, box: [1, 2, 3, 1001] }]), layout([region]), { pages: [{ page: 1, regions: [] }] }, layout([], 2)];
  t.mock.method(globalThis, "fetch", async () => Response.json(response(replies.shift())));
  const convert = (regionRecognition = false) => convertGenericPackageToMarkdown(cwd, { backend: "api", mode: "comic", apiKey: "test", maxEdge: 200, comic: { regionRecognition, refineStrategy: "all", tileScan: false, stageCache: false } });
  await assert.rejects(convert(), /坐标无效/);
  await assert.rejects(convert(true), /区域数量/);
  await assert.rejects(convert(), /页码不匹配/);
  assert.equal((await item()).status, "PENDING");
});

test("missing IDs: targeted retry recovers a subset; unresolved text survives and is flagged", async t => {
  const { cwd, item } = await sample(t);
  const prior = [region, { ...region, id: 2, source: "Two", box: [100, 350, 400, 500] },
    { ...region, id: 3, source: "Three", box: [500, 600, 900, 900] }];
  const replies = [layout(prior), layout([region]), { pages: [{ page: 1, regions: [{ ...prior[1], source: "Two!" }] }] }];
  const tasks = [];
  t.mock.method(globalThis, "fetch", async (_url, opts) => {
    tasks.push(JSON.parse(opts.body).messages[1].content);
    return Response.json(response(replies.shift()));
  });
  await convertGenericPackageToMarkdown(cwd, { backend: "api", mode: "comic", apiKey: "test", maxEdge: 200,
    comic: { regionRecognition: false, tileScan: false, pixelCalibration: false } });
  assert.equal(tasks.length, 3);
  assert.match(tasks[2][0].text, /id=2,3/);
  assert.equal(tasks[2].filter(x => x.type === "image_url").length, 2);
  const result = await item();
  assert.equal(result.status, "PROCESSED");
  assert.match(result.dst, /Three.*待核对/);
  assert.deepEqual(result.comic.panels[0].regions.map(r => r.source), ["Hi", "Two!", "Three"]);
  const { responses, events } = result.comic.recovery;
  assert.equal(responses.length, 2);
  assert.deepEqual(JSON.parse(await readFile(path.join(cwd, responses[0]), "utf8")), layout([region]));
  assert.deepEqual(events.map(e => e.action), ["retry", "recovered", "fallback"]);
  const report = JSON.parse(await readFile(path.join(cwd, "logs/comic-report.json"), "utf8"));
  assert.deepEqual(report.pages[0].manualReviewIds, [3]);
});

test("wrong page in retry cannot replace the draft; raw retry is archived before validation", async t => {
  const { cwd, item } = await sample(t);
  const replies = [layout([region]), layout([]), layout([], 2)];
  t.mock.method(globalThis, "fetch", async () => Response.json(response(replies.shift())));
  await convertGenericPackageToMarkdown(cwd, { backend: "api", mode: "comic", apiKey: "test", maxEdge: 200,
    comic: { regionRecognition: false, tileScan: false, pixelCalibration: false } });
  const { comic } = await item();
  assert.equal(comic.panels[0].regions[0].uncertain, true);
  assert.equal(comic.panels[0].regions[0].source, "Hi");
  const file = path.join(cwd, comic.recovery.responses[1]);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), layout([], 2));
});

test("no-text page, comic resume, target change, force and switching back to document mode", async t => {
  const { cwd, item } = await sample(t);
  const replies = [layout([]), layout([region]), layout([region]), { pages: [{ page: 1, markdown: "document" }] }];
  t.mock.method(globalThis, "fetch", async () => Response.json(response(replies.shift())));
  const convert = opts => convertGenericPackageToMarkdown(cwd, { backend: "api", mode: "comic", apiKey: "test", maxEdge: 200, comic: { regionRecognition: false, secondPassReview: false, tileScan: false }, ...opts });
  await convert();
  assert.match((await item()).dst, /pdf-image:/);
  assert.equal((await convert()).convertedCount, 0);
  await convert({ targetLang: "中文" });
  assert.equal((await item()).comic.targetLang, "中文");
  await convert({ targetLang: "中文", force: true });
  await convert({ mode: "document" });
  assert.equal((await item()).dst, "document");
  assert.equal((await item()).comic, undefined);
});

test("auto batches across panels, limits concurrent requests, resumes checkpoints, then refines review additions", async t => {
  const { cwd, item } = await sample(t);
  const rows = Array.from({ length: 8 }, (_, index) => ({ ...region, id: index + 1,
    box: [100, index * 120, 400, index * 120 + 115], kind: index ? "handwriting" : "dialogue" }));
  const draft = layout([]);
  draft.pages[0].noText = false;
  draft.pages[0].panels = rows.map(row => ({ box: [0, 0, 1000, 1000], regions: [row] }));
  let fail = true, active = 0, peak = 0;
  const stages = [];
  t.mock.method(globalThis, "fetch", async (url, { body }) => {
    const content = JSON.parse(body).messages[1].content;
    const task = content[0].text;
    let result;
    if (task.includes("识别整页。")) {
      stages.push("layout");
      result = draft;
    } else if (task.includes("独立复核整页")) {
      stages.push("review");
      result = layout([...rows, { ...region, id: 9, box: [600, 200, 800, 300] }]);
    } else if (task.includes("局部精读。")) {
      const ids = task.match(/文字区域 id=([\d,]+)/)[1].split(",").map(Number);
      stages.push(ids.join(","));
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, 25));
      active--;
      if (fail && ids[0] === 4) throw new Error("模拟中断");
      result = { pages: [{ page: 1, regions: ids.reverse().map(id => ({ ...region, id, source: `refined-${id}` })) }] };
    } else {
      stages.push("tiles");
      assert.equal(content.filter(x => x.type === "image_url").length, 4);
      result = { pages: [{ page: 1, regions: [] }] };
    }
    return Response.json(response(result));
  });
  const run = concurrency => convertGenericPackageToMarkdown(cwd, { backend: "api", mode: "comic", apiKey: "test", maxEdge: 256,
    comic: { regionBatchSize: 2, concurrency, pixelCalibration: false } });
  await assert.rejects(run(2), /模拟中断/);
  assert.equal(peak, 2);
  assert.equal((await item()).status, "PENDING");
  fail = false;
  await run(1);
  const { comic } = await item();
  assert.equal(comic.panels[0].regions.at(-1).source, "refined-9");
  assert.equal(comic.stats.reviewAdditions, 1);
  assert.equal(comic.stats.refined, 8);
  assert.ok(comic.stats.cacheHits >= 3);
  assert.equal(stages.filter(s => s === "layout").length, 1);
  assert.equal(stages.filter(s => s === "tiles").length, 1);
  assert.equal(stages.filter(s => s === "2,3").length, 1);
  assert.equal(stages.filter(s => s === "4,5").length, 2);
  assert.deepEqual(stages.slice(-2), ["review", "9"]);
  assert.equal((await run(2)).convertedCount, 0);
});
