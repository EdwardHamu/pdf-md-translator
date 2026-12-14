import { createHash } from "node:crypto";
import * as mupdf from "mupdf";

const PDF_MAX_PIXELS = 32_000_000; // 分配位图前限制像素总量，约束单页渲染内存。

/** 文本视图引用 MuPDF 内存，复制内容后释放。 */
function extractText(page) {
  const text = page.toStructuredText("");
  try {
    return text.asText().trim();
  } finally {
    text.destroy();
  }
}

/**
 * 读取 PDF 文档元数据与每页结构化文本。
 * 原稿身份由字节 SHA-256 决定，坐标以旋转后页面左上角为原点。
 */
export function readPdfDocument(bytes) {
  const pdf = new mupdf.PDFDocument(bytes);
  try {
    const pageCount = pdf.countPages();
    if (pageCount === 0) throw new Error("PDF has no pages.");

    const trailer = pdf.getTrailer();
    const labels = trailer.get("Root", "PageLabels");
    const hasLabels = !labels.isNull();
    labels.destroy();
    trailer.destroy();

    const pages = [];
    for (let index = 0; index < pageCount; index++) {
      const page = pdf.loadPage(index);
      try {
        const [x0, y0, x1, y1] = page.getBounds();
        const object = page.getObject();
        const rotate = object.getInheritable("Rotate");
        const rotation = ((rotate.asNumber() % 360) + 360) % 360;
        rotate.destroy();
        object.destroy();

        pages.push({
          page: index + 1,
          width: x1 - x0,
          height: y1 - y0,
          rotation,
          label: hasLabels ? page.getLabel() : null,
          text: extractText(page),
        });
      } finally {
        page.destroy();
      }
    }

    return {
      digest: createHash("sha256").update(bytes).digest("hex"),
      pages,
    };
  } finally {
    pdf.destroy();
  }
}

/** 复用单次打开的文档批量渲染多页或裁剪区域，避免重复解析整本 PDF。 */
export function renderPdfPages(bytes, requests) {
  if (!requests.length) return [];
  const pdf = new mupdf.PDFDocument(bytes);
  try {
    return requests.map((request) => renderPdfPageFromDocument(pdf, request));
  } finally {
    pdf.destroy();
  }
}

/** 从独立字节打开原稿渲染单页，供单页调查和预览。 */
export function renderPdfPage(bytes, request) {
  return renderPdfPages(bytes, [request])[0];
}

/** 按指定页码和可选裁剪区域渲染为 PNG 字节。 */
export function renderPdfPageFromDocument(pdf, request) {
  if (!Number.isInteger(request.page) || request.page < 1 || request.page > pdf.countPages()) {
    throw new Error(`PDF page ${request.page} is outside the document (1..${pdf.countPages()}).`);
  }

  const page = pdf.loadPage(request.page - 1);
  try {
    const [x0, y0, x1, y1] = page.getBounds();
    const pageWidth = x1 - x0;
    const pageHeight = y1 - y0;
    const scale = request.scale ?? 1;
    const region = request.region ?? {
      page: request.page,
      x: 0,
      y: 0,
      width: pageWidth,
      height: pageHeight,
    };

    if (
      ![scale, region.x, region.y, region.width, region.height].every(Number.isFinite) ||
      scale <= 0 ||
      region.page !== request.page ||
      region.x < 0 ||
      region.y < 0 ||
      region.width <= 0 ||
      region.height <= 0 ||
      region.x + region.width > pageWidth + 1e-6 ||
      region.y + region.height > pageHeight + 1e-6
    ) {
      throw new Error("PDF region is outside its page.");
    }

    const width = Math.ceil(region.width * scale);
    const height = Math.ceil(region.height * scale);
    if (width * height > PDF_MAX_PIXELS) {
      throw new Error("PDF render exceeds pixel limit (32M). Reduce scale or crop the page.");
    }

    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], false);
    try {
      pixmap.clear(255);
      const device = new mupdf.DrawDevice(
        [scale, 0, 0, scale, -(x0 + region.x) * scale, -(y0 + region.y) * scale],
        pixmap,
      );
      try {
        page.run(device, mupdf.Matrix.identity);
        device.close();
      } finally {
        device.destroy();
      }
      return Buffer.from(pixmap.asPNG());
    } finally {
      pixmap.destroy();
    }
  } finally {
    page.destroy();
  }
}
