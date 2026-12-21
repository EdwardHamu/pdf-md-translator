import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { nativePageHints, normalizePageDetection } from "./page-detection.mjs";
import { PDFDocument } from "mupdf";
import { renderPdfPageFromDocument } from "./document.mjs";
import { recognizeComicPage } from "./comic.mjs";
import { atomicJson, pageCheckpoints } from "./comic-stages.mjs";
import { comicResumePlan, executionOf } from "./comic-resume.mjs";
import { normalizeComicOptions, normalizeJsonRecovery } from "./config.mjs";
import { callAgyCli, callPiCli, extractJsonFromText } from "./cli-backends.mjs";
import { checkFilterResponse, createBackendRouter } from "./backend-router.mjs";
import { blockedItem, blockedMessage, BlockedOutputError, containsBlocked, markBlocked, rejectBlocked } from "./blocked-output.mjs";
import { createEmptyRecovery, emptyText, normalizeUmiOcr } from "./umi-ocr.mjs";

function buildSystemPrompt({ digest, targetLang = null }) {
  const languageRule = targetLang
    ? `1. **语言要求**：将原文翻译为 **${targetLang}**。`
    : `1. **严禁翻译（保持原语言）**：必须**100% 保留原页语言**，不要把英文、日文或其他语言翻译成中文或任何其他语言；仅负责将页面内容忠实转录并重构为高质量 Markdown。`;

  return `你是一个专业的多模态 PDF 转 Markdown 文档重构 Agent。你需要结合 PDF 原页渲染图与提取文本，将每一页精准转换为干净、结构还原准确的 Markdown。

## 核心规则
${languageRule}
2. **严禁输出占位标识**：如果提取文本中包含 \`[PAGE N - NO TEXT]\` 或 \`[PAGE N - DUPLICATED PAGE]\`，它们仅是系统防冲突占位符，**绝对不要**将其输出到结果 Markdown 中。遇到扫描页/无内嵌文本页时，请直接根据原页渲染图进行视觉 OCR 识别并转换为 Markdown。
3. **版面与结构还原**：
   - 依据渲染图恢复正确的阅读顺序（尤其是双栏/多栏排版、侧边栏、页眉页脚去重）。
   - 保持标题层级（\`#\`、\`##\`、\`###\`）、段落、有序/无序列表、引用、代码块、粗体/斜体准确。
   - 表格使用标准 GFM 表格语法（\`| ... |\`），保持行列对齐与单元格内容完整。
   - 行内公式用 \`$...$\`，独立公式用单独成行的 \`$$...$$\` 块，货币美元符号写作 \`\\$\`。
   - 提示块可使用 \`> [!NOTE]\`、\`> [!TIP]\`、\`> [!IMPORTANT]\`、\`> [!WARNING]\`、\`> [!CAUTION]\`。
   - 如果页面包含无法用文字表达的插图、图表或照片，请用标准嵌图占位语法标出其在原页的大致坐标（坐标以原页左上角为原点，单位为原页 \`width x height\` 点坐标），图注保留原文：
     \`![原图说明](pdf-image:${digest}/PAGE/X,Y,WIDTH,HEIGHT)\`
4. **空白页/合并页处理**：如果某一页完全是无意义的纯空白页，或整页内容已完整合并到前一页中，该页的 \`markdown\` 可以返回空字符串 \`""\`。
5. **输出格式**：必须且仅返回一个合法的 JSON 对象，结构如下：
\`\`\`json
{
  "pages": [
    { "page": 1, "markdown": "..." }
  ]
}
\`\`\``;
}

async function callVisionApi({ apiKey, baseUrl, model, systemPrompt, userContent, rawOutput }) {
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userContent },
      ],
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    const error = new Error(`Vision API error (${response.status}): ${errorText}`);
    error.status = response.status;
    throw error;
  }

  let data;
  if (typeof response.text === "function") {
    const body = await response.text();
    try { data = JSON.parse(body); }
    catch (error) { rejectBlocked(body); throw error; }
  } else {
    data = await response.json();
  }
  rejectBlocked([data?.error, data?.choices?.[0]?.message?.refusal]);
  const messageContent = data?.choices?.[0]?.message?.content;
  if (!containsBlocked(messageContent)) checkFilterResponse(data);
  if (typeof messageContent !== "string") {
    rejectBlocked(data);
    if (data?.choices?.[0]?.message && messageContent === null && !data.error && !data.choices[0].message.refusal) {
      throw Object.assign(new Error("Vision API returned empty content."), { code: "EMPTY_MODEL_OUTPUT" });
    }
    throw new Error("Vision API returned empty or non-text content.");
  }
  return rawOutput ? messageContent : extractJsonFromText(messageContent);
}

function isSystemicComicError(error) {
  for (let err = error; err; err = err.cause) {
    if ([401, 403, 407].includes(err.status ?? err.statusCode)) return true;
    if (err.path || /^(?:EACCES|EPERM|ENOENT|ENOSPC|EDQUOT|EIO|EROFS|EMFILE|ENFILE|ENOTDIR|EISDIR|EBUSY)$/.test(err.code)) return true;
    if (/Failed to launch |exited with code (?:126|127|9009)\b|is not recognized as|不是内部或外部命令/i.test(err.message)) return true;
    if (/unauthorized|forbidden|authentication (?:failed|required|error)|not (?:logged|signed) in|(?:invalid|missing|incorrect|no)[ _-]api[ _-]?key|鉴权失败|认证失败|未登录/i.test(err.message)) return true;
    if (/exited with code .*\b(?:401|403|407)\b/is.test(err.message)) return true;
  }
  return false;
}

function comicReportPage(page, status, comic = {}, error = null) {
  const { panels = [], stats = {}, recovery } = comic;
  const { events = [], responses = [], rawResponses = [] } = recovery ?? {};
  const regions = panels.flatMap(panel => panel.regions);
  const uncertainIds = regions.filter(row => row.uncertain).map(row => row.id);
  const manualReviewIds = regions.filter(row => row.uncertain || row.needsReview || row.needsManualReview).map(row => row.id);
  return { page, status, execution: executionOf(comic), error, events, responses, rawResponses, uncertainIds, manualReviewIds, stats };
}

async function createComicReport(logsDir, items, pendingItems, retry) {
  const comicReportPath = path.join(logsDir, "comic-report.json");
  // Keep unselected failures and their diagnostics intact during a scoped retry.
  const priorFailures = new Map();
  if (retry) {
    try {
      const previous = JSON.parse(await readFile(comicReportPath, "utf8"));
      for (const entry of previous.pages) if (entry.status === "FAILED") priorFailures.set(entry.page, entry);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const pending = new Set(pendingItems);
  const entries = new Map(items.map(item => {
    if (item.status === "PENDING" && priorFailures.has(item.page)) return [item.page, priorFailures.get(item.page)];
    const completed = !pending.has(item) && item.status === "PROCESSED" && item.comic;
    return [item.page, completed ? comicReportPage(item.page, "PROCESSED", item.comic) : comicReportPage(item.page, "PENDING")];
  }));
  const result = { comicReportPath };
  async function save(entry) {
    if (entry) entries.set(entry.page, entry);
    const pages = [...entries.values()];
    const summary = { totalPages: pages.length, processedPages: 0, failedPages: 0, pendingPages: 0,
      recoveryEvents: 0, uncertainRegions: 0, manualReviewRegions: 0 };
    for (const page of pages) {
      if (page.status === "PROCESSED") summary.processedPages++;
      else if (page.status === "FAILED") summary.failedPages++;
      else summary.pendingPages++;
      summary.recoveryEvents += page.events.length;
      summary.uncertainRegions += page.uncertainIds.length;
      summary.manualReviewRegions += page.manualReviewIds.length;
    }
    await atomicJson(comicReportPath, { summary, pages });
    result.comicSummary = summary;
  }
  return { result, save };
}

/**
 * 结合原页渲染图与提取文本，分批调用多模态 Agent 将 .generic 包内每页转换为 Markdown（默认不翻译）。
 * 支持 3 种执行后端：
 * - "api"：直接调用 OpenAI 兼容 Vision HTTP API（默认）
 * - "agy"：调用本地 Antigravity CLI (`agy -p`)
 * - "pi"：调用本地 Pi CLI (`pi -p @img ...`)
 */
export async function convertGenericPackageToMarkdown(
  packageDir,
  {
    backend = process.env.DEFAULT_BACKEND || "api",
    fallback = null,
    umiOcr = null,
    pageDetection = null,
    apiKey = process.env.OPENAI_API_KEY,
    baseUrl = process.env.OPENAI_BASE_URL || "https://api.openai.com/v1",
    model = null,
    provider = null,
    effort = null,
    thinking = null,
    agyBin = null,
    piBin = null,
    targetLang = null,
    mode = "document",
    comic = {},
    retryPages = null,
    jsonRecovery = {},
    coordinateLevel = "region",
    batchSize = Number(process.env.BATCH_SIZE || 5),
    maxEdge = mode === "comic" ? (comic.maxEdge ?? 4096) : Number(process.env.RENDER_MAX_EDGE || 1920),
    rendersDir = null,
    force = false,
    onProgress = null,
  } = {},
) {
  if (!["document", "comic"].includes(mode)) throw new Error(`Unknown mode: ${mode}`);
  if (!["region", "line", "word"].includes(coordinateLevel)) throw new Error("Invalid coordinateLevel");
  const settings = mode === "comic" ? normalizeComicOptions(comic) : null;
  const policy = normalizeJsonRecovery(jsonRecovery);
  const blockedOnly = retryPages === "blocked";
  const emptyOnly = retryPages === "empty" || retryPages === "check-empty";
  const checkOnly = retryPages === "check-empty";
  const local = settings ? null : normalizeUmiOcr(umiOcr);
  const detection = settings ? null : normalizePageDetection(pageDetection);
  if (emptyOnly && (settings || (!checkOnly && !local && !detection))) throw new Error("retry-empty requires document mode and umiOcr or pageDetection");
  if (retryPages !== null && ((!settings && !blockedOnly && !emptyOnly) || force)) throw new Error("retry requires comic mode without --force");
  if (settings) batchSize = 1;
  if (![batchSize, maxEdge].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error("Invalid batchSize or maxEdge");
  const normalizedBackend = String(backend).toLowerCase();
  if (!["api", "agy", "pi"].includes(normalizedBackend)) {
    throw new Error(`Unsupported backend "${backend}". Expected one of: api, agy, pi.`);
  }

  const resolvedDir = path.resolve(packageDir);
  const sourcePdfPath = path.join(resolvedDir, "source.pdf");
  const itemsPath = path.join(resolvedDir, "items.json");
  const pdfMetaPath = path.join(resolvedDir, "pdf.json");

  const [itemsRaw, metaRaw] = await Promise.all([
    readFile(itemsPath, "utf8"),
    readFile(pdfMetaPath, "utf8"),
  ]);
  const items = JSON.parse(itemsRaw);
  const metadata = JSON.parse(metaRaw);
  const renderOutputDir = rendersDir ? path.resolve(rendersDir) : path.join(resolvedDir, "renders");
  const logsDir = path.join(resolvedDir, "logs");
  if (!checkOnly) {
    await mkdir(renderOutputDir, { recursive: true });
    await mkdir(logsDir, { recursive: true });
  }

  const execution = {
    backend: normalizedBackend,
    model: model || process.env[`${normalizedBackend === "api" ? "OPENAI" : normalizedBackend.toUpperCase()}_MODEL`] ||
      (normalizedBackend === "api" ? "gpt-4o" : null),
    provider: normalizedBackend === "pi" ? provider || process.env.PI_PROVIDER || null : null,
    effort, thinking,
  };
  const alternate = fallback && {
    backend: fallback.backend, model: fallback.model,
    provider: fallback.backend === "pi" ? provider || process.env.PI_PROVIDER || null : null,
    effort: fallback.backend === "agy" ? effort : null,
    thinking: fallback.backend === "pi" ? thinking : null,
  };
  const router = createBackendRouter({ primary: execution, fallback: alternate,
    cooldownMinutes: fallback?.cooldownMinutes, invoke, notify: onProgress });
  // Mark old false successes before planning so neither resume nor a crash can
  // accidentally promote them again. A scoped comic retry must not touch other pages.
  const blocked = items.filter(blockedItem);
  if (blockedOnly || retryPages === null) {
    if (blockedOnly || blocked.length) onProgress?.({ event: "blocked-scan", pages: blocked.map(i => i.page) });
    if (blocked.some(i => i.status !== "PENDING" || !i.blockedError)) {
      blocked.forEach(markBlocked);
      await atomicJson(itemsPath, items);
    }
  }
  const plan = settings && comicResumePlan(items, {
    digest: metadata.digest, settings, maxEdge, targetLang, coordinateLevel, execution, baseUrl, force,
  });
  let pendingItems = plan?.pendingItems ?? items.filter(item => force || item.status !== "PROCESSED" || item.comic);
  const retry = retryPages !== null;
  if (emptyOnly) {
    pendingItems = [];
  } else if (blockedOnly) {
    pendingItems = blocked;
    batchSize = 1;
  } else if (retryPages === "failed") {
    pendingItems = items.filter(item => item.status === "PENDING" || item.status === "FAILED");
  } else if (retry) {
    if (!Array.isArray(retryPages) || !retryPages.length || retryPages.some(n => !Number.isSafeInteger(n) || n < 1 || n > items.length)) {
      throw new Error(`Invalid --pages: expected physical pages 1..${items.length}`);
    }
    const selected = new Set(retryPages);
    pendingItems = items.filter(item => selected.has(item.page));
  }
  const report = settings ? await createComicReport(logsDir, items, pendingItems, retry) : null;
  const selectedItems = new Set(pendingItems);
  const reused = items.filter(item => !selectedItems.has(item) && item.status === "PROCESSED" && item.comic);
  const reusedCount = reused.length;
  let convertedCount = 0;
  const failures = [];
  const recovery = (local || detection || checkOnly) && createEmptyRecovery({
    options: local, logsDir, targetLang, onProgress, checkOnly, detection, digest: metadata.digest,
  });
  const emptyOcr = recovery?.summary;
  const commitDocument = (item, markdown, extra) => {
    delete item.comic;
    delete item.blockedError;
    delete item.emptyOcrError;
    delete item.ocrSource;
    delete item.ocrConfidence;
    delete item.umiOcr;
    delete item.pageDetection;
    Object.assign(item, extra, { dst: markdown, status: "PROCESSED" });
    convertedCount++;
  };
  if (recovery && !force && (emptyOnly || !retry)) {
    const candidates = items.filter(i => !i.omit && !i.comic && !blockedItem(i) &&
      ((i.status === "PROCESSED" && emptyText(i.dst)) ||
        (i.status === "PENDING" && i.emptyOcrError && (!targetLang || emptyOnly))));
    const reviewed = new Set(candidates);
    pendingItems = pendingItems.filter(item => !reviewed.has(item));
    if (candidates.length) {
      const pdf = new PDFDocument(await readFile(sourcePdfPath));
      try {
        for (const item of candidates) {
          const png = renderPdfPageFromDocument(pdf, { page: item.page, scale: maxEdge / Math.max(item.width, item.height) });
          const result = await recovery.recover(item, png, detection && nativePageHints(pdf, item.page));
          if (checkOnly || (result && !result.markdown && !item.emptyOcrError)) continue;
          if (result) commitDocument(item, result.markdown, result.metadata);
          await atomicJson(itemsPath, items);
        }
      } finally { pdf.destroy(); }
    }
  }
  const recoveredBeforeRun = convertedCount;
  function checkFailures() {
    const errors = [];
    if (failures.length) errors.push(`第 ${failures.join(", ")} 页 ${blockedMessage}，请使用 retry-blocked 重新识别`);
    if (emptyOcr?.failedPages.length) errors.push(`第 ${emptyOcr.failedPages.join(", ")} 页空结果补识别失败，请检查 emptyOcrError`);
    if (errors.length) throw new Error(errors.join("；") + "；已标记 PENDING 并跳过，其他成功页已保存。");
  }
  function progress(event, page, details = {}) {
    onProgress?.({ event, backend: router.current().backend, batchStart: page, batchEnd: page,
      totalPages: items.length, completedPages: reusedCount + convertedCount, reusedCount,
      convertedCount, failedCount: failures.length, totalPending: pendingItems.length, ...details });
  }
  if (settings && onProgress) {
    const byBackend = new Map();
    for (const item of reused) {
      const name = executionOf(item.comic)?.backend || "未知";
      byBackend.set(name, (byBackend.get(name) ?? 0) + 1);
    }
    progress("plan", pendingItems[0]?.page, { byBackend: Object.fromEntries(byBackend) });
  }
  if (pendingItems.length === 0) {
    await report?.save();
    checkFailures();
    return {
      ...report?.result,
      backend: normalizedBackend,
      convertedCount, emptyOcr,
      totalPages: items.length,
      itemsPath,
      renderOutputDir,
    };
  }

  if (normalizedBackend === "api" && (!apiKey || apiKey === "your_api_key_here")) {
    throw new Error("Missing OPENAI_API_KEY for 'api' backend. Set it in .env, pass --api-key, or use --backend agy / --backend pi.");
  }

  async function invoke(selected, { systemPrompt, batchPromptText, imagePaths, outputSchema, tag, pngBuffers, batch }) {
    const rawOutput = Boolean(settings);
    const common = { packageDir: resolvedDir, systemPrompt, batchPromptText, imagePaths, rawOutput };
    if (selected.backend === "agy") {
      return callAgyCli({ ...common, outputSchema, model: selected.model,
        effort, logFile: path.join(logsDir, `${tag}.agy.log`), agyBin: agyBin || process.env.AGY_BIN || "agy" });
    }
    if (selected.backend === "pi") {
      return callPiCli({ ...common, model: selected.model,
        provider: selected.provider, thinking,
        piBin: piBin || process.env.PI_BIN || (process.platform === "win32" ? "pi.cmd" : "pi") });
    }
    if (!apiKey || apiKey === "your_api_key_here") throw new Error("Missing API key for fallback backend");
    const userContent = [{ type: "text", text: batchPromptText }];
    for (const [j, file] of imagePaths.entries()) {
      const png = pngBuffers?.[j] ?? await readFile(file);
      const label = batch ? `原页渲染图：Page ${batch[j].page}` : `图 ${j + 1}：${path.basename(file)}`;
      userContent.push({ type: "text", text: `[${label}]` }, {
        type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}`, detail: "high" },
      });
    }
    return callVisionApi({ apiKey, baseUrl, model: selected.model, systemPrompt, userContent, rawOutput });
  }

  let previousContext = "";
  if (settings) {
    const pdf = new PDFDocument(await readFile(sourcePdfPath));
    try {
      for (const item of pendingItems) {
        progress("start", item.page);
        const prior = items[item.page - 2];
        let pageExecution = router.current();
        const stageExecutions = new Map();
        const ask = (request, onAttempt, stage) => router.ask(request, selected => {
          pageExecution = selected;
          stageExecutions.set(stage, selected);
          onAttempt(selected);
        });
        const checkpoints = pageCheckpoints({ directory: resolvedDir, page: item.page, enabled: settings.stageCache, force: force || blockedItem(item),
          execution: stage => stageExecutions.get(stage) ?? pageExecution, ...plan.checkpointKeys(item) });
        // Keep the full-page render for inspection but do not bundle all temporary crops in the ZIP.
        const cropDir = await mkdtemp(path.join(renderOutputDir, "crops-"));
        let result;
        try {
          result = await recognizeComicPage({
            pdf, item, digest: metadata.digest, maxEdge, targetLang, settings, coordinateLevel, directory: renderOutputDir, cropDir, ask, checkpoints,
            packageDir: resolvedDir, backend: normalizedBackend, policy,
            previousContext: plan.reusable(prior) && !blockedItem(prior) ? prior.dst.slice(-600) : "",
          });
          rejectBlocked([result.markdown, result.panels]);
        } catch (err) {
          // Preserve the last good data, but never skip a failed forced refresh on resume.
          if (err instanceof BlockedOutputError || item.status !== "PENDING") {
            if (err instanceof BlockedOutputError) markBlocked(item);
            item.status = "PENDING";
            await atomicJson(itemsPath, items);
          }
          const detail = err?.message ?? String(err);
          await report.save(comicReportPage(item.page, "FAILED", { stats: checkpoints.stats, recovery: err?.recovery, execution: pageExecution }, detail));
          failures.push({ page: item.page, error: err, detail });
          const fatal = isSystemicComicError(err);
          progress("failed", item.page, { error: detail, fatal, stats: checkpoints.stats });
          if (fatal) {
            throw new Error(`漫画第 ${item.page} 页：${detail}；报告：${report.result.comicReportPath}`, { cause: err });
          }
          continue;
        } finally {
          await rm(cropDir, { recursive: true, force: true });
        }
        item.comic = { targetLang, signature: plan.signature, execution: pageExecution, cachedStages: checkpoints.sources,
          coordinateLevel, readingDirection: result.readingDirection ?? settings.readingDirection,
          panels: result.panels, stats: result.stats, recovery: result.recovery ?? { events: [], responses: [] } };
        item.dst = result.markdown;
        delete item.blockedError;
        item.status = "PROCESSED";
        await atomicJson(itemsPath, items);
        await checkpoints.clear();
        await report.save(comicReportPage(item.page, item.status, item.comic));
        convertedCount++;
        progress("success", item.page, { stats: result.stats });
      }
    } finally {
      pdf.destroy();
    }
    if (failures.length) {
      const pages = failures.map(f => f.page).join(", ");
      throw new AggregateError(failures.map(f => f.error),
        `漫画第 ${pages} 页转换失败：${failures.map(f => `第 ${f.page} 页 ${f.detail}`).join("；")}；报告：${report.result.comicReportPath}`,
        { cause: failures[0].error });
    }
    return { backend: normalizedBackend, convertedCount, totalPages: items.length, itemsPath, renderOutputDir, ...report.result };
  }
  const systemPrompt = buildSystemPrompt({ digest: metadata.digest, targetLang });

  async function convertBatch(pdf, batch) {
    const renderRequests = batch.map((item) => ({
      page: item.page,
      scale: maxEdge / Math.max(item.width, item.height),
    }));

    const pngBuffers = renderRequests.map(request => renderPdfPageFromDocument(pdf, request));
    const imagePaths = [];
    for (let j = 0; j < batch.length; j++) {
      const pngPath = path.join(renderOutputDir, `page-${batch[j].page}.png`);
      await writeFile(pngPath, pngBuffers[j]);
      imagePaths.push(pngPath);
    }

    const pageSummaryLines = batch.map(
      (item, idx) =>
        `- 物理页码 page=${item.page} (size: ${Math.round(item.width)}x${Math.round(item.height)} pt, render: ${path.basename(imagePaths[idx])})\n提取文本:\n\`\`\`\n${item.message}\n\`\`\``,
    );

    const taskLine = targetLang
      ? `请结合以下 ${batch.length} 页的渲染图和提取文本，逐页翻译并转换为 ${targetLang} 的 Markdown（返回的 "page" 必须严格使用上面的物理页码，切勿使用书内印刷页码）：`
      : `请结合以下 ${batch.length} 页的渲染图和提取文本，逐页忠实转换为原语言 Markdown（不要翻译；返回的 "page" 必须严格使用上面的物理页码，切勿使用书内印刷页码）：`;

    const contextBlock = previousContext
      ? `【上一批次末尾 Markdown 参考（保持标题层级与上下文衔接，不要重复输出）】\n${previousContext}\n\n`
      : "";
    const batchPromptText = `${contextBlock}${taskLine}\n\n${pageSummaryLines.join("\n\n")}`;

    const batchTag = `batch-${batch[0].page}-${batch[batch.length - 1].page}`;
    let batchBackend;
    let result;
    try {
      result = await router.ask({ systemPrompt, batchPromptText, imagePaths, tag: batchTag, pngBuffers, batch },
        selected => { batchBackend = selected.backend; });
    } catch (error) {
      if (error instanceof BlockedOutputError || containsBlocked(error.message)) result = { error: blockedMessage };
      else if (recovery && error.code === "EMPTY_MODEL_OUTPUT") result = { pages: [] };
      else throw error;
    }

    const pageEntries = Array.isArray(result?.pages)
      ? result.pages
      : Array.isArray(result?.translations)
        ? result.translations
        : [];
    const byPage = new Map(pageEntries.map((entry) => [Number(entry.page), entry.markdown]));
    const rejected = new Set(pageEntries.filter(containsBlocked).map(entry => Number(entry.page)));
    // A batch-wide refusal without usable page numbers cannot be assigned more narrowly.
    const unassigned = !rejected.size && !pageEntries.length && containsBlocked(result);
    for (const item of batch) {
      if (unassigned || (rejected.size && !byPage.has(item.page))) rejected.add(item.page);
    }

    const missingPages = batch.filter(item => !byPage.has(item.page) && !rejected.has(item.page)).map(item => item.page);
    const canRecoverMissing = recovery && !result?.error && (Array.isArray(result?.pages) || Array.isArray(result?.translations)) &&
      pageEntries.every(entry => batch.some(item => item.page === Number(entry.page)));
    if (missingPages.length > 0 && !canRecoverMissing) {
      const errorLogPath = path.join(logsDir, `${batchTag}.error.json`);
      await writeFile(
        errorLogPath,
        JSON.stringify(
          {
            expectedPages: batch.map((b) => b.page),
            returnedPages: [...byPage.keys()],
            missingPages,
            result,
          },
          null,
          2,
        ),
        "utf8",
      );
      throw new Error(
        `Model response missing Markdown for page(s): ${missingPages.join(", ")}. Returned pages: [${[...byPage.keys()].join(", ")}]. Details saved to: ${errorLogPath}`,
      );
    }

    for (const [index, item] of batch.entries()) {
      if (rejected.has(item.page)) {
        markBlocked(item);
        failures.push(item.page);
        previousContext = "";
        onProgress?.({ event: "blocked-page", page: item.page, backend: batchBackend });
        continue;
      }
      let markdown = byPage.get(item.page);
      let extra;
      if (recovery && item.omit && emptyText(markdown)) markdown = "";
      if (recovery && emptyText(markdown) && !item.omit) {
        const recovered = await recovery.recover(item, pngBuffers[index], detection && nativePageHints(pdf, item.page));
        if (!recovered) {
          previousContext = "";
          continue;
        }
        markdown = recovered.markdown;
        extra = recovered.metadata;
      } else if (detection && !item.omit && typeof markdown === "string" && markdown.length <= 240 && markdown.trim()) {
        const preserved = recovery.preserveCaption(item, pngBuffers[index], nativePageHints(pdf, item.page), markdown);
        if (preserved) {
          markdown = preserved.markdown;
          extra = preserved.metadata;
        }
      }
      if (typeof markdown !== "string") throw new Error(`Invalid Markdown for page ${item.page}`);
      commitDocument(item, markdown, extra);
      if (extra?.pageDetection?.fullPage) {
        previousContext = "";
      } else if (markdown.trim()) {
        previousContext = markdown.trim().slice(-600);
      }
    }

    await atomicJson(itemsPath, items);
    if (typeof onProgress === "function") {
      onProgress({
        backend: batchBackend,
        batchStart: batch[0].page,
        batchEnd: batch[batch.length - 1].page,
        convertedCount: convertedCount - recoveredBeforeRun,
        totalPending: pendingItems.length,
      });
    }
  }

  const pdf = new PDFDocument(await readFile(sourcePdfPath));
  try {
    for (let i = 0; i < pendingItems.length; i += batchSize) {
      await convertBatch(pdf, pendingItems.slice(i, i + batchSize));
    }
  } finally { pdf.destroy(); }
  checkFailures();
  return { backend: normalizedBackend, convertedCount, totalPages: items.length, itemsPath, renderOutputDir, emptyOcr };
}

const PDF_IMAGE_RE = /!\[([^\]]*)\]\(pdf-image:([^/\s)]+)\/([^/\s)]+)\/([0-9.+-]+),([0-9.+-]+),([0-9.+-]+),([0-9.+-]+)\)/g;

function clampRegion(rawX, rawY, rawW, rawH, pageMeta) {
  const maxW = pageMeta?.width ?? 10000;
  const maxH = pageMeta?.height ?? 10000;
  const x = Math.max(0, Math.min(rawX, maxW - 1));
  const y = Math.max(0, Math.min(rawY, maxH - 1));
  const width = Math.max(1, Math.min(rawW, maxW - x));
  const height = Math.max(1, Math.min(rawH, maxH - y));
  return { x, y, width, height };
}

/**
 * 将包内已转换的每页 Markdown 合并导出为单个 .md 文件，并可选自动裁剪导出 pdf-image 插图。
 */
export async function exportMarkdownFromPackage(
  packageDir,
  outputMdPath,
  { includePageMarkers = false, extractImages = true, imageMaxEdge = 1920, pageDetection = null } = {},
) {
  const detection = normalizePageDetection(pageDetection);
  const resolvedDir = path.resolve(packageDir);
  const resolvedOut = path.resolve(outputMdPath);
  const items = JSON.parse(await readFile(path.join(resolvedDir, "items.json"), "utf8"));
  const pageMap = new Map(items.map((it) => [it.page, it]));

  const cropTasks = [];
  const sections = [];
  const skippedBlockedPages = [];
  const reviewPages = [];
  const fullPageImages = [];

  for (const item of items) {
    if (item.omit === true) continue;
    if (blockedItem(item)) {
      skippedBlockedPages.push(item.page);
      continue;
    }
    let content = item.status === "PROCESSED" ? (item.dst ?? "") : "";
    if (!content.trim()) continue;
    if (item.pageDetection?.needsReview) reviewPages.push(item.page);

    if (extractImages) {
      let imgIndex = 0;
      content = content.replace(
        PDF_IMAGE_RE,
        (fullMatch, alt, _digest, pageToken, xStr, yStr, wStr, hStr) => {
          const parsedPage = Number(pageToken);
          const targetPage =
            Number.isInteger(parsedPage) && pageMap.has(parsedPage) ? parsedPage : item.page;
          const pageMeta = pageMap.get(targetPage);
          if (!pageMeta) return fullMatch;

          const rawX = Number(xStr);
          const rawY = Number(yStr);
          const rawW = Number(wStr);
          const rawH = Number(hStr);
          if (![rawX, rawY, rawW, rawH].every(Number.isFinite) || rawW <= 0 || rawH <= 0) {
            return fullMatch;
          }

          imgIndex++;
          const region = clampRegion(rawX, rawY, rawW, rawH, pageMeta);
          const full = item.pageDetection?.fullPage && imgIndex === 1 && targetPage === item.page &&
            rawX === 0 && rawY === 0 && rawW === item.width && rawH === item.height;
          const fileName = full ? `page-${targetPage}-full.png` : `page-${targetPage}-${imgIndex}.png`;
          const edge = detection?.imageMaxEdge ?? item.pageDetection?.imageMaxEdge ?? 3000;
          if (full) fullPageImages.push(targetPage);
          cropTasks.push({
            fileName,
            request: {
              page: targetPage,
              region: { page: targetPage, ...region },
              scale: full ? Math.min(5600, edge) / Math.max(region.width, region.height)
                : Math.min(3, imageMaxEdge / Math.max(region.width, region.height)),
            },
          });
          return `![${alt}](images/${fileName})`;
        },
      );
    }

    if (includePageMarkers) {
      sections.push(`<!-- Page ${item.page} -->\n\n${content.trim()}`);
    } else {
      sections.push(content.trim());
    }
  }

  let extractedImages = 0;
  if (extractImages && cropTasks.length > 0) {
    const sourcePdfBytes = await readFile(path.join(resolvedDir, "source.pdf"));
    const imagesDir = path.join(path.dirname(resolvedOut), "images");
    await mkdir(imagesDir, { recursive: true });
    const pdf = new PDFDocument(sourcePdfBytes);
    try {
      for (const { fileName, request } of cropTasks) {
        await writeFile(path.join(imagesDir, fileName), renderPdfPageFromDocument(pdf, request));
        extractedImages++;
      }
    } finally {
      pdf.destroy();
    }
  }

  const finalMarkdown = sections.join("\n\n---\n\n") + (sections.length ? "\n" : "");
  await mkdir(path.dirname(resolvedOut), { recursive: true });
  await writeFile(resolvedOut, finalMarkdown, "utf8");

  return {
    outputPath: resolvedOut,
    exportedPages: sections.length,
    skippedBlockedPages,
    fullPageImages,
    reviewPages,
    totalPages: items.length,
    extractedImages,
  };
}
