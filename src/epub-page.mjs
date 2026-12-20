const modes = new Set(["horizontal-tb", "vertical-rl", "vertical-lr"]);
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;", "\r": "&#13;", "\ufffd": "&#xfffd;" };

function xml(value) {
  return String(value).replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "\ufffd")
    .replace(/[&<>"'\r\ufffd]/g, char => entities[char]);
}

function validBox(box, [left, top, right, bottom] = [0, 0, 1000, 1000]) {
  return Array.isArray(box) && box.length === 4 && box.every(Number.isFinite) &&
    left <= box[0] && box[0] < box[2] && box[2] <= right &&
    top <= box[1] && box[1] < box[3] && box[3] <= bottom;
}

// Coordinates may be more precise than the transcription. Use them only if the
// entire child sequence matches; slice the original, including its separators.
function align(source, parent, children) {
  if (!Array.isArray(children) || !children.length) return null;
  const boxes = new Set();
  const parts = [];
  let cursor = 0;
  for (const child of children) {
    if (!validBox(child?.box, parent) || boxes.has(String(child.box)) ||
        typeof child.text !== "string" || !child.text.trim()) return null;
    boxes.add(String(child.box));
    const start = cursor;
    for (const char of child.text.replace(/\s/gu, "")) {
      while (/\s/u.test(source[cursor])) cursor++;
      if (!source.startsWith(char, cursor)) return null;
      cursor += char.length;
    }
    while (/\s/u.test(source[cursor])) cursor++;
    parts.push({ child, text: source.slice(start, cursor) });
  }
  return cursor === source.length ? parts : null;
}

function orientation(node, parent, text, width, height, auto) {
  const angle = Number.isFinite(node.angle) ? node.angle % 360 : parent?.angle ?? 0;
  const radians = angle * Math.PI / 180;
  const cos = Math.abs(Math.cos(radians)), sin = Math.abs(Math.sin(radians));
  let mode = modes.has(node.writingMode) ? node.writingMode : parent?.mode;
  if (!mode && auto && cjk.test(text)) {
    const w = (node.box[2] - node.box[0]) * width, h = (node.box[3] - node.box[1]) * height;
    if (h * cos + w * sin > 1.8 * (w * cos + h * sin)) mode = "vertical-rl";
  }
  return { angle, cos, sin, mode };
}

// Shared by fixed-layout XHTML and PDF: use the finest complete, source-aligned segmentation.
export function originalTextRuns(region, level, width, height, auto = true) {
  const direction = orientation(region, null, region.source, width, height, auto);
  const lines = level !== "region" && align(region.source, region.box, region.lines);
  if (!lines) return [{ level: "region", box: region.box, text: region.source, direction }];
  return lines.flatMap(({ child: line, text }) => {
    const lineDirection = orientation(line, direction, text, width, height, auto);
    const words = level === "word" && align(text, line.box, line.words);
    if (!words) return [{ level: "line", box: line.box, text, direction: lineDirection }];
    return words.map(({ child, text }) => ({ level: "word", box: child.box, text, direction: lineDirection }));
  });
}

const decimal = n => Number(n.toFixed(7));
// Keep all overlays in the image's coordinate system, even in readers that
// ignore FXL viewport dimensions and lay out XHTML at the window size.
function position(x, y, w, h, width, height) {
  return `left:${decimal(100 * x / width)}%;top:${decimal(100 * y / height)}%;` +
    `width:${decimal(100 * w / width)}%;height:${decimal(100 * h / height)}%`;
}

// Approximate advances in ems: EPUB readers supply their own fonts. Keep the
// Unicode source intact and let CSS wrap coarse regions, not individual words.
function advance(char) {
  if (/\p{Mark}/u.test(char)) return 0;
  if (char === " ") return 0.34;
  if (/[mMwW]/.test(char)) return 1;
  if (/[a-z0-9]/.test(char)) return 0.6;
  if (/[A-Z]/.test(char)) return 0.8;
  return 1;
}

function wrappedCount(rows, capacity) {
  let count = rows.length;
  for (const row of rows) {
    let used = 0;
    for (const em of row) {
      if (used + em > capacity) {
        count++;
        used = 0;
      }
      used += em;
    }
  }
  return count;
}

function layout({ text, box, direction, level }, width, height, autoSize) {
  const [x, y, right, bottom] = box.map((n, i) => n * (i % 2 ? height : width) / 1000);
  const w = right - x, h = bottom - y;
  const { angle, cos, sin, mode = "horizontal-tb" } = direction;
  const vertical = mode !== "horizontal-tb";
  const rows = text.trim().split(/\r\n?|\n/u).map(row => Array.from(row, advance));
  const longest = rows.reduce((max, row) => Math.max(max, row.reduce((a, b) => a + b, 0)), 1);
  let cw = w, ch = h;
  if (cos < 1e-6) [cw, ch] = [h, w];
  else if (sin > 1e-6) {
    // Fit a rotated rectangle, centered inside the axis-aligned OCR bounds.
    const across = rows.length * 1.2;
    const a = vertical ? across : longest, b = vertical ? longest : across;
    const scale = Math.min(w / (a * cos + b * sin), h / (a * sin + b * cos));
    cw = a * scale;
    ch = b * scale;
  }
  const inline = vertical ? ch : cw, block = vertical ? cw : ch;
  let count = rows.length;
  let fit = Math.min(inline / longest, block / (count * 1.2));
  if (level === "region" && longest * block > inline * count * 1.2) {
    let high = Math.min(inline, block / (count * 1.2));
    for (let i = 0; i < 12; i++) {
      const size = (fit + high) / 2;
      const needed = wrappedCount(rows, inline / size);
      if (needed * size * 1.2 <= block) {
        fit = size;
        count = needed;
      } else high = size;
    }
  }
  // Leave room for rounding and reader-specific glyph metrics.
  fit *= 0.95;
  const size = autoSize ? fit : 16;
  const style = [position(x + (w - cw) / 2, y + (h - ch) / 2, cw, ch, width, height),
    `-webkit-writing-mode:${mode}`, `writing-mode:${mode}`, `font-size:${decimal(size / 100)}em`,
    `line-height:${decimal(block / count / size)}`];
  if (angle) style.push(`transform:rotate(${angle}deg)`);
  return { level, text, style: style.join(";"), readable: size >= 8 && size <= fit };
}

function overlaps(a, b) {
  return a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
}

// Conservative paper/ink check as in comic-typeset. Inspect the entire area
// covered by the white backing, including partially covered edge pixels.
function safePaper(pixmap, [left, top, right, bottom], width, height) {
  const w = right - left, h = bottom - top;
  if (!pixmap || Math.min(w, h) < 10 || pixmap.getWidth() !== width || pixmap.getHeight() !== height) return false;
  const stride = pixmap.getStride(), pixels = pixmap.getPixels();
  if (stride < width * 3 || pixels.length < stride * height) return false;
  const columns = new Set();
  let ink = 0, grey = 0, rows = 0;
  for (let y = top; y < bottom; y++) {
    const before = ink;
    for (let x = left, p = y * stride + left * 3; x < right; x++, p += 3) {
      const r = pixels[p], g = pixels[p + 1], b = pixels[p + 2];
      const value = Math.min(r, g, b);
      if (Math.max(r, g, b) - value > 18) return false;
      if (value >= 245) continue;
      if (x === left || x === right - 1 || y === top || y === bottom - 1) return false;
      if (value < 160) {
        columns.add(x);
        ink++;
      } else grey++;
    }
    if (ink > before) rows++;
  }
  const area = w * h;
  return ink >= 4 && ink + grey <= area * 0.35 && grey <= area * 0.12 &&
    !(rows > h * 0.9 && columns.size > w * 0.9);
}

/** Render a single fixed-layout page without changing the source image or pixmap. */
export function renderEpubPage({ item, width, height, imageHref, language = "und", textMode = "transparent",
  coordinateLevel = "word", autoFontSize = true, autoWritingMode = true, pixmap }) {
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error("Invalid EPUB page dimensions");
  if (typeof imageHref !== "string" || !imageHref.trim() || /^(?:\/|\s)|[:\\\x00-\x1f]/u.test(imageHref)) {
    throw new Error("Expected a relative EPUB image path");
  }
  if (!["transparent", "debug", "replace"].includes(textMode)) throw new Error(`Invalid textMode: ${textMode}`);
  if (!["word", "line", "region"].includes(coordinateLevel)) throw new Error(`Invalid coordinateLevel: ${coordinateLevel}`);
  const lang = xml(language);
  const counts = { regions: 0, lines: 0, words: 0, skipped: 0 };
  const regions = item.comic.panels.flatMap(panel => panel.regions);
  const rects = regions.map(({ box }) => {
    if (!validBox(box)) throw new Error(`Invalid EPUB region box on page ${item.page}`);
    return box.map((n, i) => (i < 2 ? Math.floor : Math.ceil)(n * (i % 2 ? height : width) / 1000));
  });
  const backing = [], spans = [];
  for (const [i, region] of regions.entries()) {
    const rect = rects[i];
    const parts = region.source.trim() ? originalTextRuns(region, coordinateLevel, width, height, autoWritingMode)
      .map(run => layout(run, width, height, autoFontSize)) : [];
    let mode = textMode;
    if (mode === "replace") {
      if (!parts.length || region.uncertain || !["dialogue", "thought", "caption", "handwriting"].includes(region.kind) ||
          parts.some(part => !part.readable) || rects.some(other => other !== rect && overlaps(rect, other)) ||
          !safePaper(pixmap, rect, width, height)) {
        mode = "transparent";
        counts.skipped++;
      } else {
        const [x, y, r, b] = rect;
        backing.push(`<div class="paper" style="${position(x, y, r - x, b - y, width, height)}"></div>`);
      }
    }
    for (const { level, style, text } of parts) {
      counts[`${level}s`]++;
      spans.push(`<span class="ocr ${level} ${mode}" style="${style}">${xml(text)}</span>`);
    }
  }
  const xhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" lang="${lang}" xml:lang="${lang}">
<head>
<title>Page ${xml(item.page)}</title>
<meta name="viewport" content="width=${width}, height=${height}" />
<style type="text/css">
html,body{margin:0;padding:0;width:100%;height:100%}
body{display:flex;align-items:center;justify-content:center;font-family:sans-serif}
.sheet{position:relative;margin:0 auto;width:100%;max-width:${decimal(100 * width / height)}vh;overflow:hidden;font-size:${decimal(10000 / width)}vw;-webkit-text-size-adjust:none;text-size-adjust:none}
@media (min-aspect-ratio:${width}/${height}){.sheet{font-size:${decimal(10000 / height)}vh}}
.sheet img{display:block;position:static;width:100%;height:auto;max-width:100%;max-height:none;margin:0;padding:0;pointer-events:none;-webkit-user-select:none;user-select:none}
.paper,.ocr{position:absolute}
.paper{background:#fff}
.ocr{white-space:pre;text-align:center;transform-origin:center;-webkit-user-select:text;user-select:text}
.region{white-space:pre-wrap;word-break:break-all}
.transparent{color:transparent;-webkit-text-fill-color:transparent}
.debug{color:rgba(0,40,160,.75);outline:1px solid #d13;background:rgba(255,185,0,.28)}
.replace{color:#000;overflow:hidden}
.ocr::selection{background:rgba(40,130,255,.4)}
</style>
</head>
<body><div class="sheet"><img src="${xml(imageHref)}" width="${width}" height="${height}" alt="" />${backing.join("")}${spans.join("")}</div></body>
</html>`;
  return { xhtml, counts };
}
