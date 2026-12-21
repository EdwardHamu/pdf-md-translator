import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import path from "node:path";
import { classifyPage, fullPageResult, measurePage } from "./page-detection.mjs";
import { rejectBlocked } from "./blocked-output.mjs";
import { atomicJson } from "./comic-stages.mjs";

export function normalizeUmiOcr(value) {
  if (value == null || value === false) return null;
  if (typeof value !== "object" || Array.isArray(value) || typeof value.enabled !== "boolean") {
    throw new Error("umiOcr.enabled must be a boolean");
  }
  if (!value.enabled) return null;
  const { directory, language = "en", timeoutSeconds = 90, minConfidence = 0.8 } = value;
  if (typeof directory !== "string" || !path.isAbsolute(directory)) throw new Error("umiOcr.directory must be an absolute Umi-OCR folder");
  if (!["en", "chinese", "chinese_cht", "japan", "korean", "cyrillic"].includes(language)) throw new Error("Invalid umiOcr.language");
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 600) throw new Error("Invalid umiOcr.timeoutSeconds");
  if (!Number.isFinite(minConfidence) || minConfidence < 0 || minConfidence > 1) throw new Error("Invalid umiOcr.minConfidence");
  return { enabled: true, directory, language, timeoutSeconds, minConfidence };
}

export function emptyText(text) {
  return text == null || (typeof text === "string" && !text.replace(/[\s\u200b-\u200d\ufeff]/gu, ""));
}

export function hasPageContent(item, png) {
  return !measurePage(item, png).blank;
}

// Umi's bundled PaddleOCR-json speaks newline-delimited JSON on stdio. Start
// only on demand, never touch the user's clipboard, GUI or HTTP service.
export function runPaddle(png, options) {
  const cwd = path.join(options.directory, "UmiOCR-data", "plugins", "win7_x64_PaddleOCR-json");
  const exe = path.join(cwd, "PaddleOCR-json.exe");
  return new Promise((resolve, reject) => {
    const child = spawn(exe, ["--config_path=models/config_" + options.language + ".txt",
      "--limit_side_len=2560", "--cpu_threads=4"], { cwd, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    const lines = createInterface({ input: child.stdout });
    const timer = setTimeout(() => finish(new Error("Umi-OCR timeout")), options.timeoutSeconds * 1000);
    let sent = false, done = false;
    function finish(error, result) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      lines.close();
      if (child.pid && child.exitCode == null) child.kill();
      if (error) reject(error);
      else resolve(result);
    }
    child.on("error", finish);
    child.stdin.on("error", finish);
    child.stdout.on("error", finish);
    child.on("close", code => finish(new Error("Umi-OCR exited without a result: " + code)));
    lines.on("line", line => {
      if (done) return;
      if (!sent && line.includes("OCR init completed.")) {
        sent = true;
        child.stdin.write(JSON.stringify({ image_base64: png.toString("base64") }) + "\n");
      } else if (sent && line.trimStart().startsWith("{")) {
        try {
          const result = JSON.parse(line);
          if (result.code === 101) return finish(null, []); // successful detection, no text
          if (result.code !== 100 || !Array.isArray(result.data)) {
            throw new Error("Umi-OCR 未返回文字，code=" + result.code);
          }
          finish(null, result.data);
        } catch (error) { finish(error); }
      }
    });
  });
}

export function formatPaddle(rows, options) {
  const lines = [];
  let weighted = 0, chars = 0;
  for (const { text, score, box } of rows) {
    if (typeof text !== "string" || !text.trim()) continue;
    if (!Number.isFinite(score) || score < 0 || score > 1 ||
        !Array.isArray(box) || box.length !== 4 ||
        !box.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite))) {
      throw new Error("Umi-OCR 返回无效的坐标或置信度");
    }
    const [left, top] = box[0];
    const height = Math.max(1, box[3][1] - top);
    const value = text.trim();
    weighted += value.length * score;
    chars += value.length;
    lines.push({ left, top, height, text: value });
  }
  const confidence = chars ? weighted / chars : 0;
  if (!chars || confidence < options.minConfidence) {
    throw new Error("Umi-OCR 无可用文字或置信度过低：" + confidence.toFixed(3));
  }
  // Preserve the engine's reading order. Rejoin wrapped lines within paragraphs.
  const margins = lines.map(l => l.left).sort((a, b) => a - b);
  const margin = margins[Math.floor(margins.length / 3)];
  let markdown = "";
  for (const [i, line] of lines.entries()) {
    const prev = lines[i - 1];
    if (prev) {
      const gap = (line.top - prev.top) / prev.height;
      if (gap < -0.5 || gap > 1.7 || (gap > 0.5 && line.left > margin + line.height * 0.7)) markdown += "\n\n";
      else if (/[a-z]-$/.test(markdown) && /^[a-z]/.test(line.text)) markdown = markdown.slice(0, -1);
      else if (!/[\u3040-\u30ff\u3400-\u9fff]$/.test(markdown)) markdown += " ";
    }
    markdown += line.text;
  }
  rejectBlocked(markdown);
  return { markdown, confidence, lineCount: lines.length };
}

// Share one recovery path between fresh model replies and older false successes.
export function createEmptyRecovery({ options, logsDir, targetLang, onProgress, checkOnly, detection, digest }) {
  const summary = { blankPages: [], suspectPages: [], recoveredPages: [], failedPages: [],
    imagePages: [], mixedPages: [], reviewPages: [] };
  function recordImage(item, result) {
    const info = result.metadata.pageDetection;
    summary.imagePages.push(item.page);
    if (info.type === "mixed") summary.mixedPages.push(item.page);
    if (info.needsReview) summary.reviewPages.push(item.page);
    onProgress?.({ event: "page-image", page: item.page, type: info.type, needsReview: info.needsReview });
    return result;
  }
  // Some vision models return only the caption, not an image placeholder.
  function preserveCaption(item, png, hints, markdown) {
    if (!detection?.preserveImageWithSparseText || markdown.length > 240 || /!\[|pdf-image:|<img\b/i.test(markdown)) return null;
    const metrics = { ...measurePage(item, png), ...hints };
    const info = classifyPage(metrics, [], options?.minConfidence, markdown);
    if (!info.visual || info.type !== "mixed") return null;
    const result = fullPageResult(item, digest, info, detection, markdown);
    return result && recordImage(item, result);
  }
  async function recover(item, png, hints) {
    const { page } = item;
    const log = detail => onProgress?.({ event: "empty-ocr", page, detail });
    const metrics = { ...measurePage(item, png), ...hints };
    if (metrics.blank && !metrics.textLines) {
      summary.blankPages.push(page);
      log("未检测到有效内容，保留空白");
      return { markdown: "" };
    }
    summary.suspectPages.push(page);
    if (checkOnly) return null;
    try {
      if (options) log("有内容但结果为空，调用 Umi-OCR");
      const rows = options ? await runPaddle(png, options) : [];
      const file = "umi-page-" + page + ".json";
      if (options) await atomicJson(path.join(logsDir, file), { page, language: options.language, rows });
      if (rows.some(row => typeof row?.text !== "string")) throw new Error("Umi-OCR 返回无效文字框");
      const hasText = rows.some(row => row.text.trim());
      const ocr = hasText ? formatPaddle(rows, { minConfidence: 0 }) : null;
      const metadata = options ? { ocrSource: "Umi-OCR/PaddleOCR-json", ocrConfidence: ocr?.confidence ?? null,
        umiOcr: { language: options.language, lineCount: ocr?.lineCount ?? 0, raw: "logs/" + file } } : {};
      if (targetLang && hasText) throw new Error("Umi-OCR 仅生成原文，不能作为译文；原文已存 logs/" + file);
      const confident = ocr && ocr.confidence >= options.minConfidence;
      if (detection) {
        const info = classifyPage(metrics, rows, options?.minConfidence);
        if (!options || (ocr && !confident)) info.type = "uncertain";
        const caption = confident && detection.includeImageOcrText
          ? "<!-- OCR 识别文字 -->\n\n" + ocr.markdown : "";
        const image = fullPageResult(item, digest, info, detection, caption, metadata);
        if (image) {
          summary.recoveredPages.push(page);
          return recordImage(item, image);
        }
        metadata.pageDetection = { ...info, fullPage: false };
      }
      if (!confident) throw new Error("Umi-OCR 无可用文字或置信度过低");
      const { markdown, confidence, lineCount } = ocr;
      summary.recoveredPages.push(page);
      log("Umi-OCR 已补回 " + lineCount + " 个文字框，平均置信度 " + confidence.toFixed(3));
      return { markdown, metadata };
    } catch (error) {
      item.status = "PENDING";
      item.emptyOcrError = error.message;
      summary.failedPages.push(page);
      log("补识别失败，保留 PENDING：" + error.message);
      return null;
    }
  }
  return { summary, recover, preserveCaption };
}
