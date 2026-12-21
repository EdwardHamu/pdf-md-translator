import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PDFDocument } from "mupdf";
import { createBackendRouter, checkCliFilter, checkFilterResponse } from "../src/backend-router.mjs";
import { resolveRuntimeOptions } from "../src/config.mjs";
import { convertGenericPackageToMarkdown, readPdfDocument } from "../src/index.mjs";

const primary = { backend: "pi" }, fallback = { backend: "agy" };

test("shared cooldown expires after exactly 15 minutes; concurrent failures do not extend it", async () => {
  let clock = 100, rejectSlow;
  const events = [], calls = [];
  const router = createBackendRouter({ primary, fallback, now: () => clock, notify: e => events.push(e.event),
    async invoke(target, req) {
      calls.push([target.backend, req.tag]);
      if (target === primary && req.tag === "slow") return new Promise((_, reject) => { rejectSlow = reject; });
      if (target === primary && req.tag === "blocked") throw new Error("stop: CONTENT_FILTER");
      return target.backend;
    } });
  const slow = router.ask({ tag: "slow" });
  assert.equal(await router.ask({ tag: "blocked" }), "agy");
  clock += 899999;
  rejectSlow(Object.assign(new Error("blocked"), { code: "content_filter" }));
  assert.equal(await slow, "agy");
  assert.equal(await router.ask({ tag: "next" }), "agy");
  clock++;
  assert.equal(await router.ask({ tag: "next" }), "pi");
  assert.equal(await router.ask({ tag: "blocked" }), "agy");
  assert.deepEqual(events, ["backend-fallback", "backend-restore", "backend-fallback"]);
  assert.equal(calls.length, 8);
});

test("no loop, no retry on network error, no matches on transcribed text or filter metadata", async () => {
  let calls = 0;
  const router = createBackendRouter({ primary, fallback, invoke: async (_, req) => {
    calls++; throw new Error(req.tag);
  } });
  await assert.rejects(router.ask({ tag: "network" }), /network/);
  await assert.rejects(router.ask({ tag: "content_filter" }), /content_filter/);
  assert.equal(calls, 3);
  checkFilterResponse({ choices: [{ finish_reason: "stop", message: { content: "content_filter" } }] });
  checkCliFilter('{"pages":[{"markdown":"content_filter"}]}', "", 0);
  checkCliFilter('{"content_filter_results":{}}', "", 0);
  assert.throws(() => checkFilterResponse({ choices: [{ finish_reason: "content_filter" }] }), /content_filter/);
  assert.throws(() => checkCliFilter('{"error":{"code":"content_filter"}}', "", 0), /content_filter/);
  assert.throws(() => checkCliFilter("", "content_filter", 1), /content_filter/);
});

test("fallback follows the effective backend and its own model, disabled for old configs", () => {
  const config = { backend: "pi", contentFilterFallback: { enabled: true }, pi: { model: "pi-only" } };
  assert.deepEqual(resolveRuntimeOptions({ backend: "agy", model: "other" }, config).fallback,
    { backend: "pi", model: "pi-only", cooldownMinutes: 15 });
  assert.equal(resolveRuntimeOptions({}, {}).fallback, null);
  assert.equal(resolveRuntimeOptions({}, { contentFilterFallback: { enabled: false } }).fallback, null);
  assert.throws(() => resolveRuntimeOptions({}, { contentFilterFallback: { backends: { pi: "pi" } } }), /backends/);
});

test("comic pi → agy retries the same stage, unwraps agy and correctly records attempts, then restores pi", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "pdf-switch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pdf = new PDFDocument();
  for (let i = 0; i < 3; i++) {
    const p = pdf.addPage([0, 0, 100, 100], 0, {}, "");
    pdf.insertPage(-1, p);
    p.destroy();
  }
  const saved = pdf.saveToBuffer();
  const bytes = Buffer.from(saved.asUint8Array());
  saved.destroy(); pdf.destroy();
  const meta = readPdfDocument(bytes);
  await writeFile(path.join(dir, "source.pdf"), bytes);
  await writeFile(path.join(dir, "pdf.json"), JSON.stringify(meta));
  await writeFile(path.join(dir, "items.json"), JSON.stringify(meta.pages.map(p => ({ ...p, status: "PENDING", message: "" }))));
  const calls = [], events = [];
  let now = 100;
  t.mock.method(Date, "now", () => now);
  const mock = t.mock.method(childProcess, "spawn", (bin, args) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough() });
    calls.push([bin, args[args.indexOf("--model") + 1]]);
    queueMicrotask(() => {
      if (calls.length === 1) {
        child.stderr.end("Error: content_filter");
        child.emit("close", 1);
        return;
      }
      const response = JSON.stringify({ pages: [{ page: calls.length - 1, noText: true,
        panels: [{ box: [0, 0, 1000, 1000], regions: [] }] }] });
      child.stdout.end(bin === "mock-agy" ? JSON.stringify({ response }) : response);
      child.emit("close", 0);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const opts = resolveRuntimeOptions({}, { backend: "pi", mode: "comic", contentFilterFallback: { enabled: true },
    pi: { bin: "mock-pi", model: "primary" }, agy: { bin: "mock-agy", model: "secondary" } });
  await convertGenericPackageToMarkdown(dir, { ...opts, maxEdge: 128, comic: {
    regionRecognition: false, secondPassReview: false, tileScan: false, pixelCalibration: false },
    onProgress(e) {
      events.push(e.event);
      if (e.event === "success" && e.batchStart === 2) now += 900000;
    } });
  assert.deepEqual(calls, [["mock-pi", "primary"], ["mock-agy", "secondary"], ["mock-agy", "secondary"], ["mock-pi", "primary"]]);
  const items = JSON.parse(await readFile(path.join(dir, "items.json"), "utf8"));
  assert.deepEqual(items.map(i => i.comic.execution.backend), ["agy", "agy", "pi"]);
  assert.deepEqual(items.map(i => i.comic.stats.requests), [2, 1, 1]);
  assert.ok(events.includes("backend-restore"));
  assert.equal(items[0].comic.recovery.events[0].action, "backend-fallback");
});
