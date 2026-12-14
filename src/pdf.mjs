import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { readPdfDocument, renderPdfPage, renderPdfPages } from "./document.mjs";
import { packGeneric, unpackGeneric } from "./generic-package.mjs";

export const PDF_NPM_DEPENDENCIES = Object.freeze(["mupdf@1.28.6"]);

/** 调查原稿页序、尺寸和内嵌文字，返回摘要供后续裁剪和翻译使用。 */
export async function inspectPdf(source) {
  return readPdfDocument(await readFile(source));
}

/** 使用 1-based 页码和旋转后左上角坐标输出单页或局部裁剪 PNG。 */
export async function renderPage(source, request) {
  return renderPdfPage(await readFile(source), request);
}

/** 读取并解析一次原稿，批量输出多页或裁剪区域 PNG。 */
export async function renderPages(source, requests) {
  return renderPdfPages(await readFile(source), requests);
}

/** 页码与重复页防冲突标识，确保更换底稿或对齐条目时能唯一区分。 */
function buildSourceMessage(page, text, duplicated) {
  if (!text) return `[PAGE ${page} - NO TEXT]`;
  return duplicated ? `[PAGE ${page} - DUPLICATED PAGE]\n${text}` : text;
}

/**
 * 读取 PDF 原稿，提取每页尺寸与内嵌文本，并封装为 .generic 通用包。
 */
export async function prepareAndPack(source, output, { overwrite = false } = {}) {
  const bytes = await readFile(source);
  const doc = readPdfDocument(bytes);
  const originalFileName = path.basename(source);

  const counts = new Map();
  for (const { text } of doc.pages) {
    if (text) counts.set(text, (counts.get(text) ?? 0) + 1);
  }

  const items = doc.pages.map(({ text, ...page }) => ({
    ...page,
    message: buildSourceMessage(page.page, text, (counts.get(text) ?? 0) > 1),
    dst: null,
    status: "NONE",
    omit: false,
    background: null,
    notes: "",
  }));

  const metadata = {
    digest: doc.digest,
    original_file_name: originalFileName,
    page_count: items.length,
    npm_dependencies: PDF_NPM_DEPENDENCIES,
  };

  const resolvedOutput = path.resolve(output);
  await mkdir(path.dirname(resolvedOutput), { recursive: true });
  const tempDir = await mkdtemp(path.join(path.dirname(resolvedOutput), ".pdf-package-"));

  try {
    await writeFile(path.join(tempDir, "source.pdf"), bytes);
    await writeFile(path.join(tempDir, "items.json"), JSON.stringify(items, null, 2));
    await writeFile(path.join(tempDir, "pdf.json"), JSON.stringify(metadata, null, 2));
    await writeFile(
      path.join(tempDir, "README.md"),
      `# PDF 通用包\n\n- 原稿：\`${originalFileName}\`\n- 页数：${items.length}\n- SHA-256 Digest：\`${doc.digest}\`\n`,
    );

    const packed = await packGeneric(tempDir, resolvedOutput, { overwrite });
    return {
      ...packed,
      pages: items.length,
      digest: doc.digest,
      original_file_name: originalFileName,
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

export { packGeneric, unpackGeneric };
