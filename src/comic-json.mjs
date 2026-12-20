import { jsonrepair } from "jsonrepair";

function invalid() {
  throw new SyntaxError("Invalid or incomplete comic JSON");
}

// Keep the outermost candidate, never a complete child of a truncated reply.
function payload(raw) {
  if (typeof raw !== "string") invalid();
  const text = raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1");
  if (!text || /^["']/.test(text)) return text;
  const start = text.search(/[[{]/);
  if (start < 0) return text;
  const end = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
  const before = text.slice(0, start).trimEnd();
  const after = text.slice(end + 1).trimStart();
  // Do not mistake another value or a dangling separator for prose.
  const scalar = /^(?:-?\d|true\b|false\b|null\b)/;
  if (end < start || /[\[\]{}"]/.test(before + after) || before.endsWith(",") ||
      /^[,:']/.test(after) || scalar.test(before) || scalar.test(after)) invalid();
  return text.slice(start, end + 1);
}

// Keep numbers as lexemes (even JSON.parse can round them), and decode strings
// so that different escapes compare equal without ignoring any OCR punctuation.
function scan(text) {
  const token = /\s+|[{}[\],:]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?(?![\w.+-])|[a-zA-Z_$][\w$]*/sy;
  const tokens = [];
  let escaped = "";
  while (token.lastIndex < text.length) {
    const match = token.exec(text);
    if (!match) invalid();
    let part = match[0];
    const quoted = part.startsWith('"') || part.startsWith("'");
    if (quoted) {
      // A backslash followed by a literal control is an ambiguous broken escape.
      part = part.replace(/\\.|[\x00-\x1f]/gs, s => {
        if (s.length === 1) return JSON.stringify(s).slice(1, -1);
        if (s.charCodeAt(1) < 32) invalid();
        return s;
      });
    }
    escaped += part;
    if (!part.trim()) continue;
    if (quoted) {
      if (part.startsWith("'")) {
        const inner = part.slice(1, -1).replace(/\\.|"/gs, s => s === "\\'" ? "'" : s === '"' ? '\\"' : s);
        part = `"${inner}"`;
      }
      part = JSON.stringify(JSON.parse(part));
    } else if (/^[a-zA-Z_$]/.test(part) && !["true", "false", "null"].includes(part)) {
      // Bare keys are unambiguous; bare values may just be cut-off literals.
      if (!/^\s*:/.test(text.slice(token.lastIndex))) invalid();
      part = JSON.stringify(part);
    }
    tokens.push(part);
  }
  return { escaped, tokens };
}

// JSON.parse otherwise silently drops earlier occurrences of a repeated field.
function checkKeys(tokens) {
  const objects = [];
  for (const [i, token] of tokens.entries()) {
    if (token === "{") objects.push(new Set());
    if (token === "}") objects.pop();
    if (token === ":") {
      const keys = objects.at(-1);
      const key = tokens[i - 1];
      if (keys.has(key)) invalid();
      keys.add(key);
    }
  }
}

// The right side must already be valid JSON. Allow insertion of separators and
// removal of trailing commas only. In particular, never synthesize closers,
// nulls, empty strings or digits, even when jsonrepair could do so.
function matches(original, fixed) {
  checkKeys(fixed);
  let i = 0;
  for (const part of fixed) {
    if (original[i] === part) i++;
    else if (part === "," || part === ":") continue;
    else if ((part === "}" || part === "]") && original[i] === "," && original[i + 1] === part &&
             original[i - 1] !== "[" && original[i - 1] !== "{") i += 2;
    else return false;
  }
  return i === original.length;
}

export function sameJsonContent(raw, fixed) {
  try {
    const target = payload(fixed);
    JSON.parse(target);
    return matches(scan(payload(raw)).tokens, scan(target).tokens);
  } catch {
    return false;
  }
}

export function parseComicJson(raw) {
  try {
    const text = payload(raw);
    const { escaped, tokens } = scan(text);
    let value;
    try {
      value = JSON.parse(escaped);
    } catch {
      const repaired = jsonrepair(escaped);
      value = JSON.parse(repaired);
      if (!matches(tokens, scan(repaired).tokens)) invalid();
      return { value, method: "jsonrepair" };
    }
    checkKeys(tokens);
    return { value, method: text === escaped ? "strict" : "control-characters" };
  } catch {
    invalid();
  }
}
