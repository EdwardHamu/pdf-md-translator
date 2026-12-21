#!/usr/bin/env node
import "dotenv/config";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspectPdf, prepareAndPack, renderPages, unpackGeneric, packGeneric } from "./pdf.mjs";
import { convertGenericPackageToMarkdown, exportMarkdownFromPackage } from "./agent-translator.mjs";
import { loadConfigFile, resolveRuntimeOptions } from "./config.mjs";
import { blockedItem } from "./blocked-output.mjs";
import { exportComicPdf } from "./comic-typeset.mjs";
import { exportComicEpub } from "./epub.mjs";
import { exportOcrPdf } from "./ocr-pdf.mjs";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const booleanFlags = new Set([
    "typeset", "ocr-pdf", "epub", "force", "tile-scan", "refine-review-additions", "pixel-calibration", "stage-cache",
    "model-json-repair", "review-fallback",
  ]);
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--") && positionals[0] === "retry" && Object.hasOwn(flags, arg.replace(/^--(?:no-)?/, ""))) {
      throw new Error(`Duplicate option for retry: ${arg}`);
    }
    if (arg.startsWith("--no-")) {
      flags[arg.slice(5)] = false;
    } else if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (!booleanFlags.has(key) && next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { command: positionals[0], args: positionals.slice(1), flags };
}

function printProgress(p) {
  if (p.event === "page-image") {
    const label = { illustration: "插图", mixed: "图文混排", uncertain: "类型不确定" }[p.type];
    console.error(`[页面判断] 第 ${p.page} 页 | ${label}，保留整页图片${p.needsReview ? "，待人工核对" : ""}`);
    return;
  }
  if (p.event === "empty-ocr") {
    console.error(`[空结果复查] 第 ${p.page} 页 | ${p.detail}`);
    return;
  }
  if (p.event === "blocked-scan") {
    console.error(`[复查] 命中 ${p.pages.length} 页：${p.pages.join(", ") || "无"}`);
    return;
  }
  if (p.event === "blocked-page") {
    console.error(`[失败] 第 ${p.page} 页 | blocked by content safety filters | 已标记未完成，继续下一页`);
    return;
  }
  if (p.event === "backend-fallback") {
    console.error(`[后端切换] ${p.tag} 遇到 content_filter，${p.from} → ${p.backend}，重试本次请求；${p.cooldownMinutes} 分钟后切回。`);
    return;
  }
  if (p.event === "backend-restore") {
    console.error(`[后端恢复] ${p.from} → ${p.backend}`);
    return;
  }
  if (!p.event) {
    console.error(`[${p.backend} Batch ${p.batchStart}-${p.batchEnd}] 已转换 ${p.convertedCount}/${p.totalPending} 页`);
    return;
  }
  const { event, backend, batchStart: page, totalPages, completedPages, convertedCount, failedCount, totalPending, stats } = p;
  const percent = totalPages ? (100 * completedPages / totalPages).toFixed(2) : "0.00";
  const book = `全书完成 ${completedPages}/${totalPages} (${percent}%)`;
  if (event === "plan") {
    const sources = Object.entries(p.byBackend).map(([name, count]) => `${name} ${count} 页`).join("、");
    console.error(`[识别计划] ${book} | 复用 ${p.reusedCount} 页${sources ? `（${sources}）` : ""} | 本轮待处理 ${totalPending} 页`);
    return;
  }
  if (event === "start") {
    console.error(`[开始] 第 ${page} 页 | ${backend} | 本轮第 ${convertedCount + failedCount + 1}/${totalPending} 页`);
    return;
  }
  const progress = `${book} | 本轮已处理 ${convertedCount + failedCount}/${totalPending}（成功 ${convertedCount}，失败 ${failedCount}）`;
  const recovery = `JSON 修复 ${stats?.jsonRepairs ?? 0}，重试 ${stats?.jsonRetries ?? 0}，拆分 ${stats?.jsonSplits ?? 0}，复核回退 ${Number(stats?.reviewFallback ?? 0)}`;
  if (event === "failed") {
    const reason = p.error.replace(/\s+/g, " ").slice(0, 220);
    console.error(`[失败] 第 ${page} 页 | ${reason} | ${progress} | ${p.fatal ? "系统错误，停止处理" : "已记录，继续处理其余页面"}\n  ${recovery}`);
    return;
  }
  console.error(`[成功] 第 ${page} 页 | ${progress}\n  请求 ${stats.requests}，缓存命中 ${stats.cacheHits}，精读 ${stats.refined} 区，分块新增 ${stats.tileAdditions}，复核新增 ${stats.reviewAdditions}，恢复 ${stats.restored} 框，校准 ${stats.calibrated} 框，${recovery}`);
}

function printComicSummary({ comicSummary, comicReportPath }) {
  if (!comicSummary) return;
  const { processedPages, totalPages, recoveryEvents, uncertainRegions, manualReviewRegions } = comicSummary;
  console.error(`漫画识别 ${processedPages}/${totalPages} 页，恢复事件 ${recoveryEvents} 次，不确定 ${uncertainRegions} 区，建议人工核对 ${manualReviewRegions} 区。报告：${comicReportPath}`);
}

function printHelp() {
  console.log(`pdf-generic-translator — 漫画双层 OCR PDF 与文档 Markdown 转换工具

用法:
  node src/cli.mjs inspect [<input.pdf>] [--config <config.json>]
      检查 PDF 页数、尺寸、digest 和文本摘要。

  node src/cli.mjs pack [<input.pdf>] [--out <output.pdf.generic>] [--overwrite] [--config <config.json>]
      使用 MuPDF 提取 PDF 页面与文本，并封装为 .generic 通用包。

  node src/cli.mjs unpack <input.pdf.generic> [--out <dir>] [--overwrite]
      解包 .generic 文件到工作目录。

  node src/cli.mjs render [<input.pdf_or_dir>] [--pages 1-5] [--max-edge 1920] [--out <renders_dir>]
      将指定页渲染为 PNG 供视觉检查或喂给多模态模型。

  node src/cli.mjs convert <package_dir> [--mode document|comic] [--config <config.json>] [--backend api|agy|pi] [--model <model>] [--batch-size 5] [--max-edge <像素>] [--force] [--target <目标语言>]
      调用多模态 Agent（支持 OpenAI API、本地 agy CLI、本地 pi CLI），结合原页渲染图将每页转换为 Markdown（默认不翻译）。

  node src/cli.mjs check-empty [<package_dir>]
      只读检查普通文档中已完成但结果为空的页面，区分疑似漏识别页与空白页。
  node src/cli.mjs retry-empty [<package_dir>]
      仅调用本地 Umi-OCR 补识别疑似漏识别的空结果，不调用模型。
  node src/cli.mjs check-blocked [<package_dir>]
      只读复查被内容安全提示污染的页面；有多本书时请指定工作包目录。
  node src/cli.mjs retry-blocked [<package_dir>] [--mode document|comic] [--backend api|agy|pi]
      仅将命中页判为未完成，逐页重新识别一次，不重建工作包。

  node src/cli.mjs retry <package_dir> [--pages 43,53,132-134] [--backend api|agy|pi] [--config <config.json>]
      仅重试漫画失败页；--pages 显式指定页码时可包含已完成页。请沿用原转换配置（如 --coordinate-level、--target）。
      不支持 --force、--overwrite 或 --repack。仅更新工作包，全书完成后请用 export-ocr-pdf 或 run 生成双层 PDF。

  node src/cli.mjs export-md <package_dir> [--out <output.md>] [--page-markers] [--no-extract-images]
      将已转换的包内每页 Markdown 合并导出为单个 .md 文件，并自动从 source.pdf 裁剪插图到 images/ 目录。

  node src/cli.mjs export-comic <package_dir> --out <output.pdf> [--max-edge 4096]
      从已翻译的漫画包独立导出排版 PDF，不调用模型。

  node src/cli.mjs export-ocr-pdf <package_dir> --out <output.pdf> [--coordinate-level word|line|region]
      从已识别的漫画包导出双层 PDF（原页 + 可搜索的原文文字层），不调用模型，不覆盖已有文件。

  node src/cli.mjs export-epub <package_dir> --out <output.epub> [--text-mode transparent|debug|replace]
      仅为兼容旧版保留的独立 EPUB 导出，不调用模型。

  node src/cli.mjs run [<input.pdf>] [--mode document|comic] [--no-ocr-pdf] [--ocr-out <output.pdf>] [--config <config.json>] [--backend api|agy|pi] [--workdir <dir>] [--batch-size 5] [--overwrite] [--force] [--target <目标语言>] [--typeset] [--comic-out <output.pdf>]
      --workdir 是工作根目录（默认 work），每本 PDF 按文件名建立子目录，漫画目录追加 .comic。
      漫画模式默认直接生成 work/book.comic/book.ocr.pdf，不导出 EPUB、Markdown 或回封结果包。
      --ocr-out 指定新的双层 PDF 路径（不覆盖已有文件）；--no-ocr-pdf 关闭自动导出。
      文档模式执行 pack -> unpack -> convert -> export-md -> repack。
      若已在 config.json 中配置好 input/backend/model 等参数，可直接运行: node src/cli.mjs run
      漫画翻译排版示例: node src/cli.mjs run book.pdf --mode comic --reading-direction rtl --target 中文 --typeset
      --typeset（或 comic.typeset: true）额外输出 book.comic.pdf，--no-typeset 可关闭。
      --out <文件.md> 或 --typeset 同时导出 Markdown；开启排版时可用 --out <文件.pdf> 指定排版 PDF 路径。
      run / convert / retry 均可用 --coordinate-level word|line|region 指定原文坐标粒度（默认 word）。

  run / convert / retry 漫画 JSON 恢复选项:
      --json-retries <N> 设置 JSON 重试次数；--no-model-json-repair 关闭模型修复；--no-review-fallback 关闭复核回退。

  run / convert 选项:
      --mode document（默认）按批转换，长边默认 1920；--mode comic 逐页转换，长边默认 4096。
      --target <目标语言> 覆盖配置中的 targetLang；--no-target 禁用翻译。未设置目标语言时默认不翻译。
      --reading-direction auto|rtl|ltr 设置漫画阅读方向（默认 auto）。
      --concurrency <1-8> 设置漫画处理并发数（默认 2）。
      --region-batch-size <1-12> 设置每批精识别的区域数（默认 6）。
      --refine-strategy auto|all 自动选择精识别区域（默认 auto）或精识别全部区域。
      --no-tile-scan 关闭分块扫描；--no-refine-review-additions 跳过复查新增区域的精识别。
      --no-pixel-calibration 关闭像素校准；--no-stage-cache 关闭分阶段缓存。
      --max-edge <像素> 覆盖长边配置（漫画使用 comic.maxEdge）；--force 强制重新转换。
      run 默认工作目录为 work/<文件名>，漫画模式为 work/<文件名>.comic。

  node src/cli.mjs pi-models [search]
      列出本地 pi CLI 可用的模型列表（等价于 pi --list-models）。
`);
}

function parsePageRange(spec, totalPages) {
  if (!spec || spec === true) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  const pages = new Set();
  for (const part of String(spec).split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed.includes("-")) {
      const [startStr, endStr] = trimmed.split("-");
      const start = Math.max(1, Number(startStr));
      const end = Math.min(totalPages, Number(endStr));
      for (let p = start; p <= end; p++) pages.add(p);
    } else {
      const p = Number(trimmed);
      if (p >= 1 && p <= totalPages) pages.add(p);
    }
  }
  return [...pages].sort((a, b) => a - b);
}

function parseRetryPages(spec) {
  if (spec === undefined) return "failed";
  const invalid = new Error("Invalid --pages: expected positive page numbers or ascending ranges (e.g. 43,53,132-134)");
  if (typeof spec !== "string") throw invalid;
  const pages = new Set();
  let expanded = 0;
  for (const part of spec.split(",")) {
    const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(part.trim());
    if (!match) throw invalid;
    const start = Number(match[1]);
    const end = Number(match[2] ?? match[1]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) throw invalid;
    // Bound expansion before the converter checks the actual package page count.
    expanded += end - start + 1;
    if (expanded > 1_000_000) throw new Error("Invalid --pages: selection too large");
    for (let page = start; page <= end; page++) pages.add(page);
  }
  return [...pages].sort((a, b) => a - b);
}

async function assertSafeOutput(output, ...sources) {
  // 比较路径也能保护尚未解包的 source.pdf；已有文件另查硬链接和符号链接。
  const fileStat = (file) => stat(file, { bigint: true }).catch((err) => {
    if (err.code !== "ENOENT") throw err;
    return null;
  });
  const dest = await fileStat(output);
  for (const source of sources) {
    const src = dest && await fileStat(source);
    if (!path.relative(source, output) || (src && src.dev === dest.dev && src.ino === dest.ino)) {
      throw new Error(`Refusing to overwrite source PDF: ${source}`);
    }
  }
}

// 导出器以独占方式创建文件；在调用 OCR 之前就检查目标是否已存在。
async function assertNewOutput(output, format, hint) {
  try {
    await lstat(output);
  } catch (err) {
    if (err.code === "ENOENT") return;
    throw err;
  }
  throw new Error(`${format} already exists: ${output}. ${hint}`);
}

function bookDirectory(opts, input) {
  const name = path.parse(input).name;
  if (!name || /^\.+$/.test(name)) throw new Error("Invalid PDF filename");
  return path.resolve(opts.workdir || "work", opts.mode === "comic" ? name + ".comic" : name);
}

async function exists(file) {
  try { await lstat(file); return true; }
  catch (err) { if (err.code === "ENOENT") return false; throw err; }
}

async function defaultPackage(opts) {
  const root = path.resolve(opts.workdir || "work");
  const legacy = path.join(root, "package");
  if (opts.input) {
    const named = path.join(bookDirectory(opts, opts.input), "package");
    if (await exists(named)) return named;
    if (opts.workdir && await exists(path.join(legacy, "pdf.json")) &&
        (await detectResumePackage(opts.input, legacy)).canResume) return legacy;
    return named;
  }
  const candidates = [];
  if (await exists(path.join(legacy, "items.json"))) candidates.push(legacy);
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name, "package");
    if (await exists(path.join(dir, "items.json"))) candidates.push(dir);
  }
  if (candidates.length !== 1) {
    throw new Error(`工作目录中找到 ${candidates.length} 个工作包，请明确指定 <书名>/package：\n${candidates.join("\n")}`);
  }
  return candidates[0];
}

async function detectResumePackage(inputPdfPath, unpackedDir) {
  try {
    const [pdfMetaRaw, itemsRaw, sourcePdfBytes] = await Promise.all([
      readFile(path.join(unpackedDir, "pdf.json"), "utf8"),
      readFile(path.join(unpackedDir, "items.json"), "utf8"),
      readFile(inputPdfPath),
      stat(path.join(unpackedDir, "source.pdf")),
    ]);
    const pdfMeta = JSON.parse(pdfMetaRaw);
    const items = JSON.parse(itemsRaw);
    const currentDigest = createHash("sha256").update(sourcePdfBytes).digest("hex");
    if (pdfMeta?.digest === currentDigest && Array.isArray(items) && items.length > 0) {
      const processedCount = items.filter((it) => it.status === "PROCESSED").length;
      return {
        canResume: true,
        digest: currentDigest,
        pages: items.length,
        processedCount,
      };
    }
    return { canResume: false, reason: "digest_mismatch" };
  } catch {
    return { canResume: false, reason: "not_initialized" };
  }
}

async function listPiModels(piBin, search = "") {
  const args = ["--list-models"];
  if (search) args.push(search);
  const isWinCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(piBin);
  const cmd = isWinCmd ? "cmd.exe" : piBin;
  const finalArgs = isWinCmd ? ["/d", "/c", piBin, ...args] : args;

  await new Promise((resolve, reject) => {
    const child = spawn(cmd, finalArgs, { stdio: "inherit", windowsHide: true });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${piBin} --list-models exited with code ${code}`));
    });
  });
}

function conversionOptions(opts) {
  return {
    mode: opts.mode,
    coordinateLevel: opts.ocrPdf.coordinateLevel,
    comic: opts.comic,
    jsonRecovery: opts.jsonRecovery,
    backend: opts.backend,
    fallback: opts.fallback,
    umiOcr: opts.umiOcr,
    pageDetection: opts.pageDetection,
    apiKey: opts.apiKey,
    baseUrl: opts.baseUrl,
    model: opts.model,
    provider: opts.provider,
    effort: opts.effort,
    thinking: opts.thinking,
    agyBin: opts.agyBin,
    piBin: opts.piBin,
    targetLang: opts.targetLang,
    batchSize: opts.batchSize,
    maxEdge: opts.maxEdge,
    force: opts.force,
    onProgress: printProgress,
  };
}

async function main() {
  const { command, args, flags } = parseArgs(process.argv.slice(2));
  if (!command || command === "help" || flags.help) {
    printHelp();
    return;
  }

  const { path: configPath, data: fileConfig } = await loadConfigFile(
    typeof flags.config === "string" ? flags.config : null,
    PROJECT_ROOT,
  );
  if (command === "retry" || command === "retry-blocked") {
    // A misspelled selector must not silently retry every failed page.
    const allowed = new Set([
      "pages", "mode", "config", "backend", "model", "api-key", "base-url", "provider", "thinking", "effort", "pi-bin", "agy-bin",
      "target", "batch-size", "max-edge", "coordinate-level", "reading-direction", "concurrency", "region-batch-size",
      "refine-strategy", "tile-scan", "refine-review-additions", "pixel-calibration", "stage-cache",
      "json-retries", "model-json-repair", "review-fallback",
    ]);
    if (command === "retry-blocked") allowed.add("workdir");
    for (const key of Object.keys(flags)) {
      if (!allowed.has(key)) throw new Error(`retry cannot be used with --${key}`);
    }
    if (args.length > 1) throw new Error(`Expected ${command} <package_dir>`);
    if (command === "retry") {
      if (flags.mode !== undefined && String(flags.mode).toLowerCase() !== "comic") throw new Error("retry requires --mode comic");
      flags.mode = "comic";
    } else if (flags.pages !== undefined) throw new Error("retry-blocked does not accept --pages");
  }
  if (command === "export-comic" || command === "export-ocr-pdf") flags.mode = "comic";
  if (command !== "export-epub" && (flags.epub || flags["epub-out"] !== undefined)) {
    throw new Error("--epub/--epub-out 已停用；请用 --mode comic 和 --ocr-out <output.pdf> 生成双层 PDF，或单独运行 export-epub。");
  }
  if (command === "export-epub") {
    if (flags.epub === false) throw new Error("export-epub cannot be used with --no-epub");
    flags.epub = true;
  }
  const opts = resolveRuntimeOptions(flags, fileConfig);

  if (command === "check-empty" || command === "retry-empty") {
    const packageDir = args[0] || await defaultPackage(opts);
    if (!packageDir || args.length > 1 || Object.keys(flags).some(k => !["config", "workdir", "mode", "max-edge"].includes(k))) {
      throw new Error(`Expected ${command} [<package_dir>] [--config <file>] [--mode document]`);
    }
    if (opts.mode !== "document") throw new Error(`${command} requires --mode document`);
    const result = await convertGenericPackageToMarkdown(packageDir, {
      ...conversionOptions(opts), force: false, retryPages: command === "check-empty" ? "check-empty" : "empty",
    });
    console.log(JSON.stringify({ packageDir, totalPages: result.totalPages, ...result.emptyOcr }, null, 2));
    return;
  }

  if (command === "check-blocked" || command === "retry-blocked") {
    const packageDir = args[0] || await defaultPackage(opts);
    if (!packageDir || args.length > 1) throw new Error(`Expected ${command} <package_dir>`);
    const items = JSON.parse(await readFile(path.join(packageDir, "items.json"), "utf8"));
    const hits = items.filter(blockedItem);
    const summary = { packageDir, totalPages: items.length, blockedPages: hits.map(item => item.page) };
    if (command === "check-blocked" || !hits.length) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }
    if (flags.mode === undefined && hits.some(i => i.comic) && opts.mode !== "comic") {
      throw new Error("检测到漫画识别数据，请确认 --mode comic 后重试");
    }
    const result = await convertGenericPackageToMarkdown(packageDir, {
      ...conversionOptions(opts), force: false, retryPages: "blocked",
    });
    const current = JSON.parse(await readFile(path.join(packageDir, "items.json"), "utf8"));
    const blockedPages = current.filter(blockedItem).map(item => item.page);
    console.log(JSON.stringify({ ...summary, ...result, retriedPages: summary.blockedPages, blockedPages }, null, 2));
    console.error("已更新工作包，已有导出文件未改动。请使用 export-md 或 export-ocr-pdf 重新导出。");
    return;
  }

  if (command === "pi-models") {
    await listPiModels(opts.piBin, args[0] || "");
    return;
  }

  if (command === "inspect") {
    const input = args[0] || opts.input;
    if (!input) throw new Error("Missing <input.pdf> (or set 'input' in config.json)");
    const info = await inspectPdf(input);
    console.log(
      JSON.stringify(
        {
          digest: info.digest,
          pageCount: info.pages.length,
          pages: info.pages.map((p) => ({
            page: p.page,
            width: Math.round(p.width),
            height: Math.round(p.height),
            rotation: p.rotation,
            label: p.label,
            textLength: p.text.length,
          })),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === "pack") {
    const input = args[0] || opts.input;
    if (!input) throw new Error("Missing <input.pdf> (or set 'input' in config.json)");
    const output = opts.out || `${input}.generic`;
    const result = await prepareAndPack(input, output, { overwrite: opts.overwrite });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "unpack") {
    const input = args[0];
    if (!input) throw new Error("Missing <input.pdf.generic>");
    const outDir = opts.out || input.replace(/\.generic$/i, "") + ".unpacked";
    const result = await unpackGeneric(input, outDir, { overwrite: opts.overwrite });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "render") {
    const input = args[0] || opts.input;
    if (!input) throw new Error("Missing <input.pdf_or_dir>");
    const pdfPath = input.toLowerCase().endsWith(".pdf") ? input : path.join(input, "source.pdf");
    const info = await inspectPdf(pdfPath);
    const selectedPages = parsePageRange(opts.pages, info.pages.length);
    const outDir = path.resolve(opts.out || path.join(path.dirname(pdfPath), "renders"));
    await mkdir(outDir, { recursive: true });

    const requests = selectedPages.map((p) => {
      const pageMeta = info.pages[p - 1];
      return {
        page: p,
        scale: opts.maxEdge / Math.max(pageMeta.width, pageMeta.height),
      };
    });
    const buffers = await renderPages(pdfPath, requests);
    const files = [];
    for (let i = 0; i < selectedPages.length; i++) {
      const file = path.join(outDir, `page-${selectedPages[i]}.png`);
      await writeFile(file, buffers[i]);
      files.push(file);
    }
    console.log(JSON.stringify({ rendered: files.length, outDir, files }, null, 2));
    return;
  }

  if (command === "convert" || command === "translate" || command === "retry") {
    const packageDir = args[0];
    if (!packageDir) throw new Error("Missing <package_dir>");
    if (configPath) console.error(`[Config] ${configPath}`);
    const options = conversionOptions(opts);
    if (command === "retry") {
      options.retryPages = parseRetryPages(flags.pages);
      options.force = false;
    }
    const result = await convertGenericPackageToMarkdown(packageDir, options);
    printComicSummary(result);
    if (command === "retry") {
      console.error(`本轮重试成功 ${result.convertedCount} 页。仅更新工作包；全书成功完成后，请使用 export-ocr-pdf 或 run 生成双层 PDF。`);
    }
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "export-epub") {
    const packageDir = args[0];
    if (!packageDir) throw new Error("Missing <package_dir>");
    const output = flags.out ?? (opts.epub.out || opts.out);
    if (typeof output !== "string" || !/\.epub$/i.test(output)) throw new Error("Expected --out <output.epub>");
    const outputPath = path.resolve(output);
    await assertNewOutput(outputPath, "EPUB", "Choose a new --out.");
    const result = await exportComicEpub(packageDir, outputPath, opts.epub);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "export-ocr-pdf") {
    const packageDir = args[0];
    if (!packageDir) throw new Error("Missing <package_dir>");
    const output = flags.out ?? opts.ocrPdf.out;
    if (typeof output !== "string" || !/\.pdf$/i.test(output)) throw new Error("Expected --out <output.pdf>");
    const outputPath = path.resolve(output);
    await assertSafeOutput(outputPath, path.join(packageDir, "source.pdf"));
    await assertNewOutput(outputPath, "OCR PDF", "Choose a new --out.");
    const result = await exportOcrPdf(packageDir, outputPath, { coordinateLevel: opts.ocrPdf.coordinateLevel });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "export-comic") {
    const packageDir = args[0];
    if (!packageDir) throw new Error("Missing <package_dir>");
    const output = flags.out ?? opts.comicOut ?? opts.out;
    if (typeof output !== "string" || !/\.pdf$/i.test(output)) throw new Error("Expected --out <output.pdf>");
    const outputPath = path.resolve(output);
    await assertSafeOutput(outputPath, path.join(packageDir, "source.pdf"));
    const result = await exportComicPdf(packageDir, outputPath, { maxEdge: opts.maxEdge });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "export-md") {
    const packageDir = args[0];
    if (!packageDir) throw new Error("Missing <package_dir>");
    const outMd = opts.out || path.join(packageDir, "output.md");
    const result = await exportMarkdownFromPackage(packageDir, outMd, {
      includePageMarkers: opts.includePageMarkers,
      extractImages: opts.extractImages,
      imageMaxEdge: opts.maxEdge,
      pageDetection: opts.pageDetection,
    });
    if (result.reviewPages.length) console.error(`[待核对] 第 ${result.reviewPages.join(", ")} 页已保留原页`);
    if (result.skippedBlockedPages.length) {
      console.error(`[警告] 导出的 Markdown 缺少被拦截的第 ${result.skippedBlockedPages.join(", ")} 页。请执行 retry-blocked 后重新导出。`);
    }
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "run") {
    const input = args[0] || opts.input;
    if (!input) throw new Error("Missing <input.pdf> (or set 'input' in config.json)");
    if (configPath) console.error(`[Config] ${configPath}`);

    const isComic = opts.mode === "comic";
    if (!isComic && (flags["ocr-out"] !== undefined || flags["ocr-pdf"])) {
      throw new Error("--ocr-out and --ocr-pdf require --mode comic");
    }
    if (opts.typeset && (!isComic || typeof opts.targetLang !== "string" || !opts.targetLang.trim())) {
      throw new Error("--typeset requires --mode comic and --target <language> (e.g. --target 中文)");
    }
    const baseName = path.basename(input, path.extname(input));
    const workDir = bookDirectory(opts, input);
    console.error(`[书籍目录] ${workDir}`);
    const genericPath = path.join(workDir, `${baseName}.pdf.generic`);
    const unpackedDir = path.join(workDir, "package");
    const convertedGenericPath = path.join(workDir, `${baseName}.markdown.pdf.generic`);
    const pdfOut = opts.typeset && /\.pdf$/i.test(opts.out) ? opts.out : null;
    const outMdPath = opts.out && !pdfOut
      ? path.resolve(opts.out)
      : (!isComic || opts.typeset ? path.join(workDir, `${baseName}.md`) : null);
    const comicPdfPath = opts.typeset
      ? path.resolve(pdfOut || opts.comicOut || path.join(workDir, `${baseName}.comic.pdf`))
      : null;
    const ocrPdfPath = opts.ocrPdf.enabled
      ? path.resolve(opts.ocrPdf.out || path.join(workDir, `${baseName}.ocr.pdf`))
      : null;
    const packageSource = path.join(unpackedDir, "source.pdf");
    if (outMdPath) {
      await assertSafeOutput(outMdPath, input, packageSource);
      if (isComic && /\.pdf$/i.test(outMdPath)) throw new Error("Use --ocr-out <output.pdf> for OCR PDF or --out <output.md> for Markdown");
    }
    if (comicPdfPath) {
      if (!/\.pdf$/i.test(comicPdfPath)) throw new Error("Expected --comic-out <output.pdf>");
      await assertSafeOutput(comicPdfPath, input, packageSource);
      await assertNewOutput(comicPdfPath, "PDF", "Choose a new --comic-out or use --no-typeset.");
    }
    if (ocrPdfPath) {
      if (comicPdfPath && !path.relative(comicPdfPath, ocrPdfPath)) throw new Error("--comic-out and --ocr-out must be different paths");
      await assertSafeOutput(ocrPdfPath, input, packageSource);
      await assertNewOutput(ocrPdfPath, "OCR PDF", "Choose a new --ocr-out or use --no-ocr-pdf.");
    }

    // Do not let a same-named book silently replace a different work package.
    const initialized = await exists(unpackedDir);
    let resumeCheck = initialized ? await detectResumePackage(input, unpackedDir) : { canResume: false };
    if (initialized && !resumeCheck.canResume && !flags.repack) {
      throw new Error(`书籍目录已有不同或不完整的工作包：${unpackedDir}。请更换文件名或工作根目录；确认重建才可使用 --repack。`);
    }
    if (!initialized && opts.workdir && !flags.repack) {
      const legacy = path.resolve(opts.workdir, "package");
      if (await exists(path.join(legacy, "pdf.json"))) {
        if (!path.relative(legacy, workDir)) throw new Error("书名与旧版 package 目录冲突，请重命名 PDF");
        const prior = await detectResumePackage(input, legacy);
        if (prior.canResume) {
          await mkdir(workDir, { recursive: true });
          const temp = await mkdtemp(path.join(workDir, ".import-"));
          try {
            await cp(legacy, temp, { recursive: true, force: false, errorOnExist: true });
            await rename(temp, unpackedDir);
          } finally {
            await rm(temp, { recursive: true, force: true });
          }
          console.error(`[兼容] 已复制匹配的旧工作包，原目录不变：${legacy}`);
          resumeCheck = prior;
        }
      }
    }
    let pagesCount;
    let digest;
    let mode;

    if (resumeCheck.canResume && !flags["repack"]) {
      mode = "resume";
      pagesCount = resumeCheck.pages;
      digest = resumeCheck.digest;
      console.error(
        `[1/5] 检测到可断点续转工程 (digest 一致，历史完成 ${resumeCheck.processedCount}/${pagesCount} 页)，跳过封包与解包`,
      );
      console.error(`[2/5] 复用工作目录: ${unpackedDir}`);
    } else {
      mode = "new";
      // 解包会先递归删除旧目录，不能让自定义 --workdir 连同输入一起删除。
      const relativeInput = path.relative(unpackedDir, input);
      if (!path.isAbsolute(relativeInput) && !relativeInput.startsWith(`..${path.sep}`)) {
        throw new Error(`Input PDF must be outside the unpack directory: ${unpackedDir}`);
      }
      const overwritePack = opts.overwrite || Boolean(flags.repack);
      console.error(`[1/5] 检测到新文件，提取 PDF 并封装 .generic 包: ${genericPath}`);
      const packed = await prepareAndPack(input, genericPath, { overwrite: overwritePack });
      pagesCount = packed.pages;
      digest = packed.digest;

      console.error(`[2/5] 解包工作目录: ${unpackedDir}`);
      await unpackGeneric(genericPath, unpackedDir, { overwrite: Boolean(flags.repack) });
    }

    console.error(
      `[3/5] 多模态 Agent (${opts.backend}${opts.model ? ` / ${opts.model}` : ""}) ${isComic ? "漫画 OCR 识别" : "结合渲染图转换为 Markdown"} (${pagesCount} 页)...`,
    );
    const conversion = await convertGenericPackageToMarkdown(unpackedDir, conversionOptions(opts));

    printComicSummary(conversion);
    let ocrPdfReport;
    if (ocrPdfPath) {
      console.error(`[4/5] 导出双层 OCR PDF: ${ocrPdfPath}`);
      ocrPdfReport = await exportOcrPdf(unpackedDir, ocrPdfPath, { coordinateLevel: opts.ocrPdf.coordinateLevel });
    }

    let exported;
    if (outMdPath) {
      console.error(`[4/5] 自动导出合并 Markdown（含插图裁剪）: ${outMdPath}`);
      exported = await exportMarkdownFromPackage(unpackedDir, outMdPath, {
        includePageMarkers: opts.includePageMarkers,
        extractImages: opts.extractImages,
        imageMaxEdge: opts.maxEdge,
        pageDetection: opts.pageDetection,
      });
    }

    let comicReport;
    if (comicPdfPath) {
      console.error(`[4/5] 导出漫画排版 PDF: ${comicPdfPath}`);
      comicReport = await exportComicPdf(unpackedDir, comicPdfPath, { maxEdge: opts.maxEdge });
      console.error(`  -> 已嵌字 ${comicReport.typeset}/${comicReport.regions}，保留原画 ${comicReport.skipped.length} 处（见 comicReport.skipped）`);
    }

    if (!isComic) {
      console.error(`[5/5] 回封含 Markdown 结果的 .generic 包: ${convertedGenericPath}`);
      await packGeneric(unpackedDir, convertedGenericPath, { overwrite: true });
    } else {
      console.error(`[5/5] 漫画处理完成，保留工作包: ${unpackedDir}`);
    }

    console.log(
      JSON.stringify(
        {
          mode,
          conversionMode: opts.mode,
          workDir,
          packageDir: unpackedDir,
          emptyOcr: conversion.emptyOcr,
          comicSummary: conversion.comicSummary,
          comicReportPath: conversion.comicReportPath,
          comicPdfOutput: comicPdfPath,
          comicReport,
          ocrPdfOutput: ocrPdfPath,
          ocrPdfReport,
          backend: opts.backend,
          model: opts.model,
          digest,
          pages: pagesCount,
          exportedPages: exported?.exportedPages,
          fullPageImages: exported?.fullPageImages,
          reviewPages: exported?.reviewPages,
          extractedImages: exported?.extractedImages,
          genericPackage: await exists(genericPath) ? genericPath : null,
          markdownGenericPackage: isComic ? null : convertedGenericPath,
          markdownOutput: exported?.outputPath ?? null,
        },
        null,
        2,
      ),
    );
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
