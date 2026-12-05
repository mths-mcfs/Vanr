// The Drive's extraction without a server: text per page of PDF, Office, OpenDocument, EPUB and HTML, and the limits
// against a hostile file (zip bomb, a zip with thousands of entries, a document that repeats itself, the Worker's
// deadline).
import { describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, UnzipInflate, zipSync } from "fflate";
import sharp from "sharp";
import { extractInWorker } from "../src/drive-extract";
import {
  DEFAULT_LIMITS,
  extractPages,
  extractPreparedZipDocument,
  prepareZipArchive,
  readZip,
} from "../src/drive-extract-core";
import { makeDocx, makeEpub, makeOdt, makePdf, makePptx, makeXlsx, makeZip } from "./files";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const ODT = "application/vnd.oasis.opendocument.text";
const EPUB = "application/epub+zip";
const utf8 = (s: string) => new TextEncoder().encode(s);

describe("extraction by type", () => {
  test("PDF: one page of text per page", async () => {
    const pages = await extractPages(makePdf(["Lease agreement", "Termination penalty"]), "application/pdf");
    expect(pages).toEqual([
      { page: 1, markdown: "Lease agreement" },
      { page: 2, markdown: "Termination penalty" },
    ]);
  });

  test("Word: paragraphs and headings become markdown; XML entities go back to text", async () => {
    const pages = await extractPages(
      makeDocx([{ text: "Proposal", style: "Heading1" }, { text: "Deadline &amp; price" }]),
      DOCX,
    );
    expect(pages).toEqual([{ page: 1, markdown: "# Proposal\n\nDeadline & price" }]);
  });

  test("PowerPoint: one slide per page, in the order of the presentation", async () => {
    const slides = Array.from({ length: 11 }, (_, i) => [`File ${i + 1}`]);
    const pages = await extractPages(makePptx(slides, [11, 2, 10, 1]), PPTX);
    expect(pages).toEqual([
      { page: 1, markdown: "## File 11" },
      { page: 2, markdown: "## File 2" },
      { page: 3, markdown: "## File 10" },
      { page: 4, markdown: "## File 1" },
    ]);
  });

  test("PowerPoint: the order is found whatever the prefix and the quotes; without it, the pages keep theirs", async () => {
    const parts = Object.fromEntries(readZip(makePptx([["One"], ["Two"]], [2, 1]), () => true));
    const rewritten = (name: string, change: (xml: string) => string) =>
      zipSync({ ...parts, [name]: strToU8(change(new TextDecoder().decode(parts[name]))) });
    const read = async (deck: Uint8Array) =>
      (await extractPages(deck, PPTX)).map((p) => [p.page, p.markdown]);
    const requoted = rewritten("ppt/presentation.xml", (xml) =>
      xml.replaceAll("r:id=", "rel:id = ").replaceAll("xmlns:r=", "xmlns:rel=").replaceAll('"', "'"),
    );
    expect(await read(requoted)).toEqual([
      [1, "## Two"],
      [2, "## One"],
    ]);
    const renamed: Record<string, Uint8Array> = {
      ...parts,
      "ppt/slides/first.xml": parts["ppt/slides/slide2.xml"] as Uint8Array,
    };
    const rels = "ppt/_rels/presentation.xml.rels";
    renamed[rels] = strToU8(new TextDecoder().decode(parts[rels]).replace("slide2.xml", "first.xml"));
    expect(new Set((await read(zipSync(renamed))).map(([page]) => page)).size).toBe(2);
  });

  test("Excel: one sheet per page with the name and the cells (shared text and number)", async () => {
    const pages = await extractPages(
      makeXlsx([
        {
          name: "Sales",
          rows: [
            ["Car", "Price"],
            ["Beetle", 50000],
          ],
        },
        { name: "Costs", rows: [["Rent", 3000]] },
      ]),
      XLSX,
    );
    expect(pages).toEqual([
      { page: 1, markdown: "## Sales\n\n| Car | Price |\n| --- | --- |\n| Beetle | 50000 |" },
      { page: 2, markdown: "## Costs\n\n| Rent | 3000 |\n| --- | --- |" },
    ]);
  });

  test("OpenDocument text and EPUB have no pages of their own: all the text is page 1", async () => {
    expect(await extractPages(makeOdt("Contract", ["Deadline &amp; price"]), ODT)).toEqual([
      { page: 1, markdown: "# Contract\n\nDeadline & price" },
    ]);
    expect(await extractPages(makeEpub(["Once upon", "The end"]), EPUB)).toEqual([
      { page: 1, markdown: "# Chapter 1\n\nOnce upon\n\n# Chapter 2\n\nThe end" },
    ]);
  });

  test("EPUB: a chapter whose file has no extension is read too", async () => {
    const files = [...readZip(makeEpub(["Once upon"]), () => true)].map(([name, bytes]) => {
      if (name === "c0.xhtml") return ["text/chapter", bytes] as const;
      const xml = new TextDecoder().decode(bytes).replace("c0.xhtml", "text/chapter");
      return [name, strToU8(xml)] as const;
    });
    expect(await extractPages(zipSync(Object.fromEntries(files)), EPUB)).toEqual([
      { page: 1, markdown: "# Chapter 1\n\nOnce upon" },
    ]);
  });

  test("HTML: the content as markdown, with its title and without navigation, scripts or inline images", async () => {
    const page = `<!doctype html><html><head><title>Price guide</title><style>.x{color:red}</style></head><body>
      <nav><a href="/">Home</a></nav><main><h1>Price guide</h1><p>The contract costs <b>500</b> a month.</p>
      <img src="data:image/png;base64,${"A".repeat(2000)}" width="600" height="400"><ul><li>one</li><li>two</li></ul></main>
      <footer>Copyright 2026</footer><script>evil()</script></body></html>`;
    expect(await extractPages(utf8(page), "text/html")).toEqual([
      { page: 1, markdown: "# Price guide\n\nThe contract costs **500** a month.\n\n- one\n- two" },
    ]);
    expect(await extractPages(utf8("<p>Only a fragment</p>"), "text/html")).toEqual([
      { page: 1, markdown: "Only a fragment" },
    ]);
    expect(await extractPages(utf8("<!doctype html><script>evil()</script>"), "text/html")).toEqual([]);
  });

  test("HTML: nothing it points at is fetched", async () => {
    let hits = 0;
    const outside = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(String(++hits)) });
    try {
      const at = outside.url.href;
      const page = `<html><head><link rel="stylesheet" href="${at}x.css"><meta property="og:url" content="https://www.youtube.com/watch?v=abcdefghijk">
        <script src="${at}x.js"></script></head><body><img src="${at}p.png"><iframe src="${at}f"></iframe><p>Body</p></body></html>`;
      expect((await extractInWorker(utf8(page), "text/html"))[0]?.markdown).toContain("Body");
      expect(hits).toBe(0);
    } finally {
      await outside.stop(true);
    }
  });

  test("plain text and a type without text", async () => {
    expect(await extractPages(new TextEncoder().encode("hi"), "text/plain")).toEqual([
      { page: 1, markdown: "hi" },
    ]);
    expect(await extractPages(new Uint8Array([1, 2, 3]), "video/mp4")).toEqual([]);
  });
});

describe("hostile file", () => {
  test("zip bomb: 30 MB of XML in 30 KB stops at the 20 MB limit per entry, counting what comes out", async () => {
    const bomb = zipSync({ "word/document.xml": strToU8("a".repeat(30 * 1024 * 1024)) }, { level: 9 });
    expect(bomb.length).toBeLessThan(200_000);
    const t0 = performance.now();
    await expect(extractPages(bomb, DOCX)).rejects.toThrow("beyond the limit");
    expect(performance.now() - t0).toBeLessThan(5000);
  });

  test("zip bomb: no zip document over the limits reaches Xberg", async () => {
    const bomb = zipSync({ "content.xml": strToU8("a".repeat(30 * 1024 * 1024)) });
    const ods = "application/vnd.oasis.opendocument.spreadsheet";
    const odp = "application/vnd.oasis.opendocument.presentation";
    const spawn = spyOn(Bun, "spawn");
    try {
      for (const type of [DOCX, XLSX, PPTX, ODT, ods, odp, EPUB])
        await expect(extractPages(bomb, type)).rejects.toThrow("beyond the limit");
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      spawn.mockRestore();
    }
  });

  test("a document hidden behind the central directory: Xberg only gets the parts that were measured", async () => {
    // Read from the start, the zip is one stored file; its central directory points inside that file, at entries
    // the limits never saw inflate.
    const inner = makeDocx([{ text: "Never measured" }]);
    const outer = zipSync({ "word/a.xml": inner }, { level: 0 });
    const start = 30 + "word/a.xml".length;
    const directoryAt = new DataView(inner.buffer, inner.byteOffset).getUint32(inner.length - 6, true);
    const directory = inner.slice(directoryAt);
    const view = new DataView(directory.buffer);
    for (let at = 0; view.getUint32(at, true) === 0x02014b50; at += 46 + view.getUint16(at + 28, true))
      view.setUint32(at + 42, view.getUint32(at + 42, true) + start, true);
    view.setUint32(directory.length - 6, start + inner.length, true);
    const bomb = Buffer.concat([outer.subarray(0, start + inner.length), directory]);
    expect([...readZip(bomb, () => true).keys()]).toEqual(["word/a.xml"]);
    const outcome = await extractPages(new Uint8Array(bomb), DOCX).catch(() => "refused");
    expect(JSON.stringify(outcome)).not.toContain("Never measured");
  });

  test("a presentation with a video over the limit still gives its text: media is never inflated", async () => {
    const parts = Object.fromEntries(readZip(makePptx([["Opening"]]), () => true));
    const deck = zipSync({ ...parts, "ppt/media/video.mp4": new Uint8Array(25 * 1024 * 1024) });
    expect(await extractPages(deck, PPTX)).toEqual([{ page: 1, markdown: "## Opening" }]);
  });

  test("a small document that cites the same part thousands of times ends in an error, not in memory", async () => {
    // 2 KB of zip, 5 GB of text: the repeated link isn't covered by Xberg's own limits.
    const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    const link = '<w:hyperlink r:id="rId1"><w:r><w:t>x</w:t></w:r></w:hyperlink>';
    const docx = makeZip({
      "[Content_Types].xml": "<Types/>",
      "word/document.xml": `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${rel}"><w:body><w:p>${link.repeat(5000)}</w:p></w:body></w:document>`,
      "word/_rels/document.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/hyperlink" TargetMode="External" Target="http://a/${"A".repeat(1_000_000)}"/></Relationships>`,
    });
    expect(docx.length).toBeLessThan(5000);
    const before = process.memoryUsage.rss();
    await expect(extractInWorker(docx, DOCX)).rejects.toThrow("too much memory or time");
    expect(process.memoryUsage.rss() - before).toBeLessThan(200 * 1024 * 1024);
  }, 20_000);

  test("Xberg neither reads images nor leaves what it read on the disk", async () => {
    const home = await mkdtemp(join(tmpdir(), "vanr-xberg-"));
    try {
      const native = async (type: string, bytes: Uint8Array) => {
        const child = Bun.spawn(
          [
            process.execPath,
            join(import.meta.dir, "../src/extract-native.ts"),
            type,
            JSON.stringify(DEFAULT_LIMITS),
          ],
          { env: { HOME: home }, stdin: bytes, stdout: "pipe" },
        );
        return JSON.parse(await new Response(child.stdout).text());
      };
      const text = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="200"><rect width="900" height="200" fill="white"/><text x="30" y="120" font-size="60" font-family="sans-serif">PAYROLL SECRET 4271</text></svg>`;
      const png = new Uint8Array(await sharp(Buffer.from(text)).png().toBuffer());
      expect(await native("image/png", png)).toEqual({ pages: [] });
      expect(await native(ODT, makeOdt("Payroll", ["Secret"]))).toEqual({
        pages: [{ page: 1, markdown: "# Payroll\n\nSecret" }],
      });
      expect((await readdir(home)).filter((name) => name !== ".bun")).toEqual([]);
    } finally {
      await rm(home, { recursive: true });
    }
  });

  test("zip bomb with a size that lies in the header: the limit counts the uncompressed bytes", () => {
    const zip = zipSync({ "word/document.xml": strToU8("b".repeat(3 * 1024 * 1024)) }, { level: 9 });
    // The uncompressed size in the local header (offset 22) and in the central directory becomes 10 bytes.
    const view = new DataView(zip.buffer);
    view.setUint32(22, 10, true);
    const cd = zip.length - 22 - 46 - "word/document.xml".length;
    view.setUint32(cd + 24, 10, true);
    expect(() => readZip(zip, () => true, { ...DEFAULT_LIMITS, entryBytes: 1024 * 1024 })).toThrow(
      "beyond the limit",
    );
  });

  test("a zip with too many entries is rejected", () => {
    const files: Record<string, Uint8Array> = {};
    for (let i = 0; i < 30; i++) files[`x/${i}.xml`] = strToU8("x");
    expect(() => readZip(zipSync(files), () => false, { ...DEFAULT_LIMITS, entries: 20 })).toThrow(
      "too many",
    );
  });

  test("XML without the closing tag doesn't hang the reading: 400 thousand `<w:p >` (4 KB of zip)", async () => {
    const open = (tag: string) => `<${tag} `.repeat(400_000);
    const cases: [string, Record<string, string>][] = [
      [DOCX, { "word/document.xml": `<w:document><w:body>${open("w:p")}<w:p><w:t>end</w:t></w:body>` }],
      [PPTX, { "ppt/slides/slide1.xml": `<p:sld>${open("a:p")}${open("a:t")}</p:sld>` }],
      [
        XLSX,
        {
          "xl/sharedStrings.xml": `<sst>${"<si>".repeat(400_000)}</sst>`,
          "xl/workbook.xml": `<workbook>${open("sheet")}</workbook>`,
          "xl/worksheets/sheet1.xml": `<worksheet><row>${open("c")}</row></worksheet>`,
        },
      ],
    ];
    for (const [type, files] of cases) {
      const zip = zipSync(
        Object.fromEntries(
          Object.entries({ "[Content_Types].xml": "<Types/>", ...files }).map(([k, v]) => [k, strToU8(v)]),
        ),
        { level: 9 },
      );
      const t = performance.now();
      await extractPages(zip, type).catch(() => {});
      expect(performance.now() - t).toBeLessThan(5000);
    }
  });

  test("the text cap cuts the total across the pages", async () => {
    const pages = await extractPages(makePdf(["aaaa bbbb", "cccc dddd"]), "application/pdf", {
      ...DEFAULT_LIMITS,
      textChars: 12,
    });
    expect(pages.map((p) => p.markdown).join("|")).toBe("aaaa bbbb|ccc");
  });

  test("Worker: extracts off the thread and, past the deadline, terminates and fails", async () => {
    const pdf = makePdf(["Hello from the worker"]);
    expect(await extractInWorker(pdf.slice(), "application/pdf")).toEqual([
      { page: 1, markdown: "Hello from the worker" },
    ]);
    await expect(extractInWorker(pdf.slice(), "application/pdf", 1)).rejects.toThrow("timed out");
    await expect(extractInWorker(new TextEncoder().encode("%PDF-junk"), "application/pdf")).rejects.toThrow();
  });
});

test("past the deadline, the process that was reading the document ends with the Worker", async () => {
  const running = () =>
    Bun.spawnSync(["pgrep", "-P", String(process.pid), "-f", "extract-native"])
      .stdout.toString()
      .split("\n")
      .filter(Boolean).length;
  // 2 KB that keep Xberg busy for many seconds: the same chapter, thousands of times.
  const slow = makeEpub(["A".repeat(1_000_000)], Array(5000).fill(0));
  const reading = extractInWorker(slow, EPUB, 3000).catch((err: Error) => err.message);
  let seen = 0;
  for (let i = 0; i < 250 && seen === 0; i++) {
    await Bun.sleep(10);
    seen = running();
  }
  expect(seen).toBe(1);
  expect(await reading).toBe("extraction timed out");
  for (let i = 0; i < 50 && running() > 0; i++) await Bun.sleep(20);
  expect(running()).toBe(0);
}, 15_000);

// Limits of the origin that had no test of their own.
describe("hostile file: limits without a test in the origin", () => {
  test("the zip's total cap: entries each under the per-entry limit stop at the total", () => {
    const zip = zipSync({ "a.xml": strToU8("a".repeat(600_000)), "b.xml": strToU8("b".repeat(600_000)) });
    expect(() =>
      readZip(zip, () => true, { ...DEFAULT_LIMITS, entryBytes: 1_000_000, zipBytes: 1_000_000 }),
    ).toThrow("beyond the limit");
  });

  test("a zip inside the zip is not opened: only the document's own entries are read", async () => {
    const inner = zipSync({ "word/document.xml": strToU8("c".repeat(30 * 1024 * 1024)) }, { level: 9 });
    const docx = zipSync({
      "[Content_Types].xml": strToU8("<Types/>"),
      "word/document.xml": strToU8(
        '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>Outer text</w:t></w:r></w:p></w:body></w:document>',
      ),
      "word/embeddings/inner.zip": inner,
    });
    expect(await extractPages(docx, DOCX)).toEqual([{ page: 1, markdown: "Outer text" }]);
  });

  test("a malformed PDF fails with an error; a .docx that is not a zip gives no text, without hanging", async () => {
    await expect(
      extractPages(new TextEncoder().encode("%PDF-1.4 no objects"), "application/pdf"),
    ).rejects.toThrow();
    expect(await extractPages(new TextEncoder().encode("PK not really a zip"), DOCX)).toEqual([]);
  });
});

test("XLSX: the empty cells between distant values aren't written, and the values keep their column", async () => {
  const gap = Array.from({ length: 498 }, () => []);
  const last = [...Array(25).fill(""), "YearEnd"];
  const [page] = await extractPages(
    makeXlsx([{ name: "Sparse", rows: [["Item"], ["Pen", "", "3"], ["a|"], ...gap.slice(1), last] }]),
    XLSX,
  );
  const lines = page?.markdown.split("\n") ?? [];
  expect(lines.slice(4)).toEqual(["| Pen |  | 3 |", "| a\\| |", `|${"|".repeat(25)} YearEnd |`]);
  expect(page?.markdown.length).toBeLessThan(500);
});

test("XLSX: a wide sparse sheet costs about a character for each empty cell before a value", async () => {
  // BFX is the column 1532.
  const far = [...Array(1531).fill(""), "YearEnd"];
  const read = async (rows: string[][]) =>
    (await extractPages(makeXlsx([{ name: "Wide", rows }]), XLSX))[0]?.markdown;
  const bars = "|".repeat(1532);
  expect(await read([["Item"], far])).toBe(`## Wide\n\n| Item |\n|-|\n${bars} YearEnd |`);
  expect(await read([["Item", "Price"], [], ["Pen", "3"], far])).toBe(
    `## Wide\n\n| Item | Price |\n|-|-|\n| Pen | 3 |\n${bars} YearEnd |`,
  );
  expect(await read([["Item", ...far.slice(1)], ["Pen"]])).toBe(
    `## Wide\n\n| Item ${bars.slice(1)} YearEnd |\n|${"-|".repeat(1532)}\n| Pen |`,
  );
});

test("XLSX: a cell in the last corner of the sheet doesn't allocate the gap before it", async () => {
  const bytes = makeXlsx([{ name: "First", rows: [["Start"]] }]);
  const parts = Object.fromEntries(readZip(bytes, () => true));
  const name = "xl/worksheets/sheet1.xml";
  const corner = '<row r="1048576"><c r="XFD1048576"><v>2</v></c></row></sheetData>';
  parts[name] = strToU8(new TextDecoder().decode(parts[name]).replace("</sheetData>", corner));
  const pages = await extractInWorker(zipSync(parts), XLSX);
  expect(pages).toEqual([{ page: 1, markdown: "## First\n\n| Start |\n| --- |" }]);
});

test("ZIP limits stop incremental inflation before a whole compressed entry expands", () => {
  let largest = 0;
  const push = UnzipInflate.prototype.push;
  const spy = spyOn(UnzipInflate.prototype, "push").mockImplementation(function (
    this: UnzipInflate,
    chunk,
    final,
  ) {
    const ondata = this.ondata;
    this.ondata = (err, data, done) => {
      if (data) largest = Math.max(largest, data.length);
      ondata(err, data, done);
    };
    push.call(this, chunk, final);
    this.ondata = ondata;
  });
  try {
    const bytes = zipSync({ "word/document.xml": new Uint8Array(1024 * 1024).fill(65) });
    expect(() => readZip(bytes, () => true, { ...DEFAULT_LIMITS, entryBytes: 1024, zipBytes: 1024 })).toThrow(
      "zip expands beyond the limit",
    );
    expect(largest).toBeLessThan(16 * 1024);
  } finally {
    spy.mockRestore();
  }
});

describe("native extractor stdout cap and child lifecycle", () => {
  test("stdout exceeding stdoutBytes aborts extraction, kills and reaps the child, and clears onChild", async () => {
    const docx = makeDocx([{ text: "A".repeat(2048) }]);
    const events: (number | null)[] = [];
    await expect(
      extractPages(docx, DOCX, { ...DEFAULT_LIMITS, stdoutBytes: 64 }, (pid) => events.push(pid)),
    ).rejects.toThrow("exceeds the size limit");
    expect(events.length).toBe(2);
    expect(typeof events[0]).toBe("number");
    expect(events[1]).toBeNull();
    const running = Bun.spawnSync(["pgrep", "-P", String(process.pid), "-f", "extract-native"])
      .stdout.toString()
      .split("\n")
      .filter(Boolean);
    expect(running).toEqual([]);
  });

  test("stdout read error kills and reaps the child and reports null to onChild", async () => {
    let killed = false;
    let reaped = false;
    const events: (number | null)[] = [];
    const spawn = spyOn(Bun, "spawn").mockImplementation((() => ({
      pid: 987654,
      stdout: new ReadableStream<Uint8Array>({
        pull() {
          throw new Error("broken pipe");
        },
      }),
      kill() {
        killed = true;
      },
      exited: Promise.resolve().then(() => {
        reaped = true;
        return 137;
      }),
    })) as unknown as typeof Bun.spawn);
    try {
      await expect(
        extractPages(makeDocx([{ text: "hello" }]), DOCX, DEFAULT_LIMITS, (pid) => events.push(pid)),
      ).rejects.toThrow("broken pipe");
      expect(killed).toBe(true);
      expect(reaped).toBe(true);
      expect(events).toEqual([987654, null]);
    } finally {
      spawn.mockRestore();
    }
  });

  test("timeout kills and reaps the native child (neither live process nor zombie remains)", async () => {
    const slow = makeEpub(["A".repeat(1_000_000)], Array(5000).fill(0));
    const prepared = prepareZipArchive(slow, DEFAULT_LIMITS);
    if (!prepared) throw new Error("expected prepared archive");
    const origSpawn = Bun.spawn;
    const pids: number[] = [];
    const spawn = spyOn(Bun, "spawn").mockImplementation(((...args: Parameters<typeof Bun.spawn>) => {
      const proc = origSpawn(...args);
      pids.push(proc.pid);
      return proc;
    }) as typeof Bun.spawn);
    try {
      // Running-child timeout through full split-phase extractInWorker (200 ms) plus tight spawn-window
      // timeout (5 ms) directly on Phase B.
      await expect(extractInWorker(slow.slice(), EPUB, 200)).rejects.toThrow("extraction timed out");
      await expect(
        extractPreparedZipDocument(prepared.stdin, EPUB, DEFAULT_LIMITS, prepared.slideOrder, 5),
      ).rejects.toThrow("extraction timed out");
      expect(pids.length).toBeGreaterThanOrEqual(2);
      // Immediately after rejection, every spawned child is already dead AND reaped (no /proc/<pid> zombie).
      for (const pid of pids) {
        expect(existsSync(`/proc/${pid}`)).toBe(false);
      }
      const running = Bun.spawnSync(["pgrep", "-P", String(process.pid), "-f", "extract-native"])
        .stdout.toString()
        .split("\n")
        .filter(Boolean);
      expect(running).toEqual([]);
    } finally {
      spawn.mockRestore();
    }
  }, 15_000);

  test("split-phase zip extraction runs archive prep in the Worker and spawns native extractor on the main supervisor", async () => {
    const docx = makeDocx([{ text: "Split phase verification" }]);
    const origSpawn = Bun.spawn;
    let mainInflateCalls = 0;
    let mainSpawnCalls = 0;
    const origPush = UnzipInflate.prototype.push;
    const inflateSpy = spyOn(UnzipInflate.prototype, "push").mockImplementation(function (
      this: UnzipInflate,
      chunk,
      final,
    ) {
      mainInflateCalls++;
      return origPush.call(this, chunk, final);
    });
    const spawnSpy = spyOn(Bun, "spawn").mockImplementation(((...args: Parameters<typeof Bun.spawn>) => {
      mainSpawnCalls++;
      return origSpawn(...args);
    }) as typeof Bun.spawn);
    try {
      const pages = await extractInWorker(docx.slice(), DOCX);
      expect(pages).toEqual([{ page: 1, markdown: "Split phase verification" }]);
      // Phase A ran in the Worker, so the main thread performed zero zip inflation.
      expect(mainInflateCalls).toBe(0);
      // Phase B ran under the main supervisor, so main-thread Bun.spawn observed the native child.
      expect(mainSpawnCalls).toBe(1);
    } finally {
      inflateSpy.mockRestore();
      spawnSpy.mockRestore();
    }
  });

  test("multi-slide PPTX reorders slides in Worker Phase A with zero XML parsing on the main thread", async () => {
    const slides = Array.from({ length: 11 }, (_, i) => [`File ${i + 1}`]);
    const pptx = makePptx(slides, [11, 2, 10, 1]);

    // Phase A returns only the clean archive and a bounded integer slideOrder array (no raw XML strings).
    const preparedPptx = prepareZipArchive(pptx, DEFAULT_LIMITS);
    expect(preparedPptx).not.toBeNull();
    expect(preparedPptx?.slideOrder).toEqual([11, 2, 10, 1]);
    expect(Object.keys(preparedPptx ?? {}).sort()).toEqual(["slideOrder", "stdin"]);

    const preparedDocx = prepareZipArchive(makeDocx([{ text: "No slides" }]), DEFAULT_LIMITS);
    expect(preparedDocx?.slideOrder).toBeNull();

    // End-to-end Worker extraction reorders slides properly with zero main-thread inflation or XML matching.
    let mainInflateCalls = 0;
    let mainXmlMatchCalls = 0;
    const origPush = UnzipInflate.prototype.push;
    const origMatch = String.prototype.match;
    const inflateSpy = spyOn(UnzipInflate.prototype, "push").mockImplementation(function (
      this: UnzipInflate,
      chunk,
      final,
    ) {
      mainInflateCalls++;
      return origPush.call(this, chunk, final);
    });
    const matchSpy = spyOn(String.prototype, "match").mockImplementation(function (
      this: string,
      matcher: string | RegExp | { [Symbol.match](s: string): RegExpMatchArray | null },
    ) {
      if (this.includes("sldId") || this.includes("Relationship")) mainXmlMatchCalls++;
      return origMatch.call(this, matcher as RegExp);
    } as typeof String.prototype.match);
    try {
      const pages = await extractInWorker(pptx.slice(), PPTX);
      expect(pages).toEqual([
        { page: 1, markdown: "## File 11" },
        { page: 2, markdown: "## File 2" },
        { page: 3, markdown: "## File 10" },
        { page: 4, markdown: "## File 1" },
      ]);
      expect(mainInflateCalls).toBe(0);
      expect(mainXmlMatchCalls).toBe(0);
    } finally {
      inflateSpy.mockRestore();
      matchSpy.mockRestore();
    }
  });

  test("out-of-range or non-finite PPTX slide numbers return null slideOrder and fall back to native page order", async () => {
    const validPptx = makePptx([["One"], ["Two"]], [2, 1]);
    const parts = Object.fromEntries(readZip(validPptx, () => true));
    const relsPath = "ppt/_rels/presentation.xml.rels";
    const relsXml = new TextDecoder().decode(parts[relsPath]);
    const overflowPptx = zipSync({
      ...parts,
      [relsPath]: strToU8(relsXml.replace("slide2.xml", `slide${"9".repeat(400)}.xml`)),
    });
    const zeroPptx = zipSync({
      ...parts,
      [relsPath]: strToU8(relsXml.replace("slide2.xml", "slide0.xml")),
    });

    // parseSlideOrder rejects Infinity (overflow) and <= 0 slide numbers.
    expect(prepareZipArchive(overflowPptx, DEFAULT_LIMITS)?.slideOrder).toBeNull();
    expect(prepareZipArchive(zeroPptx, DEFAULT_LIMITS)?.slideOrder).toBeNull();

    // Even if invalid/non-finite slideOrder is passed directly to Phase B, inSlideOrder falls back to native order.
    const preparedValid = prepareZipArchive(validPptx, DEFAULT_LIMITS);
    if (!preparedValid) throw new Error("expected prepared PPTX");
    for (const invalidOrder of [
      [Number.POSITIVE_INFINITY, 1],
      [Number.NaN, 1],
      [0, 1],
      [1.5, 2],
    ]) {
      const pages = await extractPreparedZipDocument(preparedValid.stdin, PPTX, DEFAULT_LIMITS, invalidOrder);
      expect(pages).toEqual([
        { page: 1, markdown: "## One" },
        { page: 2, markdown: "## Two" },
      ]);
    }
  });
});
