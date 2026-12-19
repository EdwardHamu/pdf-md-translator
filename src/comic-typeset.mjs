import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { deflateSync } from "node:zlib";
import * as mupdf from "mupdf";

const rgb = mupdf.ColorSpace.DeviceRGB;
const kinds = new Set(["dialogue", "thought", "caption", "handwriting", "sfx", "other"]);

function validBox(box) {
  return Array.isArray(box) && box.length === 4 &&
    box.every((n) => Number.isFinite(n) && n >= 0 && n <= 1000) &&
    box[0] < box[2] && box[1] < box[3];
}

// Validate the whole translation before rendering; array order need not be page order.
function validatePages(items, count) {
  if (!count || !Array.isArray(items) || items.length !== count) {
    throw new Error(`Expected a completed comic translation for all ${count} PDF pages.`);
  }
  const pages = new Map();
  let targetLang;
  for (const item of items) {
    const { page, comic, status } = item ?? {};
    if (!Number.isInteger(page) || page < 1 || page > count || pages.has(page)) {
      throw new Error(`Invalid or duplicate comic page: ${page}`);
    }
    if (status !== "PROCESSED" || !Array.isArray(comic?.panels) ||
        typeof comic.targetLang !== "string" || !comic.targetLang.trim()) {
      throw new Error(`Page ${page} has no completed comic translation.`);
    }
    targetLang ??= comic.targetLang.trim();
    if (comic.targetLang.trim() !== targetLang) throw new Error(`Mixed target languages on page ${page}.`);
    const regions = [];
    for (const [i, panel] of comic.panels.entries()) {
      if (!validBox(panel?.box) || !Array.isArray(panel.regions)) {
        throw new Error(`Invalid comic panel ${i + 1} on page ${page}.`);
      }
      for (const [j, entry] of panel.regions.entries()) {
        if (!validBox(entry?.box) || !kinds.has(entry.kind) || typeof entry.source !== "string" ||
            typeof entry.translation !== "string" || typeof entry.uncertain !== "boolean") {
          throw new Error(`Invalid region ${j + 1} in panel ${i + 1} on page ${page}.`);
        }
        regions.push({ ...entry, page, panel: i + 1, region: j + 1 });
      }
    }
    pages.set(page, regions);
  }
  return { pages, targetLang };
}

function overlaps(a, b) {
  return a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
}

// Require mostly white paper, neutral dark ink and an uninterrupted white rim.
// Continuous ink projections in both directions can indicate a bubble outline.
function backgroundIssue(pixmap, [left, top, right, bottom]) {
  const w = right - left;
  const h = bottom - top;
  if (Math.min(w, h) < 10) return "too-small";
  const stride = pixmap.getStride();
  const pixels = pixmap.getPixels();
  const columns = new Uint8Array(w);
  let ink = 0, midtones = 0, inkRows = 0, inkColumns = 0;
  for (let y = top; y < bottom; y++) {
    let rowHasInk = false;
    for (let x = left, p = y * stride + left * 3; x < right; x++, p += 3) {
      const r = pixels[p], g = pixels[p + 1], b = pixels[p + 2];
      const value = Math.min(r, g, b);
      if (Math.max(r, g, b) - value > 18) return "complex-background";
      if (value >= 245) continue;
      if (value < 230 && (x === left || x === right - 1 || y === top || y === bottom - 1)) {
        return "complex-background";
      }
      if (value < 160) {
        ink++;
        rowHasInk = true;
        if (!columns[x - left]) inkColumns++;
        columns[x - left] = 1;
      } else {
        midtones++;
      }
    }
    if (rowHasInk) inkRows++;
  }
  const area = w * h;
  if (ink + midtones > area * 0.35 || midtones > area * 0.12 ||
      (inkRows > h * 0.9 && inkColumns > w * 0.9)) return "complex-background";
  if (ink < 4) return "no-ink";
  return null;
}

function wrap(tokens, capacity) {
  const lines = [];
  let text = "", width = 0;
  function finish() {
    lines.push({ text, width });
    text = "";
    width = 0;
  }
  for (const token of tokens) {
    if (token.text === "\n") {
      finish();
      continue;
    }
    if (token.width > capacity) return null;
    if (width + token.width > capacity) finish();
    if (!width && token.text === " ") continue;
    text += token.text;
    width += token.width;
  }
  if (text) finish();
  return lines;
}

function fit(font, translation, w, h) {
  const tokens = [];
  const normalized = translation.trim().replace(/\r\n?/g, "\n").replace(/[^\S\n]+/gu, " ");
  for (const text of normalized.match(/[a-zA-Z0-9]+|./gsu)) {
    let width = 0;
    if (text !== "\n") {
      for (const char of text) {
        const gid = font.encodeCharacter(char.codePointAt(0));
        if (!gid) return { reason: "unsupported-glyph" };
        width += font.advanceGlyph(gid);
      }
    }
    tokens.push({ text, width });
  }
  // Widths are in ems. Reserve side bearings and descenders, including on the last line.
  let low = 9, high = Math.floor(h / 1.2);
  let best = { reason: "text-does-not-fit" };
  while (low <= high) {
    const size = Math.floor((low + high) / 2);
    const lines = wrap(tokens, (w - 2) / size - 0.1);
    if (lines && lines.length * 1.2 * size <= h - 2) {
      best = { lines, size };
      low = size + 1;
    } else {
      high = size - 1;
    }
  }
  return best;
}

// Rasterize the replacement separately. Never erase the source before a successful fit,
// and never let a glyph overhang modify pixels outside the supplied text rectangle.
function replaceText(pixmap, rect, font, translation) {
  const [left, top, right, bottom] = rect;
  const w = right - left, h = bottom - top;
  const { lines, size, reason } = fit(font, translation, w, h);
  if (reason) return reason;
  const patch = new mupdf.Pixmap(rgb, [0, 0, w, h], false);
  try {
    patch.clear(255);
    const text = new mupdf.Text();
    try {
      const leading = 1.2 * size;
      let baseline = (h - lines.length * leading) / 2 + 0.95 * size;
      for (const line of lines) {
        const x = (w - line.width * size) / 2;
        text.showString(font, [size, 0, 0, -size, x, baseline], line.text);
        baseline += leading;
      }
      const device = new mupdf.DrawDevice(mupdf.Matrix.identity, patch);
      try {
        device.fillText(text, mupdf.Matrix.identity, rgb, [0, 0, 0], 1);
        device.close();
      } finally {
        device.destroy();
      }
    } finally {
      text.destroy();
    }
    // Obtain views only after drawing: growing WASM memory detaches older views.
    const stride = pixmap.getStride();
    const pixels = pixmap.getPixels(), replacement = patch.getPixels();
    if (!replacement.some((n) => n < 160)) return "no-visible-glyphs";
    for (let y = 0; y < h; y++) {
      pixels.set(replacement.subarray(y * w * 3, (y + 1) * w * 3), (top + y) * stride + left * 3);
    }
    return null;
  } finally {
    patch.destroy();
  }
}

function typeset(pixmap, regions, font, summary) {
  const width = pixmap.getWidth(), height = pixmap.getHeight();
  const rects = regions.map(({ box }) => box.map((n, i) => Math.round(n * (i % 2 ? height : width) / 1000)));
  for (const [i, entry] of regions.entries()) {
    const { page, panel, region, box, kind, uncertain, source, translation } = entry;
    const rect = rects[i];
    let reason;
    if (uncertain) reason = "uncertain";
    else if (!source.trim() || !translation.trim()) reason = "missing-text";
    else if (kind === "sfx" || kind === "other") reason = "artwork";
    else if (rects.some((other) => other !== rect && overlaps(rect, other))) reason = "overlap";
    else reason = backgroundIssue(pixmap, rect) || replaceText(pixmap, rect, font, translation);
    summary.regions++;
    if (reason) summary.skipped.push({ page, panel, region, box, kind, reason });
    else summary.typeset++;
  }
}

function appendPage(output, page, regions, font, maxEdge, summary) {
  const [x0, y0, x1, y1] = page.getBounds();
  const w = x1 - x0, h = y1 - y0;
  const scale = maxEdge / Math.max(w, h);
  const width = Math.max(1, Math.round(w * scale)), height = Math.max(1, Math.round(h * scale));
  if (!(w > 0 && h > 0 && width * height <= 32_000_000)) {
    throw new Error("Invalid page dimensions or render exceeds 32M pixels. Reduce maxEdge.");
  }
  const pixmap = new mupdf.Pixmap(rgb, [0, 0, width, height], false);
  try {
    pixmap.clear(255);
    const sx = width / w, sy = height / h;
    const device = new mupdf.DrawDevice([sx, 0, 0, sy, -x0 * sx, -y0 * sy], pixmap);
    try {
      page.run(device, mupdf.Matrix.identity);
      device.close();
    } finally {
      device.destroy();
    }
    typeset(pixmap, regions, font, summary);
    // Compress now, not at save time: retaining every uncompressed RGB page can exhaust WASM.
    const image = output.addRawStream(deflateSync(pixmap.getPixels()), {
      Type: "XObject", Subtype: "Image", Width: width, Height: height,
      ColorSpace: "DeviceRGB", BitsPerComponent: 8, Filter: "FlateDecode",
    });
    try {
      const flattened = output.addPage([0, 0, w, h], 0, { XObject: { Im: image } },
        `q ${w} 0 0 ${h} 0 0 cm /Im Do Q`);
      try {
        output.insertPage(-1, flattened);
      } finally {
        flattened.destroy();
      }
    } finally {
      image.destroy();
    }
  } finally {
    pixmap.destroy();
  }
}

/** Export a new, flattened PDF. Summary page, panel and region indices are one-based. */
export async function exportComicPdf(packageDir, outputPath, { maxEdge = 3072 } = {}) {
  if (!Number.isSafeInteger(maxEdge) || maxEdge <= 0) throw new Error("maxEdge must be a positive integer.");
  const items = JSON.parse(await readFile(path.join(packageDir, "items.json"), "utf8"));
  const input = new mupdf.PDFDocument(await readFile(path.join(packageDir, "source.pdf")));
  let output, font, data, summary;
  try {
    const { pages, targetLang } = validatePages(items, input.countPages());
    summary = { outputPath: path.resolve(outputPath), pages: pages.size, targetLang, regions: 0, typeset: 0, skipped: [] };
    output = new mupdf.PDFDocument();
    font = new mupdf.Font("zh-Hans");
    for (let n = 1; n <= pages.size; n++) {
      const page = input.loadPage(n - 1);
      try {
        appendPage(output, page, pages.get(n), font, maxEdge, summary);
      } finally {
        page.destroy();
      }
    }
    const buffer = output.saveToBuffer("compress");
    try {
      data = Buffer.from(buffer.asUint8Array());
    } finally {
      buffer.destroy();
    }
  } finally {
    font?.destroy();
    output?.destroy();
    input.destroy();
  }
  await mkdir(path.dirname(summary.outputPath), { recursive: true });
  // Exclusive creation also protects the original through symlinks and hard links.
  await writeFile(summary.outputPath, data, { flag: "wx" });
  return summary;
}
