import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { createServer, Socket } from "node:net";
import { ImapClient, ImapError } from "../src/integrations/imap";
import { allowedBy } from "../src/integrations/mail-rules";
import { addresses, buildMail, parseMail } from "../src/integrations/mime";
import { SmtpError, smtpSend } from "../src/integrations/smtp";
import { type FakeMailServer, startFakeMail } from "./fake-mail";

let mail: FakeMailServer;
beforeAll(async () => {
  mail = await startFakeMail();
});
afterAll(() => mail.stop());

/** The fake servers listen on localhost without TLS: the installation allows both. */
const LOCAL = { allowPrivate: true, allowPlaintext: true };

const imapOpts = () => ({
  host: mail.host,
  port: mail.imapPort,
  secure: false,
  policy: LOCAL,
  user: mail.user,
  password: mail.password,
});

test("IMAP: logs in, lists folders with special use, searches and reads without marking as read", async () => {
  mail.deliver(
    "INBOX",
    [
      "From: Ana <ana@customer.test>",
      "To: lia@workshop.test",
      "Subject: =?UTF-8?B?Q2Fmw6kgcXVvdGU=?=",
      "Message-ID: <m1@customer.test>",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "How much is the caf=C3=A9 water pump swap?",
    ].join("\n"),
    new Date("2026-10-19T10:00:00Z"),
  );
  mail.deliver("INBOX", "From: spam@x.test\nSubject: offer\n\nbuy now", new Date("2026-09-01T10:00:00Z"));
  const client = await ImapClient.open(imapOpts());
  const folders = await client.folders();
  expect(folders.map((f) => [f.name, f.special])).toEqual([
    ["INBOX", "inbox"],
    ["Sent", "sent"],
    ["Drafts", "drafts"],
    ["Trash", "trash"],
    ["Archive", "archive"],
  ]);
  await client.open("INBOX");
  const uids = await client.search({ since: new Date("2026-10-01T00:00:00Z"), from: "customer.test" });
  expect(uids).toEqual([1]);
  const [msg] = await client.fetch(uids);
  const parsed = await parseMail(msg?.raw ?? "");
  expect([parsed.subject, parsed.from, parsed.text, parsed.messageId]).toEqual([
    "Café quote",
    "Ana <ana@customer.test>",
    "How much is the café water pump swap?",
    "<m1@customer.test>",
  ]);
  expect(mail.folders.get("INBOX")?.messages[0]?.flags).toEqual([]);

  await client.open("INBOX", false);
  await client.move(2, "Trash");
  expect(mail.folders.get("Trash")?.messages.length).toBe(1);
  await client.append("Sent", "From: lia@workshop.test\r\nSubject: hi\r\n\r\nreply");
  expect(mail.folders.get("Sent")?.messages[0]?.raw).toContain("reply");
  await client.close();
});

test("IMAP: a wrong password becomes an auth error; a closed port, a connection error", async () => {
  const err = await ImapClient.open({ ...imapOpts(), password: "wrong" }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ImapError);
  expect((err as ImapError).kind).toBe("auth");
  const down = await ImapClient.open({ ...imapOpts(), port: 1 }).catch((e: unknown) => e);
  expect((down as ImapError).kind).toBe("unreachable");
});

test("SMTP: authenticates, sends with a dot at the start of a line and rejects a wrong password", async () => {
  const raw = buildMail({
    from: "lia@workshop.test",
    to: ["ana@customer.test"],
    subject: "Re: Café quote",
    text: "It is $280.\n.\nCheers",
    date: new Date("2026-10-20T12:00:00Z"),
    messageId: "<r1@workshop.test>",
    inReplyTo: "<m1@customer.test>",
    references: "<m1@customer.test>",
  });
  const opts = {
    host: mail.host,
    port: mail.smtpPort,
    security: "none" as const,
    policy: LOCAL,
    user: mail.user,
    password: mail.password,
  };
  await smtpSend(opts, { from: "lia@workshop.test", to: ["ana@customer.test"] }, raw);
  const got = mail.sent.at(-1);
  expect(got?.to).toEqual(["ana@customer.test"]);
  const parsed = await parseMail(got?.raw ?? "");
  expect([parsed.subject, parsed.text, parsed.inReplyTo]).toEqual([
    "Re: Café quote",
    "It is $280.\n.\nCheers",
    "<m1@customer.test>",
  ]);
  const err = await smtpSend({ ...opts, password: "x" }, { from: "a@b.c", to: ["d@e.f"] }, raw).catch(
    (e) => e,
  );
  expect((err as SmtpError).kind).toBe("auth");
  expect(mail.sent.length).toBe(1);
  await smtpSend(opts, { from: "a@b.c", to: ["d@e.f"] }, "Subject: x\n\n.a\n.b");
  expect(mail.sent.at(-1)?.raw).toBe("Subject: x\r\n\r\n.a\r\n.b");
});

test("MIME: multipart prefers text; HTML becomes text; attachments show by name", async () => {
  const raw = [
    "From: x@y.z",
    'Content-Type: multipart/mixed; boundary="b1"',
    "",
    "--b1",
    'Content-Type: multipart/alternative; boundary="b2"',
    "",
    "--b2",
    "Content-Type: text/html",
    "",
    "<p>Hello &amp; até</p>",
    "--b2--",
    "--b1",
    'Content-Type: application/pdf; name="invoice.pdf"',
    'Content-Disposition: attachment; filename="invoice.pdf"',
    "Content-Transfer-Encoding: base64",
    "",
    "JVBERi0=",
    "--b1--",
  ].join("\r\n");
  const parsed = await parseMail(raw);
  expect(parsed.text).toBe("Hello & até");
  expect(parsed.attachments).toEqual(["invoice.pdf"]);
});

test("MIME: an HTML comment ends at -->, so a <br> or a stylesheet inside it stays out of the text", async () => {
  const html = async (body: string) =>
    (await parseMail(["From: x@y.z", "Content-Type: text/html", "", body].join("\r\n"))).text;
  expect(await html("<!-- Use <br> only on mobile --><p>Invoice total</p>")).toBe("Invoice total");
  const rules = ".c{color:#333;margin:0}".repeat(200);
  expect(await html(`<!-- <style>${rules}</style> --><p>Delivery is Tuesday.</p>`)).toBe(
    "Delivery is Tuesday.",
  );
  expect(await html("<p>Seen</p><!-- never closed <p>hidden</p>")).toBe("Seen");
});

/** Runs `fn` on a server and a client of its own. */
async function withFake<T>(
  options: Parameters<typeof startFakeMail>[0],
  fn: (server: FakeMailServer, client: ImapClient) => Promise<T>,
) {
  const server = await startFakeMail(options);
  const client = await ImapClient.open({ ...imapOpts(), port: server.imapPort });
  try {
    return await fn(server, client);
  } finally {
    await client.close();
    server.stop();
  }
}
const folder = (special: string | null = null) => ({ special, messages: [], nextUid: 1 });

test("IMAP LIST keeps every special-use role: a folder that is both Sent and Trash is a trash too", () =>
  withFake({}, async (server, client) => {
    server.folders.clear();
    server.folders.set("Combined", folder("\\Sent \\Trash"));
    server.folders.set("Trash", folder("\\Trash"));
    server.folders.set("[Gmail]", folder("\\Noselect"));
    server.folders.set("INBOX", folder());
    // Named like a trash in a language ImapFlow knows, but the server didn't say it is one.
    server.folders.set("Lixeira", folder());
    expect(await client.folders()).toEqual([
      { name: "Combined", special: "sent", roles: ["sent", "trash"] },
      { name: "Trash", special: "trash", roles: ["trash"] },
      { name: "INBOX", special: "inbox", roles: ["inbox"] },
      { name: "Lixeira", special: null, roles: [] },
    ]);
  }));

test("IMAP: a folder name goes to the server as it was written, and only in the server's own spelling", () =>
  withFake({ namespace: "INBOX/" }, async (server, client) => {
    const wire = "Itens Exclu&AO0-dos";
    server.folders.set(wire, folder());
    server.folders.set("INBOX/Trash", folder("\\Trash"));
    server.deliver(wire, "Subject: one\n\nx");
    expect((await client.folders()).map((f) => f.name)).toContain(wire);
    expect((await client.open(wire, false)).exists).toBe(1);
    // With the namespace's prefix this would be INBOX/Trash: a delete nobody approved.
    await client.move(1, "Trash");
    expect(server.folders.get("Trash")?.messages.length).toBe(1);
    expect(server.folders.get("INBOX/Trash")?.messages.length).toBe(0);
    // `&AFQ-rash` decodes to "Trash" and would pass a check that compares names.
    await expect(client.move(1, "&AFQ-rash")).rejects.toBeInstanceOf(ImapError);
  }));

test("IMAP: a search outside ASCII goes in UTF-8; a message keeps the bytes of its charset", () =>
  withFake({}, async (server, client) => {
    const raw =
      "From: a@b.test\nSubject: Caf\u00e9\nContent-Type: text/plain; charset=iso-8859-1\n\nOr\u00e7amento";
    server.deliver("INBOX", raw, new Date(), "latin1");
    server.deliver("INBOX", "From: a@b.test\nSubject: other\n\nx");
    await client.open("INBOX");
    const uids = await client.search({ text: "orçamento" });
    expect(uids).toEqual([1]);
    const [msg] = await client.fetch(uids);
    expect((await parseMail(msg?.raw ?? "")).text).toBe("Orçamento");
  }));

test("IMAP: a refusal says what the server answered", () =>
  withFake({}, async (_server, client) => {
    await client.open("INBOX", false);
    await expect(client.open("Missing")).rejects.toThrow("SELECT failed: NO");
    await expect(client.append("Missing", "x")).rejects.toThrow("APPEND failed: NO");
    await expect(client.move(99, "Archive")).rejects.toThrow("MOVE failed: NO");
  }));

const smtpOpts = (server: FakeMailServer, security: "none" | "starttls" | "tls") => ({
  host: server.host,
  port: server.smtpPort,
  security,
  policy: LOCAL,
  user: server.user,
  password: server.password,
});

test("SMTP: one refused recipient means nobody receives the message", () =>
  withFake({ refuse: "gone@customer.test" }, async (server) => {
    const to = ["ana@customer.test", "gone@customer.test", "bia@customer.test"];
    const err = await smtpSend(smtpOpts(server, "none"), { from: "lia@workshop.test", to }, "Subject: x\n\ny")
      .then(() => "sent")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SmtpError);
    expect([(err as SmtpError).kind, (err as SmtpError).message]).toEqual([
      "rejected",
      "The mail server refused gone@customer.test",
    ]);
    await Bun.sleep(50);
    expect(server.sent).toEqual([]);
  }));

test("SMTP: dotted and international addresses reach the server as they are", () =>
  withFake({}, async (server) => {
    const to = ["first.last+tag@mail.example.test", "josé.silva@exämple.test", "用户@例子.测试"];
    await smtpSend(smtpOpts(server, "none"), { from: "a@b.test", to }, "x");
    expect(server.sent[0]?.to).toEqual(to);
  }));

test("SMTP: a server without STARTTLS never sees the password when the account needs it", () =>
  withFake({}, async (server) => {
    const sending = smtpSend(smtpOpts(server, "starttls"), { from: "a@b.test", to: ["c@d.test"] }, "x");
    await expect(sending).rejects.toBeInstanceOf(SmtpError);
    expect(server.smtpLines.map((l) => l.split(" ")[0])).toEqual(["EHLO", "STARTTLS"]);
    expect(server.sent).toEqual([]);
  }));

test("SMTP: an account in plain text stays in plain text when the server offers STARTTLS", () =>
  withFake({ startTls: true }, async (server) => {
    await smtpSend(smtpOpts(server, "none"), { from: "a@b.test", to: ["c@d.test"] }, "x");
    expect(server.smtpLines).not.toContain("STARTTLS");
    expect(server.sent).toHaveLength(1);
  }));

test.each(["imap", "tls", "starttls"] as const)(
  "%s: connects to the IP that was checked, and the TLS handshake names the host",
  async (kind) => {
    const hello = Promise.withResolvers<string>();
    const server = createServer((socket) => {
      socket.on("error", () => {});
      if (kind === "starttls") socket.write("220 ready\r\n");
      socket.on("data", (d) => {
        const text = d.toString("latin1");
        if (text.startsWith("EHLO")) socket.write("250-fake\r\n250 STARTTLS\r\n");
        else if (text.startsWith("STARTTLS")) socket.write("220 go\r\n");
        else {
          hello.resolve(text);
          socket.destroy();
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    // The name points at the internal network from the second lookup on (DNS rebinding).
    const answers = [["93.184.216.34"], ["127.0.0.1"]];
    const resolve = async () => answers.shift() ?? [];
    const policy = { allowPrivate: false, allowPlaintext: false, resolve };
    const opts = { host: "mail.outside.test", port, policy, user: "u", password: "p", timeoutMs: 2_000 };
    const dialed: unknown[] = [];
    const connect = Socket.prototype.connect as (...args: unknown[]) => Socket;
    const spy = spyOn(Socket.prototype, "connect").mockImplementation(function (
      this: Socket,
      ...args: unknown[]
    ) {
      const [to] = args.flat() as [{ host?: string; socket?: Socket }];
      // With a `socket`, TLS starts over the connection that is already open.
      if (!to.socket) {
        dialed.push(to.host);
        to.host = "127.0.0.1";
      }
      return connect.apply(this, args);
    });
    const run =
      kind === "imap"
        ? ImapClient.open({ ...opts, secure: true })
        : smtpSend({ ...opts, security: kind }, { from: "a@b.test", to: ["c@d.test"] }, "x");
    await expect(run).rejects.toThrow();
    spy.mockRestore();
    server.close();
    expect([dialed, answers.length]).toEqual([["93.184.216.34"], 1]);
    const first = await hello.promise;
    expect([first.charCodeAt(0), first.includes("mail.outside.test")]).toEqual([0x16, true]);
  },
);

/** Extracts the DNS hostname from TLS ClientHello SNI extension (type 0x0000), or null if absent. */
function parseClientHelloSni(record: Buffer): string | null {
  if (record.length < 43 || record[0] !== 0x16 || record[5] !== 0x01) return null;
  let offset = 5 + 4 + 2 + 32; // record(5) + handshake(4) + legacy_version(2) + random(32)
  if (offset + 1 > record.length) return null;
  offset += 1 + (record[offset] ?? 0); // session_id
  if (offset + 2 > record.length) return null;
  offset += 2 + record.readUInt16BE(offset); // cipher_suites
  if (offset + 1 > record.length) return null;
  offset += 1 + (record[offset] ?? 0); // compression_methods
  if (offset + 2 > record.length) return null;
  const extsEnd = offset + 2 + record.readUInt16BE(offset);
  offset += 2;
  while (offset + 4 <= extsEnd && offset + 4 <= record.length) {
    const type = record.readUInt16BE(offset);
    const len = record.readUInt16BE(offset + 2);
    offset += 4;
    if (type === 0x0000) {
      if (offset + 2 > record.length) return null;
      const listLen = record.readUInt16BE(offset);
      let pos = offset + 2;
      const listEnd = Math.min(record.length, pos + listLen);
      while (pos + 3 <= listEnd) {
        const nameType = record[pos] ?? -1;
        const nameLen = record.readUInt16BE(pos + 1);
        pos += 3;
        if (nameType === 0x00 && pos + nameLen <= listEnd) {
          return record.subarray(pos, pos + nameLen).toString("ascii");
        }
        pos += nameLen;
      }
      return null;
    }
    offset += len;
  }
  return null;
}

test.each([
  ["imap", "127.0.0.1", "none"],
  ["imap", "127.0.0.1.", "none"],
  ["imap", "::1", "none"],
  ["imap", "[::1]", "none"],
  ["imap", "MAIL.example.", "mail.example"],
  ["tls", "127.0.0.1", "none"],
  ["tls", "127.0.0.1.", "none"],
  ["tls", "::1", "none"],
  ["tls", "[::1]", "none"],
  ["tls", "MAIL.example.", "mail.example"],
  ["starttls", "127.0.0.1", "none"],
  ["starttls", "127.0.0.1.", "none"],
  ["starttls", "::1", "none"],
  ["starttls", "[::1]", "none"],
  ["starttls", "MAIL.example.", "mail.example"],
] as const)("%s: ClientHello SNI for %s is %s (RFC 6066 §3)", async (kind, host, expected) => {
  const expectedSni = expected === "none" ? null : expected;
  const hello = Promise.withResolvers<Buffer>();
  const server = createServer((socket) => {
    socket.on("error", () => {});
    if (kind === "starttls") socket.write("220 ready\r\n");
    socket.on("data", (chunk) => {
      if (chunk[0] === 0x16) {
        hello.resolve(Buffer.from(chunk));
        socket.destroy();
        return;
      }
      const text = chunk.toString("latin1");
      if (text.startsWith("EHLO")) socket.write("250-fake\r\n250 STARTTLS\r\n");
      else if (text.startsWith("STARTTLS")) socket.write("220 go\r\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const isHostname = expectedSni !== null;
  const policy = isHostname
    ? { allowPrivate: false, allowPlaintext: false, resolve: async () => ["93.184.216.34"] }
    : {
        allowPrivate: false,
        allowPlaintext: false,
        resolve: async () => [],
      };
  const localPolicy = isHostname ? policy : LOCAL;
  const connect = Socket.prototype.connect as (...args: unknown[]) => Socket;
  const spy = spyOn(Socket.prototype, "connect").mockImplementation(function (
    this: Socket,
    ...args: unknown[]
  ) {
    const [to] = args.flat() as [{ host?: string; socket?: Socket }];
    if (!to.socket) to.host = "127.0.0.1";
    return connect.apply(this, args);
  });
  try {
    const opts = { host, port, policy: localPolicy, user: "u", password: "p", timeoutMs: 1_500 };
    const err =
      kind === "imap"
        ? await ImapClient.open({ ...opts, secure: true }).catch((e: unknown) => e)
        : await smtpSend(
            { ...opts, security: kind },
            { from: "a@b.test", to: ["c@d.test"] },
            "Subject: x\r\n\r\nhi",
          ).catch((e: unknown) => e);
    const record = await hello.promise;
    expect(record[0]).toBe(0x16);
    expect(parseClientHelloSni(record)).toBe(expectedSni);
    expect(ErrMsg(err)).not.toMatch(/ServerName|IP address|SNI/i);
  } finally {
    spy.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

const ErrMsg = (err: unknown) => String(err instanceof Error ? err.message : err);

describe("MIME: what postal-mime would accept and the sender check doesn't", () => {
  test.each([
    ["two From headers", "From: boss@client.test\r\nFrom: evil@bad.test"],
    ["a list", "From: boss@client.test, evil@bad.test"],
    ["an address before another one", "From: boss@client.test <evil@bad.test>"],
    ["a group", "From: team: boss@client.test, evil@bad.test;"],
  ])("%s has no sender", async (_name, from) => {
    const mail = await parseMail(`${from}\r\nSubject: x\r\n\r\nbody`);
    expect([mail.fromAddress, mail.text]).toEqual([null, "body"]);
  });

  test.each([
    ["iso-8859-1", "Or\xe7amento: n\xe3o", "Orçamento: não"],
    ["windows-1252", "\x93quoted\x94 \x80 10", "“quoted” € 10"],
    ["koi8-r", "\xf0\xd2\xc9\xd7\xc5\xd4", "Привет"],
    ["shift_jis", "\x93\xfa\x96\x7b", "日本"],
    ["iso-2022-jp", "\x1b$BF|K\\\x1b(B", "日本"],
    ["gb18030", "\xc4\xe3\xba\xc3", "你好"],
    ["utf8", "caf\xc3\xa9", "café"],
  ])("a %s part next to an attachment reads in its own charset", async (charset, bytes, expected) => {
    const raw = [
      "From: x@y.test",
      'Content-Type: multipart/mixed; boundary="b1"',
      "",
      "--b1",
      `Content-Type: text/plain; charset=${charset}`,
      "Content-Transfer-Encoding: 8bit",
      "",
      bytes,
      "--b1",
      "Content-Type: application/pdf",
      "Content-Disposition: attachment; filename*0*=UTF-8''..%2F..%2Frelat%C3%B3; filename*1*=rio.pdf",
      "",
      "x",
      "--b1--",
    ].join("\r\n");
    const mail = await parseMail(Buffer.from(raw, "latin1"));
    expect([mail.text, mail.attachments]).toEqual([expected, ["relatório.pdf"]]);
  });

  test("a message whose only body is an invitation reads as its text, and a calendar next to a text doesn't show", async () => {
    const ics = "Content-Type: text/calendar; method=REQUEST\r\n\r\nBEGIN:VCALENDAR\r\nSUMMARY:Café";
    const alone = await parseMail(`From: x@y.test\r\n${ics}`);
    expect([alone.text, alone.attachments]).toEqual(["BEGIN:VCALENDAR\nSUMMARY:Café", []]);
    const both = await parseMail(
      `From: x@y.test\r\nContent-Type: multipart/alternative; boundary=b\r\n\r\n--b\r\n\r\nCome\r\n--b\r\n${ics}\r\n--b--`,
    );
    expect([both.text, both.attachments]).toEqual(["Come", []]);
  });

  test.each([
    "Content-Type: message/rfc822; name=fwd.eml",
    "Content-Type: message/rfc822\r\nContent-Disposition: inline; filename=fwd.eml",
  ])("a forwarded message is an attachment: its text and files aren't the sender's (%j)", async (head) => {
    const forwarded =
      "Content-Type: multipart/mixed; boundary=n\r\n\r\n--n\r\n\r\nPay now\r\n--n\r\nContent-Disposition: attachment; filename=in.pdf\r\n\r\nx\r\n--n--";
    const mail = await parseMail(
      `From: x@y.test\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\n\r\nSee below\r\n--b\r\n${head}\r\n\r\n${forwarded}\r\n--b--`,
    );
    expect([mail.text, mail.attachments]).toEqual(["See below", ["fwd.eml"]]);
  });

  const mixed = (...parts: string[]) =>
    parseMail(
      `From: x@y.test\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n${parts.map((p) => `--b\r\n${p}\r\n`).join("")}--b--`,
    );

  test("the plain part is the text, and HTML only ever goes through htmlToText", async () => {
    const plain = "Content-Type: text/plain\r\n\r\nPlain summary";
    const html =
      'Content-Type: text/html\r\n\r\n<p>HTML summary</p><a href="https://example.test/terms">Terms</a>';
    expect((await mixed(plain, html)).text).toBe("Plain summary");
    expect((await mixed(html, plain)).text).toBe("Plain summary");
    expect((await mixed(html)).text).toBe("HTML summary\nTerms");
    expect((await mixed("Content-Type: text/plain\r\n\r\n", html)).text).toBe("HTML summary\nTerms");
  });

  test("a body that is another kind of text reads in its own charset", async () => {
    const csv =
      "Content-Type: text/csv; charset=iso-8859-1\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nCaf=E9";
    expect((await parseMail(csv)).text).toBe("Café");
  });

  test("a named invitation shown inline is the text; as an attachment, or next to a text, it is a file", async () => {
    const event = "BEGIN:VCALENDAR\nSUMMARY:Project review";
    const ics = (disposition: string) =>
      `Content-Type: text/calendar; method=REQUEST; name="invite.ics"\r\n${disposition}\r\n${event}`;
    const inline = ics('Content-Disposition: inline; filename="invite.ics"\r\n');
    const attached = ics('Content-Disposition: attachment; filename="invite.ics"\r\n');
    const read = async (mail: Promise<{ text: string; attachments: string[] }>) => {
      const { text, attachments } = await mail;
      return [text, attachments];
    };
    expect(await read(parseMail(inline))).toEqual([event, []]);
    expect(await read(parseMail(ics("")))).toEqual([event, []]);
    expect(await read(parseMail(attached))).toEqual(["", ["invite.ics"]]);
    expect(await read(mixed("\r\nCome", inline))).toEqual(["Come", ["invite.ics"]]);
    expect(await read(mixed(attached, inline))).toEqual([event, ["invite.ics"]]);
  });

  const vevent = "BEGIN:VCALENDAR\nBEGIN:VEVENT\nSUMMARY:Team review\nEND:VEVENT\nEND:VCALENDAR";
  const inlineFile = (type: string, name: string, body: string) =>
    `Content-Type: ${type}\r\nContent-Disposition: inline; filename="${name}"\r\n\r\n${body}`;
  const html = "Content-Type: text/html\r\n\r\n<p>Meeting summary</p>";
  const plain = "Content-Type: text/plain\r\n\r\nMeeting summary";
  const calendar = `Content-Type: text/calendar\r\n\r\n${vevent}`;
  const agendaTxt = inlineFile("text/plain", "agenda.txt", "Agenda items");
  const agendaHtml = inlineFile("text/html", "agenda.html", "<p>Agenda items</p>");
  const emptyCsv = inlineFile("text/csv", "empty.csv", "");
  test.each<[string, string[], string, string[]]>([
    ["agenda.txt after HTML", [html, agendaTxt], "Meeting summary", ["agenda.txt"]],
    ["agenda.txt before HTML", [agendaTxt, html], "Meeting summary", ["agenda.txt"]],
    ["agenda.html after plain", [plain, agendaHtml], "Meeting summary", ["agenda.html"]],
    ["agenda.html before plain", [agendaHtml, plain], "Meeting summary", ["agenda.html"]],
    ["agenda.txt before an invitation", [agendaTxt, calendar], vevent, ["agenda.txt"]],
    ["an invitation before HTML", [calendar, html], "Meeting summary", []],
    ["an empty file before an invitation", [emptyCsv, calendar], vevent, ["empty.csv"]],
    ["only files", [agendaHtml, emptyCsv, agendaTxt], "Agenda items", ["agenda.html", "empty.csv"]],
    ["only an empty file", [emptyCsv], "", ["empty.csv"]],
  ])(
    "a named text shown inline is a file unless it is the only text: %s",
    async (_name, parts, text, files) => {
      const mail = await mixed(...parts);
      expect([mail.text, mail.attachments]).toEqual([text, files]);
    },
  );

  test("a body line that looks like a header stays as it was written", async () => {
    const line = "Content-Type: C:\\docs\\file.txt";
    expect((await parseMail(`From: x@y.test\r\n\r\n${line}`)).text).toBe(line);
    const file =
      'Content-Type: text/x-log\r\nContent-Disposition: attachment; filename="C:\\docs\\a.log"\r\n\r\nx';
    const both = await mixed(`\r\n${line}`, file);
    expect([both.text, both.attachments]).toEqual([line, ["a.log"]]);
  });

  test("a hostile header of 256 KB reads in linear time", async () => {
    const started = performance.now();
    for (const unit of ['"\\', "\\", "\r\n ", ';a="'])
      await parseMail(`Content-Type: ${unit.repeat(262_144 / unit.length)}\r\n\r\nx`);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("a message past the parser's limits still has its headers and doesn't throw", async () => {
    const parts = "--b\r\n\r\n".repeat(12_000);
    const mail = await parseMail(
      `From: x@y.test\r\nSubject: many\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n${parts}`,
    );
    expect([mail.fromAddress, mail.subject, mail.text, mail.attachments]).toEqual([
      "x@y.test",
      "many",
      "",
      [],
    ]);
  });
});

test.each([true, false])("IMAP fallback preserves other deleted messages (UIDPLUS=%s)", async (uidPlus) => {
  const local = await startFakeMail({ move: false, uidPlus });
  const client = await ImapClient.open({ ...imapOpts(), port: local.imapPort });
  try {
    local.deliver("INBOX", "one");
    local.deliver("INBOX", "two");
    await client.open("INBOX", false);
    await client.addFlag(2, "\\Deleted");
    if (uidPlus) await client.move(1, "Archive");
    else await expect(client.move(1, "Archive")).rejects.toBeInstanceOf(ImapError);
    expect(local.folders.get("INBOX")?.messages.map((m) => m.uid)).toEqual(uidPlus ? [2] : [1, 2]);
    expect(local.folders.get("Archive")?.messages.length).toBe(uidPlus ? 1 : 0);
    const commands = local.imapLines.map((l) => l.split(" ").slice(1).join(" "));
    expect(commands.filter((c) => /MOVE|COPY|EXPUNGE/.test(c))).toEqual(
      uidPlus ? ["UID COPY 1 Archive", "UID EXPUNGE 1"] : [],
    );
  } finally {
    await client.close();
    local.stop();
  }
});

test("IMAP: a move never expunges the folder, even when the server stops announcing UIDPLUS halfway", () =>
  withFake({ move: false, uidPlus: true, losesUidPlus: true }, async (server) => {
    const client = await ImapClient.open({ ...imapOpts(), port: server.imapPort });
    server.deliver("INBOX", "one");
    server.deliver("INBOX", "two");
    await client.open("INBOX", false);
    await client.addFlag(2, "\\Deleted");
    await expect(client.move(1, "Archive")).rejects.toBeInstanceOf(ImapError);
    await client.close();
    expect(server.folders.get("INBOX")?.messages.map((m) => m.uid)).toEqual([1, 2]);
    expect(server.imapLines.filter((l) => l.includes("EXPUNGE")).map((l) => l.replace(/^\S+ /, ""))).toEqual([
      "UID EXPUNGE 1",
    ]);
  }));

test.each([
  ["IMAP4rev2", {}, ["UID MOVE 1 Archive"]],
  // Both versions: the session is in rev1 until an ENABLE, and MOVE is refused there.
  [
    "IMAP4rev1 IMAP4rev2 ENABLE UIDPLUS",
    { move: false, uidPlus: true },
    ["UID COPY 1 Archive", "UID EXPUNGE 1"],
  ],
])("IMAP: a server that announces %s without MOVE still moves", (capabilities, options, expected) =>
  withFake({ capabilities, ...options }, async (server) => {
    const client = await ImapClient.open({ ...imapOpts(), port: server.imapPort });
    server.deliver("INBOX", "one");
    server.deliver("INBOX", "two");
    await client.open("INBOX", false);
    await client.addFlag(2, "\\Deleted");
    await client.move(1, "Archive");
    await client.close();
    expect(server.folders.get("Archive")?.messages).toHaveLength(1);
    expect(server.folders.get("INBOX")?.messages.map((m) => m.uid)).toEqual([2]);
    const commands = server.imapLines.map((l) => l.replace(/^\S+ /, ""));
    expect(commands.filter((c) => /MOVE|COPY|EXPUNGE/.test(c))).toEqual(expected);
  }),
);

test.each([true, false])("mail response timeout closes the socket (IMAP=%s)", async (imap) => {
  let peer: Socket | undefined;
  let forced = false;
  const server = createServer((socket) => {
    peer = socket;
    socket.resume();
    if (imap) socket.write("* OK ready\r\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no address");
  const opts = { host: "127.0.0.1", port: addr.port, user: "u", password: "p", timeoutMs: 20, policy: LOCAL };
  const timer = setTimeout(() => {
    forced = true;
    peer?.destroy();
  }, 500);
  try {
    if (imap) {
      await expect(ImapClient.open({ ...opts, secure: false })).rejects.toThrow("did not answer in time");
    } else
      await expect(
        smtpSend({ ...opts, security: "none" }, { from: "a@b.c", to: ["d@e.f"] }, "x"),
      ).rejects.toThrow();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(forced).toBe(false);
  } finally {
    clearTimeout(timer);
    peer?.destroy();
    server.close();
  }
});

test("addresses: one per mailbox, never from a display name or comment, a quoted local part kept", async () => {
  expect(addresses('"ana@ok.test" <eve@bad.test>')).toEqual(["eve@bad.test"]);
  expect(addresses("ana@ok.test <eve@bad.test>")).toEqual(["eve@bad.test"]);
  expect(addresses('"x <a@ok.test>" <eve@bad.test>')).toEqual(["eve@bad.test"]);
  expect(addresses("(a@ok.test) eve@bad.test")).toEqual(["eve@bad.test"]);
  expect(addresses('"Doe, John" <j@x.test>, Ana Client <Ana@Client.test>')).toEqual([
    "j@x.test",
    "ana@client.test",
  ]);
  expect(addresses('Ana <"ana"@client.test>')).toEqual(['"ana"@client.test']);
  expect(addresses("undisclosed-recipients:;")).toEqual([]);
  // The sender's address is read before the encoded words are decoded.
  const encoded = `=?UTF-8?B?${Buffer.from("ana@ok.test, <ana@ok.test>").toString("base64")}?=`;
  const mail = await parseMail(
    `From: ${encoded} <eve@bad.test>\r\nTo: Ana <"ana"@client.test>\r\nSubject: x\r\n\r\nbody`,
  );
  expect([mail.fromAddress, mail.to]).toEqual(["eve@bad.test", ['"ana"@client.test']]);
  expect(mail.from).toContain("ana@ok.test");
});

test("allowedBy compares the whole domain, after the last @", () => {
  expect(allowedBy(["@ok.test"], "ana@ok.test")).toBe(true);
  expect(allowedBy(["@ok.test"], '"x@ok.test"@bad.test')).toBe(false);
  expect(allowedBy(["@ok.test"], "ana@sub.ok.test")).toBe(false);
  expect(allowedBy(["ana@ok.test"], "ANA@ok.test")).toBe(true);
  expect(allowedBy(["@ok.test"], "no-domain")).toBe(false);
});
