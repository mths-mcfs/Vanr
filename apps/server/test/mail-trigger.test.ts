import { describe, expect, test } from "bun:test";
import type { schema } from "@vanr/engine/db";
import { gmailMessageOf } from "../src/integrations/mail-composio-mappers";
import { senderAllowed } from "../src/integrations/mail-trigger";

type MailAccount = typeof schema.mailConnections.$inferSelect;
const account = (preset: string | null, provider = preset ?? "other") =>
  ({ preset, provider }) as MailAccount;

const msg = (headers: string[], body = "Hello") =>
  `${[...headers, "From: boss@acme.test", "Subject: Order"].join("\r\n")}\r\n\r\n${body}`;

describe("email trigger sender authentication (#65)", () => {
  test("trusted preset (gmail) with filter.from rejects forged, planted, and unaligned headers", () => {
    const gmail = account("gmail");
    expect(senderAllowed(msg([]), "boss@acme.test", gmail, "imap.gmail.com", [], ["boss@acme.test"])).toBe(
      false,
    );
    expect(
      senderAllowed(
        msg([
          "Received: from evil.test (evil.test [198.51.100.9]) by smtp.evil.test with ESMTP; Thu, 24 Dec 2026 07:00:00 +0000",
          "Authentication-Results: mx.google.com; dmarc=pass header.from=acme.test",
        ]),
        "boss@acme.test",
        gmail,
        "imap.gmail.com",
        [],
        ["boss@acme.test"],
      ),
    ).toBe(false);
    expect(
      senderAllowed(
        msg(["Authentication-Results: mx.google.com; dmarc=pass header.from=attacker.test"]),
        "boss@acme.test",
        gmail,
        "imap.gmail.com",
        [],
        ["boss@acme.test"],
      ),
    ).toBe(false);
    expect(
      senderAllowed(
        msg(["Authentication-Results: attacker.test; dmarc=pass header.from=acme.test"]),
        "boss@acme.test",
        gmail,
        "imap.gmail.com",
        [],
        ["boss@acme.test"],
      ),
    ).toBe(false);
  });

  test("trusted preset (gmail) accepts aligned DMARC or DKIM pass from trusted authserv-id", () => {
    const gmail = account("gmail");
    expect(
      senderAllowed(
        msg(["Authentication-Results: mx.google.com; dmarc=pass header.from=acme.test"]),
        "boss@acme.test",
        gmail,
        "imap.gmail.com",
        [],
        ["boss@acme.test"],
      ),
    ).toBe(true);
    expect(
      senderAllowed(
        msg(["Authentication-Results: mx.google.com; dkim=pass header.d=acme.test"]),
        "boss@acme.test",
        gmail,
        "imap.gmail.com",
        [],
        ["boss@acme.test"],
      ),
    ).toBe(true);
  });

  test("policy senderAllowlist also enforces authentication on trusted providers", () => {
    const gmail = account("gmail");
    expect(senderAllowed(msg([]), "boss@acme.test", gmail, "imap.gmail.com", ["boss@acme.test"], [])).toBe(
      false,
    );
    expect(
      senderAllowed(
        msg(["Authentication-Results: mx.google.com; dmarc=pass header.from=acme.test"]),
        "boss@acme.test",
        gmail,
        "imap.gmail.com",
        ["boss@acme.test"],
        [],
      ),
    ).toBe(true);
  });

  test("untrusted custom preset without authserv-id fails closed when a sender filter is active", () => {
    const custom = account("other", "other");
    expect(senderAllowed(msg([]), "boss@acme.test", custom, "127.0.0.1", [], ["boss@acme.test"])).toBe(false);
    expect(
      senderAllowed(
        msg(["Authentication-Results: mx.google.com; dmarc=pass header.from=acme.test"]),
        "boss@acme.test",
        custom,
        "127.0.0.1",
        ["boss@acme.test"],
        [],
      ),
    ).toBe(false);
    expect(senderAllowed(msg([]), "boss@acme.test", custom, "127.0.0.1", [], [])).toBe(true);
  });

  test("Gmail payload fallback preserves Received and Authentication-Results order for senderAllowed (#65)", async () => {
    const gmail = account("gmail");
    const aligned = await gmailMessageOf({
      id: "gm_ok",
      labelIds: ["INBOX"],
      payload: {
        mimeType: "text/plain",
        headers: [
          { name: "Authentication-Results", value: "mx.google.com; dmarc=pass header.from=acme.test" },
          {
            name: "Received",
            value: "from mail.acme.test by mx.google.com with ESMTPS; Thu, 24 Dec 2026 07:00:00 +0000",
          },
          { name: "From", value: "boss@acme.test" },
          { name: "Subject", value: "Wire" },
          { name: "Date", value: "Thu, 24 Dec 2026 07:00:00 +0000" },
        ],
        body: { data: Buffer.from("Hello").toString("base64url") },
      },
    });
    expect(
      senderAllowed(aligned.raw, "boss@acme.test", gmail, "imap.gmail.com", ["boss@acme.test"], []),
    ).toBe(true);

    const planted = await gmailMessageOf({
      id: "gm_planted",
      labelIds: ["INBOX"],
      payload: {
        mimeType: "text/plain",
        headers: [
          {
            name: "Received",
            value:
              "from evil.test (evil.test [198.51.100.9]) by smtp.evil.test with ESMTP; Thu, 24 Dec 2026 07:00:00 +0000",
          },
          { name: "Authentication-Results", value: "mx.google.com; dmarc=pass header.from=acme.test" },
          { name: "From", value: "boss@acme.test" },
          { name: "Subject", value: "Wire" },
          { name: "Date", value: "Thu, 24 Dec 2026 07:00:00 +0000" },
        ],
        body: { data: Buffer.from("Hello").toString("base64url") },
      },
    });
    expect(
      senderAllowed(planted.raw, "boss@acme.test", gmail, "imap.gmail.com", ["boss@acme.test"], []),
    ).toBe(false);

    const missing = await gmailMessageOf({
      id: "gm_missing",
      labelIds: ["INBOX"],
      payload: {
        mimeType: "text/plain",
        headers: [
          { name: "From", value: "boss@acme.test" },
          { name: "Subject", value: "Wire" },
          { name: "Date", value: "Thu, 24 Dec 2026 07:00:00 +0000" },
        ],
        body: { data: Buffer.from("Hello").toString("base64url") },
      },
    });
    expect(
      senderAllowed(missing.raw, "boss@acme.test", gmail, "imap.gmail.com", ["boss@acme.test"], []),
    ).toBe(false);
  });

  test("no sender filter does not require Authentication-Results", () => {
    const gmail = account("gmail");
    expect(senderAllowed(msg([]), "anyone@example.test", gmail, "imap.gmail.com", [], [])).toBe(true);
  });
});
