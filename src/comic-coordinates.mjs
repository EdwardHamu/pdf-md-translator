export function validBox(value) {
  return Array.isArray(value) && value.length === 4 && value.every(n => Number.isFinite(n) && n >= 0 && n <= 1000)
    && value[0] < value[2] && value[1] < value[3];
}

function envelope(parts) {
  if (!parts.length || !parts.every(part => validBox(part?.box))) return null;
  return parts.reduce(([l, t, r, b], { box }) => [
    Math.min(l, box[0]), Math.min(t, box[1]), Math.max(r, box[2]), Math.max(b, box[3]),
  ], [1000, 1000, 0, 0]);
}

const compact = text => typeof text === "string" ? text.replace(/\s/gu, "") : "";

// A partial set of words must not shrink the crop and lose the rest of the text.
function textEnvelope(parts, text) {
  if (!Array.isArray(parts) || !compact(text) || !parts.every(part => compact(part?.text))) return null;
  if (parts.map(part => compact(part.text)).join("") !== compact(text)) return null;
  return envelope(parts);
}

export function repairLines(lines) {
  if (!Array.isArray(lines)) return lines;
  return lines.map(line => {
    if (!line || validBox(line.box)) return line;
    const box = textEnvelope(line.words, line.text);
    return box ? { ...line, box } : line;
  });
}

function insidePanel(box, panel) {
  if (!validBox(panel)) return true;
  const x = (box[0] + box[2]) / 2, y = (box[1] + box[3]) / 2;
  return panel[0] <= x && x <= panel[2] && panel[1] <= y && y <= panel[3];
}

// Do not apply the draft by ID wholesale before review reconciliation: the
// model can swap IDs. Only use unambiguous, compatible evidence for broken boxes.
export function repairCoordinates(page, previous, events) {
  if (!Array.isArray(page?.panels)) return page;
  const prior = previous.flatMap(panel => panel.regions);
  const byId = new Map(prior.map(row => [row.id, row]));
  const stage = previous.length ? "review" : "layout";
  const panels = page.panels.map((panel, index) => {
    if (!Array.isArray(panel?.regions)) return panel;
    const record = (method, id, box) => events.push({ action: "coordinate-restored", stage, panel: index + 1, id, method, box });
    const regions = panel.regions.map(row => {
      if (!row) return row;
      const lines = repairLines(row.lines);
      if (Array.isArray(lines)) {
        for (const [i, line] of lines.entries()) {
          if (line !== row.lines[i]) record("words", row.id, line.box);
        }
      }
      if (validBox(row.box)) return { ...row, lines };
      const derived = textEnvelope(lines, row.source);
      if (derived && insidePanel(derived, panel.box)) {
        record("lines", row.id, derived);
        return { ...row, lines, box: derived };
      }
      const text = compact(row.source);
      const compatible = candidate => candidate && candidate.kind === row.kind && validBox(candidate.box)
        && insidePanel(candidate.box, panel.box) && (!text || text === compact(candidate.source));
      let old = byId.get(row.id);
      if (!compatible(old)) {
        const matches = text ? prior.filter(compatible) : [];
        old = matches.length === 1 ? matches[0] : null;
      }
      if (!old) throw new Error(`漫画坐标无效：分镜 ${index + 1} 区域 ${row.id} 无可靠定位依据`);
      record(old.id === row.id ? "draft-id" : "draft-text", row.id, old.box);
      // Blank placeholders carry no new content. Retain the last reliable
      // source, translation and fine geometry, and prevent visible replacement.
      if (!text) return { ...old, id: row.id, uncertain: true };
      return { ...row, lines, box: old.box, uncertain: true };
    });
    if (validBox(panel.box)) return { ...panel, regions };
    const enclosing = envelope(regions);
    const matches = previous.filter(p => regions.some(r => p.regions.some(old => old.id === r?.id)) &&
      regions.every(r => validBox(r?.box) && insidePanel(r.box, p.box)));
    const priorBox = matches.length === 1 ? matches[0].box : null;
    const box = priorBox ?? enclosing ?? (page.panels.length === 1 && !regions.length ? [0, 0, 1000, 1000] : null);
    if (!box) throw new Error(`漫画坐标无效：分镜 ${index + 1} 无可靠定位依据`);
    record(priorBox ? "draft-panel" : enclosing ? "regions" : "empty-page", undefined, box);
    return { box, regions };
  });
  return { ...page, panels };
}
