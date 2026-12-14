#!/usr/bin/env node
import "dotenv/config";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspectPdf, prepareAndPack, renderPages, unpackGeneric, packGeneric } from "./pdf.mjs";
import { convertGenericPackageToMarkdown, exportMarkdownFromPackage } from "./agent-translator.mjs";
import { loadConfigFile, resolveRuntimeOptions } from "./config.mjs";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--no-")) {
      flags[arg.slice(5)] = false;
    } else if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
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

function printHelp() {
  console.log(`pdf-generic-translator — PDF 提取封装 .generic 与多模态 Agent 转 Markdown 工具

用法:
  node src/cli.mjs inspect [<input.pdf>] [--config <config.json>]
      检查 PDF 页数、尺寸、digest 和文本摘要。

  node src/cli.mjs pack [<input.pdf>] [--out <output.pdf.generic>] [--overwrite] [--config <config.json>]
      使用 MuPDF 提取 PDF 页面与文本，并封装为 .generic 通用包。

  node src/cli.mjs unpack <input.pdf.generic> [--out <dir>] [--overwrite]
      解包 .generic 文件到工作目录。

  node src/cli.mjs render [<input.pdf_or_dir>] [--pages 1-5] [--max-edge 1920] [--out <renders_dir>]
      将指定页渲染为 PNG 供视觉检查或喂给多模态模型。

  node src/cli.mjs convert <package_dir> [--config <config.json>] [--backend api|agy|pi] [--model <model>] [--batch-size 5] [--max-edge 1920] [--force] [--target <可选目标语言>]
      调用多模态 Agent（支持 OpenAI API、本地 agy CLI、本地 pi CLI），结合原页渲染图将每页转换为 Markdown（默认不翻译）。

  node src/cli.mjs export-md <package_dir> [--out <output.md>] [--page-markers] [--no-extract-images]
      将已转换的包内每页 Markdown 合并导出为单个 .md 文件，并自动从 source.pdf 裁剪插图到 images/ 目录。

  node src/cli.mjs run [<input.pdf>] [--config <config.json>] [--backend api|agy|pi] [--workdir <dir>] [--batch-size 5] [--overwrite]
      一键执行完整流程：pack -> unpack -> convert -> export-md -> repack（默认不翻译）。
      若已在 config.json 中配置好 input/backend/model 等参数，可直接运行: node src/cli.mjs run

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
  const opts = resolveRuntimeOptions(flags, fileConfig);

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

  if (command === "convert" || command === "translate") {
    const packageDir = args[0];
    if (!packageDir) throw new Error("Missing <package_dir>");
    if (configPath) console.error(`[Config] ${configPath}`);
    const result = await convertGenericPackageToMarkdown(packageDir, {
      backend: opts.backend,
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
      onProgress: (p) => {
        console.error(
          `[${p.backend} Batch ${p.batchStart}-${p.batchEnd}] 已转换 ${p.convertedCount}/${p.totalPending} 页`,
        );
      },
    });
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
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "run") {
    const input = args[0] || opts.input;
    if (!input) throw new Error("Missing <input.pdf> (or set 'input' in config.json)");
    if (configPath) console.error(`[Config] ${configPath}`);

    const baseName = path.basename(input, path.extname(input));
    const workDir = path.resolve(opts.workdir || path.join(process.cwd(), "work", baseName));
    const genericPath = path.join(workDir, `${baseName}.pdf.generic`);
    const unpackedDir = path.join(workDir, "package");
    const convertedGenericPath = path.join(workDir, `${baseName}.markdown.pdf.generic`);
    const outMdPath = opts.out ? path.resolve(opts.out) : path.join(workDir, `${baseName}.md`);

    const resumeCheck = await detectResumePackage(input, unpackedDir);
    let pagesCount;
    let digest;
    let mode;

    if (resumeCheck.canResume && !flags["repack"]) {
      mode = "resume";
      pagesCount = resumeCheck.pages;
      digest = resumeCheck.digest;
      console.error(
        `[1/5] 检测到可断点续转工程 (digest 一致，已完成 ${resumeCheck.processedCount}/${pagesCount} 页)，跳过封包与解包`,
      );
      console.error(`[2/5] 复用工作目录: ${unpackedDir}`);
    } else {
      mode = "new";
      const overwritePack = opts.overwrite || resumeCheck.reason === "digest_mismatch";
      console.error(`[1/5] 检测到新文件，提取 PDF 并封装 .generic 包: ${genericPath}`);
      const packed = await prepareAndPack(input, genericPath, { overwrite: overwritePack });
      pagesCount = packed.pages;
      digest = packed.digest;

      console.error(`[2/5] 解包工作目录: ${unpackedDir}`);
      await unpackGeneric(genericPath, unpackedDir, { overwrite: true });
    }

    console.error(
      `[3/5] 多模态 Agent (${opts.backend}${opts.model ? ` / ${opts.model}` : ""}) 结合渲染图转换为 Markdown (${pagesCount} 页)...`,
    );
    await convertGenericPackageToMarkdown(unpackedDir, {
      backend: opts.backend,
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
      onProgress: (p) => {
        console.error(
          `  -> [${p.backend} Batch ${p.batchStart}-${p.batchEnd}] ${p.convertedCount}/${p.totalPending} 页`,
        );
      },
    });

    console.error(`[4/5] 自动导出合并 Markdown（含插图裁剪）: ${outMdPath}`);
    const exported = await exportMarkdownFromPackage(unpackedDir, outMdPath, {
      includePageMarkers: opts.includePageMarkers,
      extractImages: opts.extractImages,
      imageMaxEdge: opts.maxEdge,
    });

    console.error(`[5/5] 回封含 Markdown 结果的 .generic 包: ${convertedGenericPath}`);
    await packGeneric(unpackedDir, convertedGenericPath, { overwrite: true });

    console.log(
      JSON.stringify(
        {
          mode,
          backend: opts.backend,
          model: opts.model,
          digest,
          pages: pagesCount,
          exportedPages: exported.exportedPages,
          extractedImages: exported.extractedImages,
          genericPackage: genericPath,
          markdownGenericPackage: convertedGenericPath,
          markdownOutput: exported.outputPath,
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
