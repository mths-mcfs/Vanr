import { expect, test } from "bun:test";
import { isSafeInline, sniffType } from "./file-type";

const b = (...xs: (number | string)[]) =>
  new Uint8Array(xs.flatMap((x) => (typeof x === "string" ? [...new TextEncoder().encode(x)] : [x])));

test("UTF-8 at the sniff limit keeps complete characters and tolerates only an incomplete tail", () => {
  for (const tail of ["éxxx", "€xx", "😀x"])
    expect(sniffType(b("x".repeat(4091) + tail), "text.md")).toBe("text/markdown");
  expect(sniffType(b(`${"x".repeat(4095)}😀`), "text.md")).toBe("text/markdown");
  expect(sniffType(b("x".repeat(4095), 0xff), "text.md")).toBeNull();
});

test("signatures of the formats the Drive shows", () => {
  expect(sniffType(b(0x89, "PNG\r\n", 0x1a, "\n", 0, 0), "x")).toBe("image/png");
  expect(sniffType(b(0xff, 0xd8, 0xff, 0xe0), "x")).toBe("image/jpeg");
  expect(sniffType(b("GIF89a"), "x")).toBe("image/gif");
  expect(sniffType(b("RIFF", 0, 0, 0, 0, "WEBPVP8 "), "x")).toBe("image/webp");
  expect(sniffType(b("RIFF", 0, 0, 0, 0, "WAVEfmt "), "x")).toBe("audio/wav");
  expect(sniffType(b(0, 0, 0, 0x20, "ftypisom"), "x")).toBe("video/mp4");
  expect(sniffType(b(0, 0, 0, 0x20, "ftypavif"), "x")).toBe("image/avif");
  expect(sniffType(b(0x1a, 0x45, 0xdf, 0xa3, "....webm"), "x")).toBe("video/webm");
  expect(sniffType(b("ID3", 4, 0), "x")).toBe("audio/mpeg");
  expect(sniffType(b("OggS", 0), "x")).toBe("audio/ogg");
  expect(sniffType(b("%PDF-1.7\n"), "x")).toBe("application/pdf");
  expect(sniffType(b("PK", 3, 4, 20), "a.docx")).toContain("wordprocessingml");
  expect(sniffType(b("PK", 3, 4, 20), "a.zip")).toBe("application/zip");
  expect(sniffType(b(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1), "a.xls")).toBe(
    "application/vnd.ms-excel",
  );
  expect(sniffType(b("# Título\n\ntexto"), "a.md")).toBe("text/markdown");
  expect(sniffType(b("a,b\n1,2"), "a.csv")).toBe("text/csv");
  expect(sniffType(b("print('oi')"), "a.py")).toBe("text/plain");
  expect(sniffType(b(0, 1, 2, 3, 0xfe), "x.bin")).toBeNull();
});

test("a file named .html is HTML whatever it opens with, and plain text stays plain", () => {
  for (const html of [
    "<!-- export -->\n<!doctype html><html><body><p>Hours</p></body></html>",
    `<!-- ${"license ".repeat(1000)} -->`,
    `<?xml version="1.0"?><!-- ${"license ".repeat(1000)} --><html>`,
    "\ufeff<!-- saved from url -->\n<HTML>",
    "<article><nav>Menu</nav><p>Hours</p></article>",
    "<h1>Hours</h1>",
    '<p class="intro">Hours</p>',
    '<?xml version="1.0"?>\n<!DOCTYPE html>\n<html xmlns="http://www.w3.org/1999/xhtml">',
    "Hours: <b>9 to 5</b>",
  ]) {
    expect(sniffType(b(html), "guide.html")).toBe("text/html");
    expect(sniffType(b(html), "GUIDE.HTM")).toBe("text/html");
  }
  expect(sniffType(b("Notes: a < b and b > c, mail <ana@example.com>"), "notes.html")).toBe("text/plain");
  expect(sniffType(b("<!-- note -->\n# Title"), "notes.md")).toBe("text/markdown");
  expect(sniffType(b("<article> is an HTML element"), "notes.txt")).toBe("text/plain");
});

test("the first element decides between SVG and HTML, past the declarations and comments before it", () => {
  const svg = "<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>";
  const doctype =
    '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">';
  for (const drawing of [
    svg,
    `<!-- export -->\n${svg}`,
    `<?xml version="1.0"?>\n<!-- ${"license ".repeat(150)} -->\n${svg}`,
    `<?xml version="1.0"?><?xml-stylesheet href="a.css"?><!-- a --><!-- b -->${svg}`,
    `${doctype}${svg}`,
    "<!-- export --><s:svg xmlns:s='http://www.w3.org/2000/svg'/>",
    "<!-- export --><svg><title>Sales</title></svg>",
    "<!-- export --><svg/>",
    `<!DOCTYPE svg[<!ENTITY c "red">]>${svg}`,
  ])
    for (const name of ["drawing.html", "drawing.svg", "photo.png"])
      expect(sniffType(b(drawing), name)).toBe("image/svg+xml");
  // A drawing inside the page, or only named in a comment, doesn't make the page a drawing.
  const page = `<?xml version="1.0"?><!DOCTYPE html><html><body>${svg}</body></html>`;
  expect(sniffType(b(page), "page.xhtml")).toBe("text/html");
  expect(sniffType(b(`<!-- <svg> --><article>${svg}</article>`), "page.html")).toBe("text/html");
  // Nor does a custom element whose name only starts with "svg".
  const chart = "<!-- export -->\n<svg-chart><p>Quarterly sales grew.</p></svg-chart>";
  expect(sniffType(b(chart), "report.html")).toBe("text/html");
  expect(sniffType(b(`<!-- logo -->\n${svg}\n# Title`), "README.md")).toBe("text/markdown");
});

test("EPUB by its name, like the Office formats, and a phone's .m4a with a generic brand", () => {
  expect(sniffType(b("PK", 3, 4, 20), "book.epub")).toBe("application/epub+zip");
  expect(sniffType(b(0, 0, 0, 0x20, "ftypmp42"), "memo.m4a")).toBe("audio/mp4");
  expect(sniffType(b(0, 0, 0, 0x20, "ftypmp42"), "clip.mp4")).toBe("video/mp4");
});

test("a WebM is audio only when every one of its tracks is", () => {
  const el = (id: number[], ...body: (number | string)[]) => {
    const bytes = [...b(...body)];
    return [...id, 0x40 | (bytes.length >> 8), bytes.length & 0xff, ...bytes];
  };
  const header = el([0x1a, 0x45, 0xdf, 0xa3], ...el([0x42, 0x82], "webm"));
  const track = (type: number, codecPrivate = 0, typePadding: number[] = []) =>
    el(
      [0xae],
      ...el([0xd7], 1),
      ...el([0x83], ...typePadding, type),
      ...el([0x63, 0xa2], ...Array(codecPrivate).fill(7)),
    );
  /** A live recording: the segment doesn't know its size. */
  const webm = (...tracks: number[][]) =>
    b(
      ...header,
      0x18,
      0x53,
      0x80,
      0x67,
      1,
      ...Array(7).fill(0xff),
      ...el([0x15, 0x49, 0xa9, 0x66], "info"),
      ...el([0x16, 0x54, 0xae, 0x6b], ...tracks.flat()),
      0x1f,
      0x43,
      0xb6,
      0x75,
    );
  const [video, audio] = [1, 2];
  expect(sniffType(webm(track(audio)), "voice.webm")).toBe("audio/webm");
  expect(sniffType(webm(track(audio), track(audio)), "voice.webm")).toBe("audio/webm");
  // The type is a number of any length.
  expect(sniffType(webm(track(audio, 0, [0])), "voice.webm")).toBe("audio/webm");
  expect(sniffType(webm(track(video)), "clip.webm")).toBe("video/webm");
  expect(sniffType(webm(track(audio), track(video)), "clip.webm")).toBe("video/webm");
  // A Vorbis track carries kilobytes of codebooks: alone, it may end past the bytes read; followed by a track that
  // isn't seen, it doesn't decide.
  expect(sniffType(webm(track(audio, 5000)), "voice.webm")).toBe("audio/webm");
  expect(sniffType(webm(track(audio, 5000), track(video)), "clip.webm")).toBe("video/webm");
  // Cut anywhere, it never becomes audio by accident.
  const both = webm(track(audio), track(video));
  for (let at = 4; at < both.length; at++)
    expect(sniffType(both.subarray(0, at), "x.webm")).not.toBe("audio/webm");
});

test("attack: HTML or SVG with an image name and type stay HTML and SVG (and are not safe inline)", () => {
  for (const [body, type] of [
    ["<!DOCTYPE html><script>fetch('/api')</script>", "text/html"],
    ["  <html><body onload=x()>", "text/html"],
    ["﻿<script>alert(1)</script>", "text/html"],
    ["<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>", "image/svg+xml"],
    ["<?xml version='1.0'?><svg><script>alert(1)</script></svg>", "image/svg+xml"],
  ] as const) {
    const t = sniffType(b(body), "foto.png");
    expect(t).toBe(type);
    expect(isSafeInline(t ?? "")).toBe(false);
  }
  expect(isSafeInline("image/png")).toBe(true);
  expect(isSafeInline("application/pdf")).toBe(true);
});
