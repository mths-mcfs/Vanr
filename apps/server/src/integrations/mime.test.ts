import { describe, expect, test } from "bun:test";
import { HttpError } from "../http";
import { alignMailAttachments, buildMail, parseMail, parseMailWithAttachments } from "./mime";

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

  test("emits an ASCII fallback plus RFC 2231 for non-ASCII filenames and roundtrips with parseMail", async () => {
    const filename = "nota-fiscal-ação.pdf";
    const raw = buildMail({
      ...MAIL,
      attachments: [{ filename, contentType: "application/pdf", content: "x" }],
    });
    expect(raw).toContain('filename="nota-fiscal-a__o.pdf"');
    expect(raw).toContain("filename*=UTF-8''nota-fiscal-a%C3%A7%C3%A3o.pdf");
    expect(raw).toContain('name="nota-fiscal-a__o.pdf"');
    expect(raw).toContain("name*=UTF-8''nota-fiscal-a%C3%A7%C3%A3o.pdf");
    const parsed = await parseMail(raw);
    expect(parsed.attachments).toEqual([filename]);
  });

  test("reduces attachment filenames to their last path part", async () => {
    for (const [filename, expected] of [
      ["../../etc/passwd", "passwd"],
      ["..\\win.ini", "win.ini"],
      ["/tmp/folder/", "attachment"],
      ["..", "attachment"],
    ] as const) {
      const raw = buildMail({
        ...MAIL,
        attachments: [{ filename, contentType: "application/pdf", content: "x" }],
      });
      const parsed = await parseMail(raw);
      expect(parsed.attachments).toEqual([expected]);
    }
  });

  test("encodes empty content and a Uint8Array subarray view without leaking surrounding bytes", async () => {
    const backing = new Uint8Array([1, 2, 3, 4, 5]);
    const view = backing.subarray(1, 4);
    const empty = buildMail({
      ...MAIL,
      attachments: [{ filename: "empty.bin", contentType: "application/octet-stream", content: "" }],
    });
    expect((await parseMail(empty)).attachments).toEqual(["empty.bin"]);
    const raw = buildMail({
      ...MAIL,
      attachments: [{ filename: "view.bin", contentType: "application/octet-stream", content: view }],
    });
    const encoded = Buffer.from(view).toString("base64");
    expect(raw).toContain(encoded);
    expect(raw).not.toContain(Buffer.from(backing).toString("base64"));
    expect((await parseMail(raw)).attachments).toEqual(["view.bin"]);
  });

  test("falls back to application/octet-stream for multipart, message and oversized types", async () => {
    for (const contentType of [
      "multipart/mixed; boundary=evil",
      "message/rfc822",
      `text/${"a".repeat(128)}`,
      `${"a".repeat(128)}/plain`,
    ]) {
      const raw = buildMail({
        ...MAIL,
        attachments: [{ filename: "file.bin", contentType, content: "x" }],
      });
      expect(raw).toContain('Content-Type: application/octet-stream; name="file.bin"');
      expect(raw).not.toContain(`${contentType.split(";")[0]}; name="file.bin"`);
      expect((await parseMail(raw)).attachments).toEqual(["file.bin"]);
    }
  });
});

describe("parseMailWithAttachments", () => {
  test("extracts real binary bytes and sanitized filenames while keeping parseMail compatible", async () => {
    const bin = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const raw = buildMail({
      ...MAIL,
      attachments: [
        { filename: "../../nota-ação.png", contentType: "image/png", content: bin },
        { filename: "notes.txt", contentType: "text/plain", content: "hello attachment" },
      ],
    });
    const plain = await parseMail(raw);
    expect("attachmentBlobs" in plain).toBe(false);
    expect(plain.attachments).toEqual(["nota-ação.png", "notes.txt"]);

    const full = await parseMailWithAttachments(Buffer.from(raw, "utf8"));
    expect(full.text).toBe("Hello body");
    expect(full.attachments).toEqual(["nota-ação.png", "notes.txt"]);
    expect(full.attachmentBlobs).toHaveLength(2);
    expect(full.attachmentBlobs[0]?.filename).toBe("nota-ação.png");
    expect(full.attachmentBlobs[0]?.mimeType).toBe("image/png");
    expect(full.attachmentBlobs[0]?.size).toBe(bin.byteLength);
    expect(Array.from(full.attachmentBlobs[0]?.bytes ?? [])).toEqual(Array.from(bin));
    expect(full.attachmentBlobs[1]?.filename).toBe("notes.txt");
    expect(new TextDecoder().decode(full.attachmentBlobs[1]?.bytes)).toBe("hello attachment");
  });

  test("enforces maxAttachmentBytes, maxTotalBytes, and maxAttachments without dropping names", async () => {
    const raw = buildMail({
      ...MAIL,
      attachments: [
        { filename: "big.bin", contentType: "application/octet-stream", content: new Uint8Array(12).fill(1) },
        { filename: "a.txt", contentType: "text/plain", content: "12345" },
        { filename: "b.txt", contentType: "text/plain", content: "67890" },
        { filename: "c.txt", contentType: "text/plain", content: "xyz" },
      ],
    });
    const bySingle = await parseMailWithAttachments(raw, {
      maxAttachmentBytes: 8,
      maxTotalBytes: 100,
      maxAttachments: 5,
    });
    expect(bySingle.attachments).toEqual(["big.bin", "a.txt", "b.txt", "c.txt"]);
    expect(bySingle.attachmentBlobs.map((a) => a.filename)).toEqual(["a.txt", "b.txt", "c.txt"]);

    const byTotal = await parseMailWithAttachments(raw, {
      maxAttachmentBytes: 20,
      maxTotalBytes: 15,
      maxAttachments: 5,
    });
    expect(byTotal.attachments).toEqual(["big.bin", "a.txt", "b.txt", "c.txt"]);
    expect(byTotal.attachmentBlobs.map((a) => a.filename)).toEqual(["big.bin", "c.txt"]);

    const manyRaw = buildMail({
      ...MAIL,
      attachments: Array.from({ length: 7 }, (_, i) => ({
        filename: `f${i}.txt`,
        contentType: "text/plain",
        content: "ok",
      })),
    });
    const byDefaultCount = await parseMailWithAttachments(manyRaw);
    expect(byDefaultCount.attachments).toHaveLength(7);
    expect(byDefaultCount.attachmentBlobs).toHaveLength(5);
    expect(byDefaultCount.attachmentBlobs.map((a) => a.filename)).toEqual([
      "f0.txt",
      "f1.txt",
      "f2.txt",
      "f3.txt",
      "f4.txt",
    ]);
  });

  test("handles malformed or empty messages safely", async () => {
    const parsed = await parseMailWithAttachments("");
    expect(parsed.text).toBe("");
    expect(parsed.attachments).toEqual([]);
    expect(parsed.attachmentBlobs).toEqual([]);
  });
});

describe("alignMailAttachments", () => {
  const baseMail = {
    messageId: "<m1@corp.test>",
    from: "ana@customer.test",
    fromAddress: "ana@customer.test",
    to: ["agent@corp.test"],
    cc: [],
    subject: "Files",
    date: null,
    inReplyTo: null,
    references: null,
    text: "body",
  };

  test("maps plain ParsedMail names without inlineBlobs and caps at 10 attachments and 200-char names", () => {
    const longName = `${"a".repeat(210)}.txt`;
    const aligned = alignMailAttachments({
      ...baseMail,
      attachments: [longName, ...Array.from({ length: 12 }, (_, i) => `f${i}.txt`)],
    });
    expect(aligned.inlineBlobs).toBeUndefined();
    expect(aligned.attachments).toHaveLength(10);
    expect(aligned.attachments[0]).toEqual({ kind: "file", name: longName.slice(0, 200) });
    expect(aligned.attachments[9]).toEqual({ kind: "file", name: "f8.txt" });
  });

  test("aligns blobs by cursor when attachments are skipped and classifies image, audio, and file kinds", () => {
    const imgBytes = new Uint8Array([1, 2]);
    const audioBytes = new Uint8Array([3, 4, 5]);
    const pdfBytes = new Uint8Array([6]);
    const longMime = `application/${"x".repeat(130)}`;
    const aligned = alignMailAttachments({
      ...baseMail,
      attachments: ["oversized.bin", "photo.png", "voice.ogg", "doc.pdf", "extra.txt"],
      attachmentBlobs: [
        { filename: "photo.png", mimeType: "image/png", bytes: imgBytes, size: imgBytes.byteLength },
        { filename: "voice.ogg", mimeType: "audio/ogg", bytes: audioBytes, size: audioBytes.byteLength },
        { filename: "doc.pdf", mimeType: longMime, bytes: pdfBytes, size: pdfBytes.byteLength },
      ],
    });
    expect(aligned.attachments).toEqual([
      { kind: "file", name: "oversized.bin" },
      { kind: "image", name: "photo.png", mimeType: "image/png", size: 2 },
      { kind: "audio", name: "voice.ogg", mimeType: "audio/ogg", size: 3 },
      { kind: "file", name: "doc.pdf", mimeType: longMime.slice(0, 120), size: 1 },
      { kind: "file", name: "extra.txt" },
    ]);
    expect(aligned.inlineBlobs).toEqual([null, imgBytes, audioBytes, pdfBytes, null]);
  });
});
