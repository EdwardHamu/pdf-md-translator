import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { renderPages } from "./pdf.mjs";
import { renderPdfPages } from "./document.mjs";
import { callAgyCli, callPiCli, extractJsonFromText } from "./cli-backends.mjs";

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

async function callVisionApi({ apiKey, baseUrl, model, systemPrompt, userContent }) {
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
    throw new Error(`Vision API error (${response.status}): ${errorText}`);
  }

  const data = await response.json();
  const messageContent = data?.choices?.[0]?.message?.content;
  if (typeof messageContent !== "string") {
    throw new Error("Vision API returned empty or non-text content.");
  }
  return extractJsonFromText(messageContent);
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
    apiKey = process.env.OPENAI_API_KEY,
    baseUrl = process.env.OPENAI_BASE_URL || "https://api.openai.com/v1",
    model = null,
    provider = null,
    effort = null,
    thinking = null,
    agyBin = null,
    piBin = null,
    targetLang = null,
    batchSize = Number(process.env.BATCH_SIZE || 5),
    maxEdge = Number(process.env.RENDER_MAX_EDGE || 1920),
    rendersDir = null,
    force = false,
    onProgress = null,
  } = {},
) {
  const normalizedBackend = String(backend).toLowerCase();
  if (!["api", "agy", "pi"].includes(normalizedBackend)) {
    throw new Error(`Unsupported backend "${backend}". Expected one of: api, agy, pi.`);
  }

  if (normalizedBackend === "api" && (!apiKey || apiKey === "your_api_key_here")) {
    throw new Error(
      "Missing OPENAI_API_KEY for 'api' backend. Set it in .env, pass --api-key, or use --backend agy / --backend pi.",
    );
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
  await mkdir(renderOutputDir, { recursive: true });
  await mkdir(logsDir, { recursive: true });

  const pendingItems = force ? items : items.filter((item) => item.status !== "PROCESSED");
  if (pendingItems.length === 0) {
    return {
      backend: normalizedBackend,
      convertedCount: 0,
      totalPages: items.length,
      itemsPath,
      renderOutputDir,
    };
  }

  const systemPrompt = buildSystemPrompt({
    digest: metadata.digest,
    targetLang,
  });

  let convertedCount = 0;
  let previousContext = "";

  for (let i = 0; i < pendingItems.length; i += batchSize) {
    const batch = pendingItems.slice(i, i + batchSize);
    const renderRequests = batch.map((item) => ({
      page: item.page,
      scale: maxEdge / Math.max(item.width, item.height),
    }));

    const pngBuffers = await renderPages(sourcePdfPath, renderRequests);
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

    let result;
    const batchTag = `batch-${batch[0].page}-${batch[batch.length - 1].page}`;
    const agyLogFile = path.join(logsDir, `${batchTag}.agy.log`);
    if (normalizedBackend === "agy") {
      result = await callAgyCli({
        packageDir: resolvedDir,
        systemPrompt,
        batchPromptText,
        imagePaths,
        model: model || process.env.AGY_MODEL || null,
        effort,
        logFile: agyLogFile,
        agyBin: agyBin || process.env.AGY_BIN || "agy",
      });
    } else if (normalizedBackend === "pi") {
      result = await callPiCli({
        packageDir: resolvedDir,
        systemPrompt,
        batchPromptText,
        imagePaths,
        model: model || process.env.PI_MODEL || null,
        provider: provider || process.env.PI_PROVIDER || null,
        thinking,
        piBin: piBin || process.env.PI_BIN || (process.platform === "win32" ? "pi.cmd" : "pi"),
      });
    } else {
      const userContent = [{ type: "text", text: batchPromptText }];
      for (let j = 0; j < batch.length; j++) {
        userContent.push({ type: "text", text: `[原页渲染图：Page ${batch[j].page}]` });
        userContent.push({
          type: "image_url",
          image_url: {
            url: `data:image/png;base64,${pngBuffers[j].toString("base64")}`,
            detail: "high",
          },
        });
      }
      result = await callVisionApi({
        apiKey,
        baseUrl,
        model: model || process.env.OPENAI_MODEL || "gpt-4o",
        systemPrompt,
        userContent,
      });
    }

    const pageEntries = Array.isArray(result?.pages)
      ? result.pages
      : Array.isArray(result?.translations)
        ? result.translations
        : [];
    const byPage = new Map(pageEntries.map((entry) => [Number(entry.page), entry.markdown]));

    const missingPages = batch.filter((item) => !byPage.has(item.page)).map((item) => item.page);
    if (missingPages.length > 0) {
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

    for (const item of batch) {
      const markdown = String(byPage.get(item.page) ?? "");
      item.dst = markdown;
      item.status = "PROCESSED";
      convertedCount++;
      if (markdown.trim()) {
        previousContext = markdown.trim().slice(-600);
      }
    }

    await writeFile(itemsPath, JSON.stringify(items, null, 2), "utf8");
    if (typeof onProgress === "function") {
      onProgress({
        backend: normalizedBackend,
        batchStart: batch[0].page,
        batchEnd: batch[batch.length - 1].page,
        convertedCount,
        totalPending: pendingItems.length,
      });
    }
  }

  return {
    backend: normalizedBackend,
    convertedCount,
    totalPages: items.length,
    itemsPath,
    renderOutputDir,
  };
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
  { includePageMarkers = false, extractImages = true, imageMaxEdge = 1920 } = {},
) {
  const resolvedDir = path.resolve(packageDir);
  const resolvedOut = path.resolve(outputMdPath);
  const items = JSON.parse(await readFile(path.join(resolvedDir, "items.json"), "utf8"));
  const pageMap = new Map(items.map((it) => [it.page, it]));

  const cropTasks = [];
  const sections = [];

  for (const item of items) {
    if (item.omit === true) continue;
    let content = item.status === "PROCESSED" ? (item.dst ?? "") : "";
    if (!content.trim()) continue;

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
          const fileName = `page-${targetPage}-${imgIndex}.png`;
          cropTasks.push({
            fileName,
            request: {
              page: targetPage,
              region: { page: targetPage, ...region },
              scale: Math.min(3, imageMaxEdge / Math.max(region.width, region.height)),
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
    const pngBuffers = renderPdfPages(
      sourcePdfBytes,
      cropTasks.map((t) => t.request),
    );
    for (let i = 0; i < cropTasks.length; i++) {
      await writeFile(path.join(imagesDir, cropTasks[i].fileName), pngBuffers[i]);
      extractedImages++;
    }
  }

  const finalMarkdown = sections.join("\n\n---\n\n") + (sections.length ? "\n" : "");
  await mkdir(path.dirname(resolvedOut), { recursive: true });
  await writeFile(resolvedOut, finalMarkdown, "utf8");

  return {
    outputPath: resolvedOut,
    exportedPages: sections.length,
    totalPages: items.length,
    extractedImages,
  };
}
