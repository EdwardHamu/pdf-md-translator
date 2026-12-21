import { Image } from "mupdf";

const defaults = {
  enabled: true,
  preserveFullPageImages: true,
  preserveImageWithSparseText: true,
  includeImageOcrText: true,
  fallbackToFullPageImage: true,
  markUncertainPages: true,
  imageMaxEdge: 3000,
};

export function normalizePageDetection(config) {
  if (config == null || config === false) return null;
  if (typeof config !== "object" || Array.isArray(config)) throw new Error("pageDetection must be an object");
  const options = { ...defaults, ...config };
  for (const key of Object.keys(defaults)) {
    if (key !== "imageMaxEdge" && typeof options[key] !== "boolean") throw new Error("Invalid pageDetection." + key);
  }
  if (!Number.isSafeInteger(options.imageMaxEdge) || options.imageMaxEdge < 1 || options.imageMaxEdge > 5600) {
    throw new Error("pageDetection.imageMaxEdge must be 1..5600");
  }
  return options.enabled ? options : null;
}

// A scanned text page can consist of a single large bitmap. Never use an
// image object as the sole indication of an illustration or a nonblank page.
export function nativePageHints(pdf, pageNumber) {
  const page = pdf.loadPage(pageNumber - 1);
  let structured;
  try {
    const [x0, y0, x1, y1] = page.getBounds();
    structured = page.toStructuredText("preserve-images");
    let largestImage = 0, textLines = 0;
    structured.walk({
      onImageBlock([l, t, r, b], _matrix, image) {
        image.destroy();
        const w = Math.max(0, Math.min(x1, r) - Math.max(x0, l));
        const h = Math.max(0, Math.min(y1, b) - Math.max(y0, t));
        largestImage = Math.max(largestImage, w * h / ((x1 - x0) * (y1 - y0)));
      },
      beginLine() { textLines++; },
    });
    return { largestImage, textLines };
  } finally {
    structured?.destroy();
    page.destroy();
  }
}

// Measure coverage, colour and horizontal bands on a bounded sampling grid.
// Text tends to have repeated dark rows separated by paper-coloured gaps.
export function measurePage(item, png) {
  const image = new Image(png);
  let pix;
  try {
    pix = image.toPixmap();
    const width = pix.getWidth(), height = pix.getHeight(), stride = pix.getStride();
    const pixels = pix.getPixels(), channels = pix.getNumberOfComponents();
    const step = Math.max(1, Math.ceil(Math.max(width, height) / 1200));
    const dx = Math.floor(width * 0.015), dy = Math.floor(height * 0.015);
    const colors = new Set();
    let total = 0, dark = 0, color = 0, edges = 0, bands = 0, inside = false;
    for (let y = dy; y < height - dy; y += step) {
      let previous, ink = 0, count = 0;
      for (let x = dx; x < width - dx; x += step) {
        const i = y * stride + x * channels;
        const r = pixels[i], g = channels >= 3 ? pixels[i+1] : r, b = channels >= 3 ? pixels[i+2] : r;
        const gray = (r + 2 * g + b) / 4;
        if (gray < 180) ink++;
        if (Math.max(r, g, b) - Math.min(r, g, b) > 35) color++;
        if (Math.abs(gray - previous) > 35) edges++;
        previous = gray;
        if (colors.size < 128) colors.add((r >> 4) * 256 + (g >> 4) * 16 + (b >> 4));
        count++;
      }
      const inBand = ink > count * 0.035;
      if (!inside && inBand) bands++;
      inside = inBand;
      total += count;
      dark += ink;
    }
    const embedded = String(item.message ?? "").replace(/^\[PAGE \d+ - (?:NO TEXT|DUPLICATED PAGE)\]/, "").trim().length;
    const threshold = Math.max(10, total * 0.00018);
    const blank = !embedded && dark < threshold * 4 && edges < threshold && color < threshold;
    return { width, height, blank, embedded, ink: dark / total, color: color / total,
      edges: edges / total, palette: colors.size, bands };
  } finally {
    pix?.destroy();
    image.destroy();
  }
}

export function classifyPage(metrics, rows, minConfidence, caption = "") {
  const { width, height, ink, color, palette, bands, embedded, largestImage = 0, textLines = 0 } = metrics;
  let area = 0, chars = caption.trim().length, wideLines = 0, reliable = 0;
  for (const { text, score, box } of rows) {
    if (!text.trim() || score < minConfidence) continue;
    reliable++;
    chars += text.trim().length;
    const xs = box.map(p => p[0]), ys = box.map(p => p[1]);
    const w = Math.max(...xs) - Math.min(...xs), h = Math.max(...ys) - Math.min(...ys);
    area += w * h;
    if (w > width * 0.32 && w > 4 * h) wideLines++;
  }
  const coverage = Math.min(1, area / (width * height));
  const layout = { ...metrics, coverage, reliable, wideLines, chars };
  const visual = color > 0.08 || ink > 0.23 || (palette > 45 && color > 0.025) ||
    (largestImage > 0.25 && ink > 0.10 && bands < 7);
  const regular = wideLines >= 6 || (reliable >= 8 && coverage > 0.12);
  const dense = chars >= 250 || (regular && chars >= 65) || (chars >= 120 && coverage >= 0.15);
  const missed = embedded > chars * 2 + 60 || textLines > reliable + 8 ||
    (!regular && bands >= 10 && ink < 0.2 && chars < 80);
  let type;
  if (metrics.blank) type = "blank";
  else if (missed || (rows.length && !reliable)) type = "uncertain";
  else if (dense && !visual) type = "text";
  else if (chars) type = "mixed";
  else if (visual && !embedded && !textLines) type = "illustration";
  else type = "uncertain";
  return { ...layout, type, visual };
}

export function fullPageResult(item, digest, detection, options, text = "", metadata = {}) {
  const { type } = detection;
  const keep = type === "illustration" ? options.preserveFullPageImages
    : type === "mixed" ? options.preserveImageWithSparseText
    : type === "uncertain" && options.fallbackToFullPageImage;
  if (!keep) return null;
  const { page, width, height } = item;
  const label = type === "illustration" ? "整页插图" : "原页";
  const image = "![第" + page + "页" + label + "](pdf-image:" + digest + "/" + page + "/0,0," + width + "," + height + ")";
  const needsReview = options.markUncertainPages && type === "uncertain";
  const markdown = [image, needsReview ? "<!-- 待核对：页面类型或文字识别不确定 -->" : "",
    text].filter(Boolean).join("\n\n");
  return { markdown, metadata: { ...metadata, pageDetection: {
    ...detection, fullPage: true, needsReview, imageMaxEdge: options.imageMaxEdge,
  } } };
}
