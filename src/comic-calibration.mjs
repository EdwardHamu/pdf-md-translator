import * as mupdf from "mupdf";

const contains = (a, b) => a[0] <= b[0] && a[1] <= b[1] && a[2] >= b[2] && a[3] >= b[3];
const overlaps = (a, b) => a[0] < b[2] && a[1] < b[3] && a[2] > b[0] && a[3] > b[1];
const area = ([l, t, r, b]) => (r - l) * (b - t);

// Use half-open pixel rectangles. Count only strong ink as evidence, but
// include lighter antialiased edges when deciding where it is safe to trim.
function measure({ pixels, stride, channels, alpha }, [l, t, r, b]) {
  const w = r - l, h = b - t;
  const columns = new Int32Array(w);
  let left = r, top = b, right = l, bottom = t;
  let dark = 0, gray = 0, rows = 0, cols = 0, connected = 0;
  for (let y = t; y < b; y++) {
    let last = -2;
    for (let x = l, p = y * stride + l * channels; x < r; x++, p += channels) {
      // MuPDF alpha samples are premultiplied; composite over white paper.
      const white = alpha ? 255 - pixels[p + channels - 1] : 0;
      let value = pixels[p];
      if (channels - alpha === 3) {
        value = Math.min(value, pixels[p + 1], pixels[p + 2]);
        if (Math.max(pixels[p], pixels[p + 1], pixels[p + 2]) - value > 18) return null;
      }
      value += white;
      if (value >= 245) continue;
      if (value < 160) {
        dark++;
        const above = columns[x - l];
        if (!above) cols++;
        if (last === x - 1 || (above && above === y)) connected++;
        columns[x - l] = y + 1;
        last = x;
      } else {
        gray++;
        if (value >= 230) continue;
      }
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x + 1);
      bottom = y + 1;
    }
    if (last >= 0) rows++;
  }
  // Isolated dark dots are more likely screentone than letter strokes.
  if (dark < 6 || connected < dark * 0.4 || gray > w * h * 0.12 || dark + gray > w * h * 0.55) return null;
  const ink = [left, top, right, bottom];
  // Sparse ink spanning every row AND column often traces a balloon or frame.
  if (rows >= (bottom - top) * 0.95 && cols >= (right - left) * 0.95 && dark < area(ink) * 0.18) return null;
  return { ink, marked: dark + gray };
}

// Never search for a replacement somewhere else. Only follow strokes that
// already touch a predicted edge, stopping at the first clear paper rim.
function locate(page, original, limit, region) {
  const rect = [...original];
  const short = Math.min(rect[2] - rect[0], rect[3] - rect[1]);
  if (short < 4) return null;
  const reach = Math.min(10, Math.ceil(short * 0.2));
  for (;;) {
    const sample = measure(page, rect);
    if (!sample) return null;
    const { ink, marked } = sample;
    let grow = false;
    for (let i = 0; i < 4; i++) {
      if (ink[i] !== rect[i]) continue;
      rect[i] += i < 2 ? -1 : 1;
      if (Math.abs(rect[i] - original[i]) > reach || !contains(limit, rect)) return null;
      grow = true;
    }
    if (grow) continue;

    // A speck, distant neighbour or only one end of a line is not a match.
    for (let i = 0; i < 2; i++) {
      const span = original[i + 2] - original[i];
      const shift = ink[i] + ink[i + 2] - original[i] - original[i + 2];
      if (ink[i + 2] - ink[i] < Math.max(2, span * 0.18) || Math.abs(shift) > span * 0.4) return null;
    }
    // Leave more paper for translated text than for the selectable layer.
    const size = Math.min(ink[2] - ink[0], ink[3] - ink[1]);
    let margin = region ? Math.max(2, Math.min(10, Math.ceil(size * 0.16))) : 1;
    // Match the density and size guards in comic-typeset. For bold lettering
    // retain extra whitespace, but only within the already inspected patch.
    for (;;) {
      const box = ink.map((n, i) => i < 2 ? Math.max(rect[i], n - margin) : Math.min(rect[i], n + margin));
      if (!region || contains(box, rect) || (marked <= area(box) * 0.35 &&
          Math.min(box[2] - box[0], box[3] - box[1]) >= 14)) return box;
      margin++;
    }
  }
}

function refine(page, node, level, parent, siblings) {
  const { box } = node;
  if (!contains(parent, box)) return 0;
  // Divide gaps between siblings in half, using their original positions so
  // neither traversal order nor panel boundaries give one region priority.
  const limit = [...parent];
  for (const other of siblings) {
    if (other.node === node) continue;
    if (overlaps(box, other.box)) return 0;
    for (let i = 0; i < 2; i++) {
      if (other.box[i + 2] <= box[i]) limit[i] = Math.max(limit[i], (other.box[i + 2] + box[i]) / 2);
      if (other.box[i] >= box[i + 2]) limit[i + 2] = Math.min(limit[i + 2], (other.box[i] + box[i + 2]) / 2);
    }
  }
  const original = box.map((n, i) => Math.round(n * page.size[i % 2] / 1000));
  const bounds = limit.map((n, i) => (i < 2 ? Math.ceil : Math.floor)(n * page.size[i % 2] / 1000));
  const pixels = locate(page, original, bounds, level === 0);
  if (!pixels) return 0;
  const result = pixels.map((n, i) => n * 1000 / page.size[i % 2]);
  if (!contains(limit, result)) return 0;

  // Keep the original extent available to children. Even an unmeasurable
  // punctuation mark must stay inside its line and region after trimming.
  const envelope = box.map((n, i) => i < 2 ? Math.min(n, result[i]) : Math.max(n, result[i]));
  const children = (node.lines ?? node.words ?? []).map(child => ({ node: child, box: child.box }));
  let count = 0;
  for (const child of children) {
    count += refine(page, child.node, level + 1, envelope, children);
    const inner = child.node.box;
    for (let i = 0; i < 4; i++) result[i] = i < 2 ? Math.min(result[i], inner[i]) : Math.max(result[i], inner[i]);
  }
  if (result.some((n, i) => n !== box[i])) {
    node.box = result;
    count++;
  }
  return count;
}

/** Refine absolute 0..1000 comic text boxes in place; never move panels. */
export function calibrateComicBoxes(pngBuffer, panels) {
  const regions = panels.flatMap(panel => panel.regions.map(node => ({ node, box: node.box, panel: panel.box })));
  if (!regions.length) return 0;
  const image = new mupdf.Image(pngBuffer);
  let pixmap;
  try {
    pixmap = image.toPixmap();
    const page = {
      size: [pixmap.getWidth(), pixmap.getHeight()], stride: pixmap.getStride(),
      channels: pixmap.getNumberOfComponents(), alpha: pixmap.getAlpha(), pixels: pixmap.getPixels(),
    };
    if (![1, 3].includes(page.channels - page.alpha)) return 0;
    let count = 0;
    for (const { node, panel } of regions) {
      if (!node.source?.trim() || node.kind === "sfx" || node.kind === "other" ||
          node.angle || node.lines?.some(line => line.angle)) continue;
      count += refine(page, node, 0, panel, regions);
    }
    return count;
  } finally {
    pixmap?.destroy();
    image.destroy();
  }
}
