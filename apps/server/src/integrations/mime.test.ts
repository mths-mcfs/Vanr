// buildMail keeps plain text messages byte-compatible and emits valid multipart/mixed attachments while
// rejecting header injection in attachment names and content types.
import { describe, expect, test } from "bun:test";
import { HttpError } from "../http";
import { buildMail, parseMail } from "./mime";

const MAIL = {
  from: "agent@corp.test",
  to: ["ana@customer.test"],
  subject: "Quote",
  text: "Hello body",
  date: new Date("2026-11-14T12:00:00Z"),
  messageId: "<id1@corp.test>",
};

const fieldOf = (run: () => unknown) => {
  try {
    run();
    return "built";
  } catch (err) {
    return err instanceof HttpError && err.code === "invalid_mail_header" ? err.params?.field : String(err);
  }
};

describe("buildMail attachments", () => {
  test("without attachments keeps the single-part text message shape", async () => {
    const raw = buildMail(MAIL);
    expect(raw).toContain("Content-Type: text/plain; charset=utf-8");
    expect(raw).not.toContain("multipart/mixed");
    const parsed = await parseMail(raw);
    expect([parsed.text, parsed.attachments]).toEqual(["Hello body", []]);
  });

  test("generates multipart/mixed with base64 parts wrapped at 76 columns", async () => {
    const content = new Uint8Array(120).map((_, i) => i % 251);
    const raw = buildMail({
      ...MAIL,
      attachments: [
        { filename: "invoice.pdf", contentType: "application/pdf", content },
        { filename: "notes.txt", contentType: "text/plain", content: "note content" },
      ],
    });
    expect(raw).toContain("MIME-Version: 1.0");
    expect(raw).toMatch(/Content-Type: multipart\/mixed; boundary="vanr-[0-9a-f]+"/);
    expect(raw.split("\r\n\r\n")[0]).not.toContain("Content-Transfer-Encoding");
    expect(raw).toContain('Content-Disposition: attachment; filename="invoice.pdf"');
    expect(raw).toContain('Content-Type: application/pdf; name="invoice.pdf"');
    expect(raw).toContain('Content-Disposition: attachment; filename="notes.txt"');
    const boundary = /boundary="([^"]+)"/.exec(raw)?.[1];
    expect(boundary).toBeString();
    const contentLines = raw
      .slice(raw.indexOf("\r\n\r\n") + 4)
      .split("\r\n")
      .filter(
        (line) =>
          line &&
          !line.startsWith("--") &&
          !line.includes(":") &&
          !line.includes("boundary=") &&
          !line.startsWith("Content-") &&
          line !== "MIME-Version: 1.0",
      );
    expect(contentLines.length).toBeGreaterThan(0);
    for (const line of contentLines) expect(line.length).toBeLessThanOrEqual(76);
    expect(raw).toContain(Buffer.from(content).toString("base64").slice(0, 76));
    const parsed = await parseMail(raw);
    expect(parsed.text).toBe("Hello body");
    expect(parsed.attachments).toEqual(["invoice.pdf", "notes.txt"]);
  });

  test("rejects CR/LF/NUL in attachment filename and content type", () => {
    for (const attachments of [
      [{ filename: "a.pdf\r\nBcc: evil@x.test", contentType: "application/pdf", content: "x" }],
      [{ filename: "a.pdf\nX: y", contentType: "application/pdf", content: "x" }],
      [{ filename: "a.pdf\u0000b", contentType: "application/pdf", content: "x" }],
    ]) {
      expect(fieldOf(() => buildMail({ ...MAIL, attachments }))).toBe("filename");
    }
    for (const contentType of [
      "application/pdf\r\nBcc: evil@x.test",
      "application/pdf\nX: y",
      "application/pdf\u0000",
    ]) {
      expect(
        fieldOf(() =>
          buildMail({ ...MAIL, attachments: [{ filename: "a.pdf", contentType, content: "x" }] }),
        ),
      ).toBe("content-type");
    }
  });

  test("sanitizes quotes and invalid content types so no header can be injected", () => {
    const raw = buildMail({
      ...MAIL,
      attachments: [
        {
          filename: 'invoice"evil.pdf',
          contentType: 'text/plain"evil',
          content: "x",
        },
      ],
    });
    expect(raw).not.toContain('filename="invoice"evil.pdf"');
    expect(raw).toContain('filename="invoice_evil.pdf"');
    expect(raw).toContain('Content-Type: application/octet-stream; name="invoice_evil.pdf"');
  });
});
