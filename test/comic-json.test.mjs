import assert from "node:assert/strict";
import test from "node:test";
import { parseComicJson, sameJsonContent } from "../src/comic-json.mjs";

const value = { pages: [{ page: 1, regions: [{ source: '"[hi]" }!', box: [0, 1, 2, 3] }] }] };
const json = JSON.stringify(value);

test("strict JSON includes fenced and prose-wrapped replies", () => {
  for (const raw of [json, `\uFEFF \n${json}`, `\`\`\`json\n${json}\n\`\`\``, `Here is the result:\n${json}\nDone.`]) {
    assert.deepEqual(parseComicJson(raw), { value, method: "strict" });
  }
  assert.deepEqual(parseComicJson(`Result: [${json}]`), { value: [value], method: "strict" });
});

test("literal controls inside strings are escaped without rewriting existing escapes or whitespace", () => {
  const controls = Array.from({ length: 32 }, (_, i) => String.fromCharCode(i)).join("");
  const raw = `{\n\t"source":"a\\\"${controls}\\\\b\\n"\r\n}`;
  const expected = { source: `a"${controls}\\b\n` };
  assert.deepEqual(parseComicJson(raw), { value: expected, method: "control-characters" });
  assert.equal(sameJsonContent(raw, JSON.stringify(expected)), true);
  assert.equal(parseComicJson(JSON.stringify(expected)).method, "strict");
});

test("jsonrepair fixes missing separators and trailing commas while preserving OCR data", () => {
  for (const raw of [json.replace(',"regions"', ' "regions"'), json.replace("0,1", "0 1"),
    json.replace("3]", "3,]"), json.replace('"page":', 'page:'), json.replace('"page":', "'page':")]) {
    assert.deepEqual(parseComicJson(raw), { value, method: "jsonrepair" }, raw);
    assert.equal(sameJsonContent(raw, json), true);
  }
  assert.deepEqual(parseComicJson('{"id":1 "source":"A\nB"}'), {
    value: { id: 1, source: "A\nB" }, method: "jsonrepair",
  });
});

test("reject truncated output at every boundary, even after a complete region", () => {
  for (let i = 0; i < json.length; i++) {
    const partial = json.slice(0, i);
    assert.throws(() => parseComicJson(partial), SyntaxError, partial);
    assert.equal(sameJsonContent(partial, json), false, partial);
  }
});

test("reject guesses, ambiguous replies, duplicate keys and missing values", () => {
  for (const raw of [undefined, null, {}, "not JSON", '{"a":}', '{"a":tru}', '{"a":NaN}', '{"a":1e}',
    '{"a":"unfinished}', '{"a":1,"a":2}', '{"a":1,"\\u0061":2}', '[1,,2]', '[1,...]',
    '{"pages":[{"page":1},{"page":2,"regions":', `${json}\n${json}`, '{"source":"bad\\q"}']) {
    assert.throws(() => parseComicJson(raw), SyntaxError, String(raw));
    assert.equal(sameJsonContent(raw, raw), false);
  }
});

test("format repair preserves boundaries, types, exact numeric tokens, escapes and region order", () => {
  const raw = '{"regions":[{"id":1 "source":"A, B!"}, {"id":2,"source":"字"}]}';
  const fixed = raw.replace('1 "', '1, "');
  assert.equal(sameJsonContent(raw, `Result: ${fixed.replace("字", "\\u5b57")}`), true);
  for (const changed of [fixed.replace("A, B!", "A B!"), fixed.replace("A, B!", "A,B!"),
    fixed.replace("source", "text"), fixed.replace("1", "-1"), fixed.replace("2", '"2"'),
    fixed.replace("字", "文"), fixed.replace(', {"id":2,"source":"字"}', ""),
    JSON.stringify({ regions: JSON.parse(fixed).regions.reverse() }), fixed.slice(0, -1), null]) {
    assert.equal(sameJsonContent(raw, changed), false, String(changed));
  }
  assert.equal(sameJsonContent('[9007199254740992]', '[9007199254740993]'), false);
  assert.equal(sameJsonContent('["a,b"]', '["a","b"]'), false);
  assert.equal(sameJsonContent('[true]', '["true"]'), false);
  assert.equal(sameJsonContent('[1,2]', '[[1,2]]'), false);
});
