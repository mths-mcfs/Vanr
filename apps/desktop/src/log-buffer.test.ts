import { describe, expect, test } from "bun:test";
import { LogRingBuffer, redactSecrets, sanitizeLogLine, stripAnsiAndControl } from "./log-buffer.ts";

describe("log ring buffer and secret redaction", () => {
  test("enforces maxEntries ring capacity and tracks dropped count", () => {
    const buf = new LogRingBuffer({ maxEntries: 3, maxBytes: 4096 });
    buf.push("stdout", "one");
    buf.push("stdout", "two");
    buf.push("stdout", "three");
    buf.push("stdout", "four");
    buf.push("stderr", "five");

    expect(buf.size).toBe(3);
    expect(buf.droppedCount).toBe(2);
    expect(buf.entries().map((e) => e.message)).toEqual(["three", "four", "five"]);
    expect(buf.entries().map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(buf.entries(2).map((e) => e.message)).toEqual(["four", "five"]);
  });

  test("enforces total UTF-8 maxBytes cap and per-line length cap", () => {
    const buf = new LogRingBuffer({ maxEntries: 100, maxBytes: 60, maxLineLength: 32 });
    buf.push("stdout", "a".repeat(25));
    buf.push("stdout", "b".repeat(25));
    buf.push("stdout", "c".repeat(25));

    expect(buf.byteLength).toBeLessThanOrEqual(60);
    expect(buf.size).toBe(2);
    expect(buf.entries().map((e) => e.message)).toEqual(["b".repeat(25), "c".repeat(25)]);

    // Oversized line with multi-byte UTF-8 chars truncates cleanly without breaching byte cap.
    const huge = buf.push("stdout", "🚀".repeat(50));
    expect(huge.bytes).toBeLessThanOrEqual(60);
    expect(huge.message.length).toBeLessThanOrEqual(32);
    expect(buf.byteLength).toBeLessThanOrEqual(60);
  });

  test("strips ANSI escapes and control characters", () => {
    const dirty = "\u001b[31mERROR\u001b[0m \u001b]0;window title\u0007hello\u0000\u0007\r\nworld\t!";
    const clean = stripAnsiAndControl(dirty);
    expect(clean).toBe("ERROR hello world !");
  });

  test("redacts headers, tokens, API keys, pairing codes, URL credentials, JSON secrets, and registered secrets", () => {
    // Construct all synthetic values dynamically for gitleaks hygiene.
    const bearerVal = ["eyJ", "demo", "payload", "sig"].join(".");
    const apiKeyVal = ["key", "alpha", "998877"].join("-");
    const pairVal = ["pair", "abc123def456"].join("_");
    const vanrVal = ["vanr", "runner987654"].join("_");
    const jsonTok = ["dyn", "tok", "value", "123"].join("_");
    const jsonPass = ["pass", "word", "42"].join("-");
    const querySec = ["sec", "val", "xyz"].join("_");
    const customSec = ["custom", "ephemeral", "code", "77"].join("-");
    const urlUser = "alice";
    const urlPass = ["demo", "pwd", "9"].join("-");

    const buf = new LogRingBuffer();
    buf.registerSecret(customSec);

    const lines = [
      `Authorization: Bearer ${bearerVal}`,
      `retrying with Bearer ${bearerVal}`,
      `X-API-Key: ${apiKeyVal}`,
      `Cookie: session=${jsonTok}; other=1`,
      `connecting url=https://${urlUser}:${urlPass}@app.vanr.dev/api`,
      `pairing code ${pairVal} issued for ${vanrVal}`,
      `GET /cb?token=${jsonTok}&secret=${querySec}&ok=1`,
      `payload {"token":"${jsonTok}","apiKey":"${apiKeyVal}","password":"${jsonPass}","ok":true}`,
      `echoing registered secret ${customSec} here`,
    ];

    const stored = lines.map((line) => buf.push("stdout", line).message);

    for (const rawSecret of [
      bearerVal,
      apiKeyVal,
      pairVal,
      vanrVal,
      jsonTok,
      jsonPass,
      querySec,
      customSec,
      urlPass,
    ]) {
      for (const msg of stored) {
        expect(msg).not.toContain(rawSecret);
      }
    }

    expect(stored[0]).toContain("[REDACTED]");
    expect(stored[5]).toBe("pairing code [REDACTED] issued for [REDACTED]");
    expect(stored[7]).toContain('"token":"[REDACTED]"');
    expect(stored[7]).toContain('"apiKey":"[REDACTED]"');
    expect(stored[7]).toContain('"password":"[REDACTED]"');
    expect(stored[7]).toContain('"ok":true');
    expect(stored[8]).toBe("echoing registered secret [REDACTED] here");

    // Direct helpers work identically.
    expect(redactSecrets(`token=${jsonTok}`)).toBe("token=[REDACTED]");
    expect(sanitizeLogLine(`Bearer ${bearerVal}`).text).toBe("Bearer [REDACTED]");
  });

  test("splits multi-line chunks cleanly and redacts oversized/continued secret payloads before truncating", () => {
    const buf = new LogRingBuffer({ maxEntries: 20, maxBytes: 8192, maxLineLength: 120 });
    const added = buf.pushChunk("stdout", "line 1\r\nline 2\nline 3\n");
    expect(added.map((e) => e.message)).toEqual(["line 1", "line 2", "line 3"]);

    const longSecret = ["bearer", "secret", "tail", "x".repeat(80), "END999"].join("_");
    const oversized = `prefix ${"a".repeat(90)} Authorization: Bearer ${longSecret} suffix`;
    const entry = buf.push("stdout", oversized);
    expect(entry.message.length).toBeLessThanOrEqual(120);
    expect(entry.message).not.toContain(longSecret);
    expect(entry.message).not.toContain("END999");

    const jsonSecret = ["pair", "code", "secret", "7788"].join("_");
    const multiline = buf.pushChunk(
      "stdout",
      `{"userCode":"${jsonSecret}","verificationUrl":"https://app.vanr.dev/pair?code=${jsonSecret}"}\nnext line\n`,
    );
    for (const item of multiline) {
      expect(item.message).not.toContain(jsonSecret);
    }
  });
});
