const area = box => (box[2] - box[0]) * (box[3] - box[1]);
const overlap = (a, b, i) => Math.max(0, Math.min(a[i + 2], b[i + 2]) - Math.max(a[i], b[i]));

function geometry(a, b) {
  const shared = overlap(a, b, 0) * overlap(a, b, 1);
  return { from: shared / area(a), to: shared / area(b), iou: shared / (area(a) + area(b) - shared) };
}

function prepare(row) {
  const compact = row.source.normalize("NFKC").toLowerCase().replace(/\s/gu, "");
  const key = compact.replace(/\p{P}/gu, "") || compact;
  return { row, key, length: [...key].length };
}

// A tile cutting across several lines can omit the end of *each* line.
// Measure ordered coverage rather than requiring one contiguous substring.
function orderedCoverage(short, long) {
  const chars = [...short.key];
  const lengths = new Uint32Array(chars.length + 1);
  for (const ch of long.key) {
    let diagonal = 0;
    for (let j = 1; j <= chars.length; j++) {
      const old = lengths[j];
      lengths[j] = chars[j - 1] === ch ? diagonal + 1 : Math.max(old, lengths[j - 1]);
      diagonal = old;
    }
  }
  return lengths[chars.length] / chars.length;
}

// Directional: can b account for the text in a? A clipped reading must not
// swallow its more complete counterpart. Short exclamations need tight boxes.
function evidence(a, b, { from, to, iou }) {
  if (!a.length || !b.length || !from) return 0;
  if (a.key === b.key) {
    if (a.length < 4) return iou >= 0.72 ? 3 : 0;
    return Math.min(from, to) >= 0.38 ? 3 : 0;
  }
  if (from < 0.65 || to < 0.12) return 0;
  if (a.length < 4 && !(a.length === 3 && /\p{Script=Han}/u.test(a.key))) return 0;
  if (b.key.includes(a.key)) return a.length >= 6 || a.length >= b.length / 4 ? 1 : 0;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length < 6 || a.length > b.length * 1.2) return 0;
  const ratio = short.length / long.length;
  // For short fragments, do not count letters scattered across a long
  // paragraph. Look for a local match allowing a single OCR edit instead.
  if (short.length < 12 && ratio < 0.85) {
    const chars = [...short.key];
    const costs = Array.from({ length: chars.length + 1 }, (_, i) => i);
    for (const ch of long.key) {
      let diagonal = 0;
      for (let j = 1; j <= chars.length; j++) {
        const old = costs[j];
        costs[j] = Math.min(old + 1, costs[j - 1] + 1, diagonal + (chars[j - 1] !== ch));
        diagonal = old;
      }
      if (costs.at(-1) <= 1) return 1;
    }
    return 0;
  }
  const coverage = orderedCoverage(short, long);
  if (coverage < (short.length < 12 ? 1 - 1 / short.length : 0.88)) return 0;
  return ratio >= 0.85 && to >= 0.55 ? 2 : 1;
}

export function duplicateRegion(a, b) {
  const g = geometry(a.box, b.box);
  if (!g.from) return false;
  const x = prepare(a), y = prepare(b);
  if (evidence(x, y, g) || evidence(y, x, { from: g.to, to: g.from, iou: g.iou })) return true;
  // Independent tile OCR can disagree entirely on almost coincident glyphs.
  // Do not use this fallback to discard validated review text.
  return x.length >= 4 && y.length >= 4 && g.iou >= 0.8 && Math.max(g.from, g.to) >= 0.95
    && (!a.kind || !b.kind || (a.kind === b.kind && (a.uncertain === true || b.uncertain === true)));
}

function uniqueReviews(rows, priorIds) {
  // Compare only with actual survivors: A~B and B~C do not imply A~C.
  const ranked = [...rows].sort((a, b) => b.length - a.length || a.row.uncertain - b.row.uncertain
    || priorIds.has(b.row.id) - priorIds.has(a.row.id) || (b.row.lines?.length ?? 0) - (a.row.lines?.length ?? 0));
  const kept = [], duplicates = new Map();
  for (const entry of ranked) {
    const match = kept.find(other => {
      const g = geometry(entry.row.box, other.row.box);
      const strength = evidence(entry, other, g);
      if (!strength) return false;
      if (strength === 3) return g.iou >= (entry.length < 4 ? 0.85 : 0.5);
      return strength === 2 ? g.iou >= 0.65 : g.from >= 0.75 && entry.length < other.length;
    });
    if (match) duplicates.set(entry, match);
    else kept.push(entry);
  }
  return duplicates;
}

export function reconcileReview(priorPanels, reviewedPanels) {
  const panels = structuredClone(reviewedPanels);
  const prior = priorPanels.flatMap(panel => panel.regions.map(prepare));
  const reviews = panels.flatMap(panel => panel.regions.map(prepare));
  const priorIds = new Set(prior.map(entry => entry.row.id));
  const duplicates = uniqueReviews(reviews, priorIds);
  const candidates = [];
  for (const review of reviews) {
    if (duplicates.has(review)) continue;
    for (const draft of prior) {
      const g = geometry(draft.row.box, review.row.box);
      const same = review.row.id === draft.row.id;
      const strength = evidence(draft, review, g);
      // A correction can replace every glyph, but an ID reused elsewhere
      // on the page is not by itself evidence of coverage.
      const unchanged = draft.length && draft.key === review.key;
      // A clipped, uncertain crop can miss the bottom of a bubble. Accept an
      // expanded reading only for the same ID, with spatial and text evidence.
      const expanded = same && draft.row.uncertain && g.iou >= 0.3 && draft.length >= 12 &&
        review.length > draft.length && review.length <= draft.length * 2 && orderedCoverage(draft, review) >= 0.88;
      if (!strength && !(same && (g.iou >= 0.4 || unchanged || expanded))) continue;
      const score = strength + g.iou + (same ? 0.5 : 0);
      candidates.push({ draft, review, score, strength, g });
    }
  }
  // Resolve the strongest correspondences before assigning any IDs. This
  // handles cycles, and a new addition cannot steal an omitted draft ID.
  candidates.sort((a, b) => b.score - a.score);
  const matches = new Map(), covered = new Set();
  for (const { draft, review } of candidates) {
    if (covered.has(draft) || matches.has(review)) continue;
    matches.set(review, draft);
    covered.add(draft);
  }

  const events = [], missing = [];
  const reserved = new Set([...priorIds, ...reviews.map(entry => entry.row.id)]);
  let last = 0;
  for (const id of reserved) last = Math.max(last, id);
  for (const review of reviews) {
    if (duplicates.has(review)) continue;
    const { id } = review.row;
    let into = matches.get(review)?.row.id ?? id;
    if (!matches.has(review) && priorIds.has(id)) {
      do { last = last === Number.MAX_SAFE_INTEGER ? 1 : last + 1; } while (reserved.has(last));
      into = last;
      reserved.add(into);
    }
    if (into !== id) events.push({ action: "remapped", id, into });
    review.row.id = into;
  }
  const discarded = new Set();
  for (const [duplicate, retained] of duplicates) {
    discarded.add(duplicate.row);
    events.push({ action: "duplicate", id: duplicate.row.id, into: retained.row.id });
  }
  for (const panel of panels) panel.regions = panel.regions.filter(row => !discarded.has(row));

  // Require a direct match to the final reading, not just another fragment.
  // Never use a single occurrence to account for two separate repetitions.
  const parts = new Map([...matches].map(([review, draft]) => [review, [draft]]));
  for (const draft of prior) {
    if (covered.has(draft)) continue;
    const match = candidates.find(edge => {
      if (edge.draft !== draft || !edge.strength || edge.g.from < 0.65) return false;
      const fragments = parts.get(edge.review);
      if (!fragments) return false;
      const repeated = fragments.filter(other => other.key === draft.key && geometry(draft.row.box, other.row.box).iou < 0.7);
      return !repeated.length || edge.review.key.split(draft.key).length - 1 > repeated.length;
    });
    if (!match) missing.push(draft.row.id);
    else {
      parts.get(match.review).push(draft);
      events.push({ action: "merged", id: draft.row.id, into: match.review.row.id });
    }
  }
  return { panels, missing, events };
}
