import test from "node:test";
import assert from "node:assert/strict";
import { parseClaudeTranscriptRecord } from "../src/application/export-sources/claude-transcript-record.js";

// JSON.parse is the independent string/JSON grammar oracle. The expected
// projection below contains only fields selected by the transcript contract.
test("Claude string scanning matches JSON for selected and discarded strings", () => {
  const alphabet = [
    0, 1, 8, 9, 10, 12, 13, 31, 32, 34, 47, 92, 97, 127, 0x2028, 0x2029,
    0xd800, 0xdc00, 0xd83d, 0xde00, 0xffff,
  ].map((code) => String.fromCharCode(code));
  let seed = 123456789;
  function next() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  }
  for (let i = 0; i < 300; i += 1) {
    let value = "";
    for (let j = 0, n = next() % 80; j < n; j += 1) value += alphabet[next() % alphabet.length];
    const text = JSON.stringify({
      type: "assistant", sessionId: value,
      message: {
        id: value, content: [{ type: "text", text: value },
          { type: "tool_use", id: value, name: value, input: { nested: [value] } }],
      },
      ignored: { text: value },
    });
    const parsed = JSON.parse(text);
    assert.deepEqual(parseClaudeTranscriptRecord(text), {
      type: parsed.type, sessionId: parsed.sessionId,
      message: {
        id: parsed.message.id,
        content: [{ type: "text" }, { type: "tool_use", id: value, name: value }],
      },
    });
  }
});

test("Claude string scanning validates discarded strings and escaped property names", () => {
  const slash = String.fromCharCode(92);
  const quote = '"';
  const bodies = [
    "", "ordinary", slash + quote, slash + slash, slash + "/", slash + "b",
    slash + "f", slash + "n", slash + "r", slash + "t", slash + "u0041",
    slash + "uD83D" + slash + "uDE00", slash + "u12", slash + "uZZZZ",
    slash + "x", slash, ...Array.from({ length: 32 }, (_, n) => String.fromCharCode(n)),
  ];
  for (const body of bodies) {
    const text = '{"type":"user","sessionId":"ok","ignored":' + quote + body + quote + '}';
    let valid = true;
    try { JSON.parse(text); } catch { valid = false; }
    if (valid) assert.deepEqual(parseClaudeTranscriptRecord(text), { type: "user", sessionId: "ok" });
    else assert.throws(() => parseClaudeTranscriptRecord(text), {
      code: "claude_transcript_record_invalid_json",
    });
  }
  const escapedKey = '{"' + slash + 'u0074ype":"user","type":"assistant"}';
  assert.equal(parseClaudeTranscriptRecord(escapedKey).type, JSON.parse(escapedKey).type);
  const large = "x".repeat(1024 * 1024);
  assert.deepEqual(parseClaudeTranscriptRecord(JSON.stringify({ type: "user", ignored: large })), { type: "user" });
});
