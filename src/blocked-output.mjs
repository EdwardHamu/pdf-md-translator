export const blockedMessage = "blocked by content safety filters";

// Some replies put the filter first: "[Content safety filter notice:
// verbatim transcription of this page was blocked.]" followed by a summary.
const blockedByFilter = /\bblocked by (?:the )?content safety filters?\b/i;
const filterNotice = /\bcontent safety filters? notice\s*[:：]/i;

// Inspect result fields only. Neither original PDF text nor prior logs are output.
export function containsBlocked(value) {
  if (typeof value === "string") {
    const text = value.replace(/\\[nrt]/g, " ").replace(/[*_\u200B-\u200D\uFEFF]/g, "").replace(/\s+/g, " ");
    return blockedByFilter.test(text) || filterNotice.test(text);
  }
  return !!value && typeof value === "object" && Object.values(value).some(containsBlocked);
}

export function blockedItem(item) {
  return containsBlocked(item.blockedError) || containsBlocked(item.dst) || containsBlocked(item.comic?.panels);
}

export function markBlocked(item) {
  item.status = "PENDING";
  item.blockedError = blockedMessage;
}

export class BlockedOutputError extends Error {
  constructor() {
    super(blockedMessage);
    this.code = "BLOCKED_OUTPUT";
  }
}

export function rejectBlocked(value) {
  if (containsBlocked(value)) throw new BlockedOutputError();
}
