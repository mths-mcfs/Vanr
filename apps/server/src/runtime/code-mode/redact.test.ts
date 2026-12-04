import { describe, expect, test } from "bun:test";
import { createRedactor } from "./redact";

describe("code-mode redaction", () => {
  test("redacts secrets containing quotes, backslashes, and newlines both raw and after JSON.stringify", () => {
    const secret = 'tok"en\\line1\nline2';
    const redact = createRedactor([secret]);

    const plain = `raw=${secret} end`;
    expect(redact(plain)).toBe("raw=[redacted] end");

    const json = JSON.stringify({ leaked: `prefix ${secret} suffix` });
    const redactedJson = redact(json);
    expect(redactedJson).not.toContain("tok");
    expect(redactedJson).not.toContain("line1");
    expect(redactedJson).not.toContain("line2");
    expect(redactedJson).toContain("[redacted]");
    expect(JSON.parse(redactedJson)).toEqual({ leaked: "prefix [redacted] suffix" });
  });
});
