// Wiki links in markdown, in the Obsidian format: [[target]], [[target|text]], [[target#Heading]],
// [[target#^block]], ![[embed]] and block ids `^id` at the end of a line. Code (fenced blocks and inline
// code spans) and %% %% comments do not count. Pure functions: the server and the front end use the same ones.

export interface WikiLinkRef {
  /** The whole text as it is in the markdown, with `!`, brackets, heading and link text. */
  raw: string;
  /** Target without heading or link text (`Folder/Page`), trimmed. */
  target: string;
  /** `Heading` of [[a#Heading]] or `^block` of [[a#^block]]; null without an anchor. */
  anchor: string | null;
  linkText: string | null;
  embed: boolean;
  /** Position in the markdown (start inclusive, end exclusive). */
  start: number;
  end: number;
}

export interface Heading {
  level: number;
  text: string;
  line: number;
}

/** Fenced code in containers, code spans and comments, in original source offsets. */
export function codeRanges(md: string): [number, number][] {
  const ranges: [number, number][] = [];
  let open: { char: string; len: number; start: number; quote: number; indent: number } | null = null;
  let at = 0;
  for (const line of md.split("\n")) {
    let content = line.replace(/\r$/, "");
    let quote = 0;
    let marker = /^ {0,3}>[ \t]?/.exec(content);
    while (marker && (!open || quote < open.quote)) {
      quote++;
      content = content.slice(marker[0].length);
      marker = /^ {0,3}>[ \t]?/.exec(content);
    }
    if (open && (quote !== open.quote || (content.trim() && content.search(/\S/) < open.indent))) {
      ranges.push([open.start, at]);
      open = null;
    }
    let indent = 0;
    if (open) content = content.slice(open.indent);
    else {
      let list = /^(?: {0,3})(?:[-+*]|\d+[.)])[ \t]+/.exec(content);
      while (list) {
        indent += list[0].length;
        content = content.slice(list[0].length);
        list = /^(?: {0,3})(?:[-+*]|\d+[.)])[ \t]+/.exec(content);
      }
    }
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(content);
    const mark = fence?.[1] ?? "";
    if (fence && open) {
      if (mark[0] === open.char && mark.length >= open.len && !fence[2]?.trim()) {
        ranges.push([open.start, at + line.length]);
        open = null;
      }
    } else if (fence && !(mark[0] === "`" && fence[2]?.includes("`"))) {
      open = { char: mark[0] ?? "`", len: mark.length, start: at, quote, indent };
    }
    at += line.length + 1;
  }
  if (open) ranges.push([open.start, md.length]);

  // Index each delimiter run once. Failed openers never search the same suffix again.
  const marks: { at: number; end: number; key: string; next: number; section: number }[] = [];
  let fenceIndex = 0;
  for (const m of md.matchAll(/`+|%%|\r?\n[ \t]*\r?\n/g)) {
    const at = m.index;
    while (ranges[fenceIndex] && at >= (ranges[fenceIndex]?.[1] ?? 0)) fenceIndex++;
    if (ranges[fenceIndex] && at >= (ranges[fenceIndex]?.[0] ?? 0)) continue;
    marks.push({
      at,
      end: at + m[0].length,
      key: m[0][0] === "`" ? String(m[0].length) : m[0] === "%%" ? "comment" : "break",
      next: -1,
      section: fenceIndex,
    });
  }
  const next = new Map<string, number>();
  for (let i = marks.length - 1; i >= 0; i--) {
    const mark = marks[i];
    if (!mark) continue;
    if (mark.key === "break") {
      const comment = next.get("comment");
      next.clear();
      if (comment !== undefined) next.set("comment", comment);
    } else {
      mark.next = next.get(mark.key) ?? -1;
      next.set(mark.key, i);
    }
  }
  for (let i = 0; i < marks.length; i++) {
    const mark = marks[i];
    const end = mark && marks[mark.next];
    if (!mark || !end) continue;
    // A span must stay outside fenced code, even if its delimiters have the same length.
    if (mark.key !== "comment" && mark.section !== end.section) continue;
    ranges.push([mark.at, end.end]);
    i = mark.next;
  }
  return ranges.sort((a, b) => a[0] - b[0]);
}

declare const mergedRangeBrand: unique symbol;
type MergedRanges = readonly [number, number][] & { readonly [mergedRangeBrand]: true };

function mergedCodeRanges(md: string): MergedRanges {
  const ranges = codeRanges(md);
  let write = 0;
  for (let i = 0; i < ranges.length; i++) {
    const cur = ranges[i];
    if (!cur || cur[0] >= cur[1]) continue;
    const prev = write > 0 ? ranges[write - 1] : undefined;
    if (prev && cur[0] <= prev[1]) {
      if (cur[1] > prev[1]) prev[1] = cur[1];
    } else {
      ranges[write++] = cur;
    }
  }
  ranges.length = write;
  return ranges as unknown as MergedRanges;
}

function inside(ranges: MergedRanges, at: number): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const range = ranges[mid];
    if (!range) break;
    if (at < range[0]) hi = mid - 1;
    else if (at >= range[1]) lo = mid + 1;
    else return true;
  }
  return false;
}

export function parseLinkInner(inner: string): Pick<WikiLinkRef, "target" | "anchor" | "linkText"> {
  const bar = inner.indexOf("|");
  const head = bar >= 0 ? inner.slice(0, bar).replace(/\\$/, "") : inner;
  const linkText = bar >= 0 ? inner.slice(bar + 1).trim() || null : null;
  const hash = head.indexOf("#");
  const target = (hash >= 0 ? head.slice(0, hash) : head).trim();
  const anchor = hash >= 0 ? head.slice(hash + 1).trim() || null : null;
  return { target, anchor, linkText };
}

/** Every link and embed outside code, in the order they appear. */
export function parseWikiLinks(md: string): WikiLinkRef[] {
  const skip = mergedCodeRanges(md);
  const out: WikiLinkRef[] = [];
  let range = 0;
  for (let i = 0; i < md.length; ) {
    while (skip[range] && i >= (skip[range]?.[1] ?? 0)) range++;
    if (skip[range] && i >= (skip[range]?.[0] ?? 0)) {
      i = skip[range]?.[1] ?? md.length;
      continue;
    }
    const embed = md.startsWith("![[", i);
    if ((!embed && !md.startsWith("[[", i)) || md[i - 1] === "\\") {
      i++;
      continue;
    }
    const start = i;
    const body = i + (embed ? 3 : 2);
    i = body;
    while (i < md.length && md[i] !== "]" && md[i] !== "\n") i++;
    if (i === body || !md.startsWith("]]", i)) continue;
    const end = i + 2;
    const parsed = parseLinkInner(md.slice(body, i));
    i = end;
    if (!parsed.target && !parsed.anchor) continue;
    out.push({ raw: md.slice(start, end), embed, start, end, ...parsed });
  }
  return out;
}

/** Block ids: `text ^id` at the end of a line, or `^id` alone on a line (after a table). */
export function blockIds(md: string): string[] {
  const skip = mergedCodeRanges(md);
  const out: string[] = [];
  for (const m of md.matchAll(/(?:^|[ \t])\^([A-Za-z0-9-]+)[ \t]*$/gm)) {
    if (inside(skip, m.index ?? 0)) continue;
    if (m[1]) out.push(m[1]);
  }
  return [...new Set(out)];
}

/** ATX and setext headings outside code, with the (0-based) line where they start. */
export function headings(md: string): Heading[] {
  const skip = mergedCodeRanges(md);
  const lines = md.split("\n");
  const out: Heading[] = [];
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const source = lines[i] ?? "";
    const line = source.replace(/\r$/, "");
    const here = offset;
    offset += source.length + 1;
    if (inside(skip, here)) continue;
    const atx = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (atx) {
      out.push({ level: (atx[1] ?? "#").length, text: cleanHeading(atx[2] ?? ""), line: i });
      continue;
    }
    const next = (lines[i + 1] ?? "").replace(/\r$/, "");
    if (line.trim() && !/^\s*([-*+>|]|\d+[.)])\s/.test(line) && /^ {0,3}(=+|-+)[ \t]*$/.test(next)) {
      out.push({ level: next.trim().startsWith("=") ? 1 : 2, text: cleanHeading(line.trim()), line: i });
    }
  }
  return out;
}

const ASCII_PUNCT = new Uint8Array(128);
for (const ch of "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~") {
  ASCII_PUNCT[ch.charCodeAt(0)] = 1;
}

const HEADING_SPECIAL = new Uint8Array(128);
for (const code of [0, 10, 13, 38, 42, 60, 61, 91, 92, 95, 96, 126]) {
  HEADING_SPECIAL[code] = 1;
}

const INLINE_SPECIAL = new Uint8Array(128);
for (const code of [10, 13, 33, 38, 42, 60, 91, 92, 93, 95, 96]) {
  INLINE_SPECIAL[code] = 1;
}

const UNICODE_PUNCT_RE = /[\p{P}\p{S}]/u;
const UNICODE_WS_RE = /\s/;

const NAMED_ENTITIES: Record<string, string> = Object.create(null);
for (const entry of [
  "amp,&",
  "AMP,&",
  "lt,<",
  "LT,<",
  "gt,>",
  "GT,>",
  'quot,"',
  'QUOT,"',
  "apos,'",
  "nbsp,\u00a0",
  "Tab,\t",
  "NewLine,\n",
  "copy,\u00a9",
  "COPY,\u00a9",
  "reg,\u00ae",
  "REG,\u00ae",
  "trade,\u2122",
  "mdash,\u2014",
  "ndash,\u2013",
  "hellip,\u2026",
  "laquo,\u00ab",
  "raquo,\u00bb",
  "lsquo,\u2018",
  "rsquo,\u2019",
  "ldquo,\u201c",
  "rdquo,\u201d",
  "bull,\u2022",
  "middot,\u00b7",
  "times,\u00d7",
  "divide,\u00f7",
  "plusmn,\u00b1",
  "deg,\u00b0",
  "sect,\u00a7",
  "para,\u00b6",
  "euro,\u20ac",
  "pound,\u00a3",
  "yen,\u00a5",
  "cent,\u00a2",
  "frac14,\u00bc",
  "frac12,\u00bd",
  "frac34,\u00be",
  "larr,\u2190",
  "uarr,\u2191",
  "rarr,\u2192",
  "darr,\u2193",
  "harr,\u2194",
  "ne,\u2260",
  "le,\u2264",
  "ge,\u2265",
  "infin,\u221e",
  "check,\u2713",
  "cross,\u2717",
  "ensp,\u2002",
  "emsp,\u2003",
  "thinsp,\u2009",
  "shy,\u00ad",
  "ast,*",
  "lowbar,_",
  "tilde,~",
  "equals,=",
  "hearts,\u2665",
  "spades,\u2660",
  "clubs,\u2663",
  "diams,\u2666",
]) {
  const comma = entry.indexOf(",");
  NAMED_ENTITIES[entry.slice(0, comma)] = entry.slice(comma + 1);
}

const INLINE_HTML_OPEN_RE =
  /<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>/y;
const INLINE_HTML_CLOSE_RE = /<\/[A-Za-z][A-Za-z0-9-]*\s*>/y;
const AUTOLINK_EMAIL_RE =
  /<([a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*)>/y;
const HTML_BLOCK_TYPE6_RE =
  /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[\t >]|\/?>|$)/i;

function stripHeadingWikiLinks(s: string): string {
  const first = s.indexOf("[[");
  if (first < 0) return s;

  const n = s.length;
  let out = "";
  let last = 0;
  let pos = first > 0 && s.charCodeAt(first - 1) === 33 ? first - 1 : first;
  let nextClose = s.indexOf("]", pos);
  let nextBar = s.indexOf("|", pos);

  while (pos < n) {
    const embed = s.charCodeAt(pos) === 33 && s.charCodeAt(pos + 1) === 91 && s.charCodeAt(pos + 2) === 91;
    if (!embed && !(s.charCodeAt(pos) === 91 && s.charCodeAt(pos + 1) === 91)) {
      const nextOpen = s.indexOf("[[", pos + 1);
      if (nextOpen < 0) break;
      pos = nextOpen > last && s.charCodeAt(nextOpen - 1) === 33 ? nextOpen - 1 : nextOpen;
      continue;
    }

    const body = pos + (embed ? 3 : 2);
    if (nextClose < body) nextClose = s.indexOf("]", body);
    if (nextClose < 0) break;
    if (nextClose + 1 >= n || s.charCodeAt(nextClose + 1) !== 93) {
      pos = nextClose + 1;
      continue;
    }
    if (nextClose === body) {
      pos = nextClose + 2;
      continue;
    }

    if (nextBar >= 0 && nextBar < body) nextBar = s.indexOf("|", body);
    const bar = nextBar >= 0 && nextBar < nextClose ? nextBar : -1;
    if (bar === body) {
      pos = body + 1;
      continue;
    }
    if (bar === nextClose - 1) {
      pos = nextClose + 2;
      continue;
    }

    out += s.slice(last, pos) + (bar >= 0 ? s.slice(bar + 1, nextClose) : s.slice(body, nextClose));
    last = nextClose + 2;
    pos = last;
  }
  return last === 0 ? s : out + s.slice(last);
}

function stripHeadingInlineLinks(s: string): string {
  if (!s.includes("](")) return s;
  const n = s.length;
  let out = "";
  let last = 0;
  let pos = s.indexOf("[");
  if (pos < 0) return s;
  let nextClose = s.indexOf("]", pos + 1);
  let nextParen = s.indexOf(")", pos + 1);

  while (pos >= 0 && pos < n) {
    if (nextClose <= pos) nextClose = s.indexOf("]", pos + 1);
    if (nextClose < 0) break;
    if (nextClose + 1 >= n || s.charCodeAt(nextClose + 1) !== 40) {
      pos = s.indexOf("[", nextClose + 1);
      continue;
    }
    if (nextParen < nextClose + 2) nextParen = s.indexOf(")", nextClose + 2);
    if (nextParen < 0) break;

    out += s.slice(last, pos) + s.slice(pos + 1, nextClose);
    last = nextParen + 1;
    pos = s.indexOf("[", last);
  }
  return last === 0 ? s : out + s.slice(last);
}

function isJsWhitespace(s: string, index: number): boolean {
  const code = s.charCodeAt(index);
  return code < 128 ? code === 32 || (code >= 9 && code <= 13) : UNICODE_WS_RE.test(s[index] as string);
}

function stripStrikeHighlight(s: string): string {
  if (!s.includes("~~") && !s.includes("==")) return s;
  const n = s.length;
  let out = "";
  let last = 0;
  let noMoreTilde = false;
  let noMoreEq = false;

  for (let i = 0; i + 4 < n; ) {
    const c = s.charCodeAt(i);
    if (
      ((c === 126 && !noMoreTilde) || (c === 61 && !noMoreEq)) &&
      s.charCodeAt(i + 1) === c &&
      !isJsWhitespace(s, i + 2)
    ) {
      const close = s.indexOf(c === 126 ? "~~" : "==", i + 3);
      if (close < 0) {
        if (c === 126) noMoreTilde = true;
        else noMoreEq = true;
        i++;
        continue;
      }
      let hasLineBreak = false;
      for (let j = i + 2; j < close; j++) {
        const ch = s.charCodeAt(j);
        if (ch === 10 || ch === 13 || ch === 0x2028 || ch === 0x2029) {
          hasLineBreak = true;
          break;
        }
      }
      if (!hasLineBreak) {
        out += s.slice(last, i) + s.slice(i + 2, close);
        last = close + 2;
        i = last;
        continue;
      }
    }
    i++;
  }
  return last === 0 ? s : out + s.slice(last);
}

function classifyFlankChar(s: string, index: number): { ws: boolean; punct: boolean } {
  if (index < 0 || index >= s.length) return { ws: true, punct: false };
  const code = s.charCodeAt(index);
  if (code < 128) {
    return {
      ws: code === 32 || code === 9 || code === 10 || code === 13 || code === 12,
      punct: ASCII_PUNCT[code] === 1,
    };
  }
  const ch = s[index] as string;
  return { ws: UNICODE_WS_RE.test(ch), punct: UNICODE_PUNCT_RE.test(ch) };
}

type ScanLimitKey = "gt" | "comment" | "pi" | "cdata" | "semi" | "rparen";
type ScanLimits = Record<ScanLimitKey, number>;

function findCached(s: string, needle: string, from: number, limits: ScanLimits, key: ScanLimitKey): number {
  const cur = limits[key];
  if (cur === -2) return -1;
  if (cur < from) {
    const found = s.indexOf(needle, from);
    limits[key] = found < 0 ? -2 : found;
    return found;
  }
  return cur;
}

function matchAutolinkUri(s: string, pos: number): number {
  const n = s.length;
  let i = pos + 1;
  const first = s.charCodeAt(i);
  if (!((first >= 65 && first <= 90) || (first >= 97 && first <= 122))) return -1;
  for (i++; i < n && i - (pos + 1) < 32; i++) {
    const c = s.charCodeAt(i);
    const ok =
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      (c >= 48 && c <= 57) ||
      c === 43 ||
      c === 46 ||
      c === 45;
    if (!ok) break;
  }
  const schemeLen = i - (pos + 1);
  if (schemeLen < 2 || schemeLen > 32 || s.charCodeAt(i) !== 58) return -1;
  for (i++; i < n; i++) {
    const c = s.charCodeAt(i);
    if (c === 62) return i + 1;
    if (c <= 32 || c === 60) return -1;
  }
  return -1;
}

function matchInlineHtml(s: string, pos: number, limits: ScanLimits): number {
  const c1 = s.charCodeAt(pos + 1);
  if (c1 === 33) {
    if (s.startsWith("<!--", pos)) {
      if (s.startsWith("<!-->", pos)) return pos + 5;
      if (s.startsWith("<!--->", pos)) return pos + 6;
      const end = findCached(s, "-->", pos + 4, limits, "comment");
      return end >= 0 ? end + 3 : -1;
    }
    if (s.startsWith("<![CDATA[", pos)) {
      const end = findCached(s, "]]>", pos + 9, limits, "cdata");
      return end >= 0 ? end + 3 : -1;
    }
    const c2 = s.charCodeAt(pos + 2);
    if ((c2 >= 65 && c2 <= 90) || (c2 >= 97 && c2 <= 122)) {
      const end = findCached(s, ">", pos + 2, limits, "gt");
      return end >= 0 ? end + 1 : -1;
    }
    return -1;
  }
  if (c1 === 63) {
    const end = findCached(s, "?>", pos + 2, limits, "pi");
    return end >= 0 ? end + 2 : -1;
  }
  if (findCached(s, ">", pos + 2, limits, "gt") < 0) return -1;
  if (c1 === 47) {
    INLINE_HTML_CLOSE_RE.lastIndex = pos;
    const close = INLINE_HTML_CLOSE_RE.exec(s);
    return close ? pos + close[0].length : -1;
  }
  if ((c1 >= 65 && c1 <= 90) || (c1 >= 97 && c1 <= 122)) {
    INLINE_HTML_OPEN_RE.lastIndex = pos;
    const open = INLINE_HTML_OPEN_RE.exec(s);
    return open ? pos + open[0].length : -1;
  }
  return -1;
}

function decodeEntity(s: string, start: number, limits: ScanLimits): { value: string; end: number } | null {
  const semi = findCached(s, ";", start + 1, limits, "semi");
  if (semi < 0 || semi - start > 32) return null;
  const body = s.slice(start + 1, semi);
  if (body.length === 0) return null;
  if (body.charCodeAt(0) === 35) {
    const isHex = body.charCodeAt(1) === 120 || body.charCodeAt(1) === 88;
    if (!(isHex ? /^#[xX][0-9a-fA-F]{1,6}$/ : /^#\d{1,7}$/).test(body)) return null;
    const cp = Number.parseInt(body.slice(isHex ? 2 : 1), isHex ? 16 : 10);
    const value =
      cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? "\ufffd" : String.fromCodePoint(cp);
    return { value, end: semi + 1 };
  }
  const named = NAMED_ENTITIES[body];
  return named !== undefined ? { value: named, end: semi + 1 } : null;
}

function skipLinkWs(s: string, pos: number): number {
  const n = s.length;
  while (pos < n) {
    const c = s.charCodeAt(pos);
    if (c === 32 || c === 9 || c === 10) pos++;
    else break;
  }
  return pos;
}

function matchInlineLinkTail(s: string, start: number, limits: ScanLimits): number {
  if (findCached(s, ")", start, limits, "rparen") < 0) return -1;
  const n = s.length;
  let pos = skipLinkWs(s, start);
  if (pos < n && s.charCodeAt(pos) === 41) return pos + 1;

  if (s.charCodeAt(pos) === 60) {
    for (pos++; pos < n; pos++) {
      const c = s.charCodeAt(pos);
      if (c === 92 && pos + 1 < n) pos++;
      else if (c === 60 || c === 10) return -1;
      else if (c === 62) {
        pos++;
        break;
      }
    }
    if (s.charCodeAt(pos - 1) !== 62) return -1;
  } else {
    let parens = 0;
    for (; pos < n; pos++) {
      const c = s.charCodeAt(pos);
      if (c <= 32 || c === 127) break;
      if (c === 92 && pos + 1 < n) pos++;
      else if (c === 40) parens++;
      else if (c === 41) {
        if (parens === 0) break;
        parens--;
      }
    }
    if (parens !== 0) return -1;
  }

  const afterDest = pos;
  pos = skipLinkWs(s, pos);
  if (pos < n && s.charCodeAt(pos) === 41) return pos + 1;
  if (pos <= afterDest || pos >= n) return -1;

  const q = s.charCodeAt(pos);
  if (q !== 34 && q !== 39 && q !== 40) return -1;
  const closeCh = q === 40 ? 41 : q;
  let closed = false;
  for (pos++; pos < n; pos++) {
    const c = s.charCodeAt(pos);
    if (c === 92 && pos + 1 < n) pos++;
    else if (q === 40 && c === 40) return -1;
    else if (c === closeCh) {
      pos++;
      closed = true;
      break;
    }
  }
  if (!closed) return -1;
  pos = skipLinkWs(s, pos);
  return pos < n && s.charCodeAt(pos) === 41 ? pos + 1 : -1;
}

interface DelimToken {
  kind: "delim";
  char: "*" | "_";
  remLen: number;
  canOpen: boolean;
  canClose: boolean;
}

type InlineToken = string | DelimToken | { kind: "code"; value: string };

interface BracketEntry {
  tokenIdx: number;
  isImage: boolean;
  active: boolean;
  delimBottom: number;
}

function processEmphasis(tokens: InlineToken[], delimIndices: number[], bottomDelimIdx: number): void {
  const count = delimIndices.length - bottomDelimIdx;
  if (count <= 0) return;

  const prev = new Int32Array(count);
  const next = new Int32Array(count);
  for (let i = 0; i < count; i++) {
    prev[i] = i - 1;
    next[i] = i + 1 < count ? i + 1 : -1;
  }

  const unlink = (idx: number) => {
    const p = prev[idx] as number;
    const nx = next[idx] as number;
    if (p >= 0) next[p] = nx;
    if (nx >= 0) prev[nx] = p;
  };

  const openersBottom = new Int32Array(12).fill(-1);
  let closerIdx = 0;

  while (closerIdx >= 0) {
    const closer = tokens[delimIndices[bottomDelimIdx + closerIdx] as number];
    if (typeof closer !== "object" || closer.kind !== "delim" || closer.remLen === 0 || !closer.canClose) {
      closerIdx = next[closerIdx] as number;
      continue;
    }

    const charSlot = closer.char === "*" ? 0 : 1;
    const bottomKey = charSlot * 6 + (closer.remLen % 3) * 2 + (closer.canOpen ? 1 : 0);
    const minOpener = openersBottom[bottomKey] as number;

    let openerIdx = prev[closerIdx] as number;
    let found = false;
    while (openerIdx > minOpener) {
      const opener = tokens[delimIndices[bottomDelimIdx + openerIdx] as number];
      if (
        typeof opener === "object" &&
        opener.kind === "delim" &&
        opener.remLen > 0 &&
        opener.canOpen &&
        opener.char === closer.char
      ) {
        const oddMatch =
          (opener.canClose || closer.canOpen) &&
          closer.remLen % 3 !== 0 &&
          (opener.remLen + closer.remLen) % 3 === 0;
        if (!oddMatch) {
          found = true;
          break;
        }
      }
      openerIdx = prev[openerIdx] as number;
    }

    if (!found) {
      openersBottom[bottomKey] = prev[closerIdx] as number;
      const nextCloser = next[closerIdx] as number;
      if (!closer.canOpen) unlink(closerIdx);
      closerIdx = nextCloser;
      continue;
    }

    const opener = tokens[delimIndices[bottomDelimIdx + openerIdx] as number] as DelimToken;
    const useDelims = opener.remLen >= 2 && closer.remLen >= 2 ? 2 : 1;
    opener.remLen -= useDelims;
    closer.remLen -= useDelims;
    next[openerIdx] = closerIdx;
    prev[closerIdx] = openerIdx;

    if (opener.remLen === 0) {
      unlink(openerIdx);
    } else {
      const clamp = prev[openerIdx] as number;
      for (let k = charSlot * 6; k < charSlot * 6 + 6; k++) {
        if ((openersBottom[k] as number) >= openerIdx) openersBottom[k] = clamp;
      }
    }
    if (closer.remLen === 0) {
      const nextCloser = next[closerIdx] as number;
      unlink(closerIdx);
      closerIdx = nextCloser;
    }
  }

  for (let k = bottomDelimIdx; k < delimIndices.length; k++) {
    const idx = delimIndices[k] as number;
    const tok = tokens[idx];
    if (typeof tok === "object" && tok.kind === "delim") {
      tokens[idx] = tok.remLen > 0 ? tok.char.repeat(tok.remLen) : "";
    }
  }
  delimIndices.length = bottomDelimIdx;
}

function extractParagraphText(text: string): string | null {
  const parts = text.split(/(\r\n|\n|\r)/);
  const kept: string[] = [parts[0] ?? ""];
  for (let i = 1; i < parts.length; i += 2) {
    const line = parts[i + 1] ?? "";
    if (/^[ \t]*$/.test(line)) break;
    if (/^ {0,3}(?:=+|-+)[ \t]*$/.test(line)) return null;
    if (
      /^ {0,3}(?:#{1,6}(?:[ \t]|$)|>|`{3,}(?=[^`]*$)|~{3,}|(?:[-+*]|1[.)])(?:[ \t]+|$)|(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})/.test(
        line,
      ) ||
      /^ {0,3}<(?:pre|script|style|textarea)(?:[\t >]|$)/i.test(line) ||
      /^ {0,3}(?:<!--|<\?|<![A-Za-z]|<!\[CDATA\[)/.test(line) ||
      HTML_BLOCK_TYPE6_RE.test(line)
    ) {
      break;
    }
    kept.push(parts[i] ?? "", line);
  }
  return kept.join("");
}

function indexBacktickRuns(s: string): Map<number, number[]> {
  const runs = new Map<number, number[]>();
  for (let i = 0; i < s.length; ) {
    if (s.charCodeAt(i) !== 96) {
      i++;
      continue;
    }
    const start = i;
    while (i < s.length && s.charCodeAt(i) === 96) i++;
    const len = i - start;
    const list = runs.get(len);
    if (list) list.push(start);
    else runs.set(len, [start]);
  }
  return runs;
}

function stripCodeSpanSpace(code: string): string {
  const len = code.length;
  if (len < 2) return code;
  const first = code.charCodeAt(0);
  const last = code.charCodeAt(len - 1);
  if ((first !== 32 && first !== 10 && first !== 13) || (last !== 32 && last !== 10 && last !== 13))
    return code;
  for (let i = 0; i < len; i++) {
    const c = code.charCodeAt(i);
    if (c !== 32 && c !== 10 && c !== 13) {
      const start = first === 13 && code.charCodeAt(1) === 10 ? 2 : 1;
      const end = last === 10 && code.charCodeAt(len - 2) === 13 ? len - 2 : len - 1;
      return start <= end ? code.slice(start, end) : code;
    }
  }
  return code;
}

function stripTrailingAsciiWs(s: string): string {
  let end = s.length;
  while (end > 0 && (s.charCodeAt(end - 1) === 32 || s.charCodeAt(end - 1) === 9)) end--;
  return end === s.length ? s : s.slice(0, end);
}

function stripCommonMarkInline(s: string): string {
  const n = s.length;
  if (n === 0) return "";

  const tokens: InlineToken[] = [];
  const delimIndices: number[] = [];
  const brackets: BracketEntry[] = [];
  const limits: ScanLimits = { gt: -1, comment: -1, pi: -1, cdata: -1, semi: -1, rparen: -1 };
  let tickRuns: Map<number, number[]> | null = null;
  let tickCursors: Map<number, number> | null = null;

  let pos = 0;
  while (pos < n) {
    const c = s.charCodeAt(pos);

    if (c === 96) {
      let tickLen = 0;
      while (pos + tickLen < n && s.charCodeAt(pos + tickLen) === 96) tickLen++;
      if (tickRuns === null) {
        tickRuns = indexBacktickRuns(s);
        tickCursors = new Map();
      }
      const list = tickRuns.get(tickLen);
      let matchedEnd = -1;
      if (list) {
        let cur = tickCursors?.get(tickLen) ?? 0;
        while (cur < list.length && (list[cur] as number) < pos + tickLen) cur++;
        tickCursors?.set(tickLen, cur);
        if (cur < list.length) {
          matchedEnd = list[cur] as number;
          tickCursors?.set(tickLen, cur + 1);
        }
      }
      if (matchedEnd >= 0) {
        tokens.push({ kind: "code", value: stripCodeSpanSpace(s.slice(pos + tickLen, matchedEnd)) });
        pos = matchedEnd + tickLen;
      } else {
        tokens.push(s.slice(pos, pos + tickLen));
        pos += tickLen;
      }
      continue;
    }

    if (c === 92) {
      if (pos + 1 < n) {
        const next = s.charCodeAt(pos + 1);
        if (next === 10 || next === 13) {
          pos += next === 13 && s.charCodeAt(pos + 2) === 10 ? 3 : 2;
          while (pos < n && (s.charCodeAt(pos) === 32 || s.charCodeAt(pos) === 9)) pos++;
          continue;
        }
        if (next < 128 && ASCII_PUNCT[next] === 1) {
          tokens.push(s[pos + 1] as string);
          pos += 2;
          continue;
        }
      }
      tokens.push("\\");
      pos++;
      continue;
    }

    if (c === 60) {
      if (findCached(s, ">", pos + 1, limits, "gt") > pos) {
        const uriEnd = matchAutolinkUri(s, pos);
        if (uriEnd > pos) {
          tokens.push(s.slice(pos + 1, uriEnd - 1));
          pos = uriEnd;
          continue;
        }
        AUTOLINK_EMAIL_RE.lastIndex = pos;
        const email = AUTOLINK_EMAIL_RE.exec(s);
        if (email?.[1]) {
          tokens.push(email[1]);
          pos += email[0].length;
          continue;
        }
        const htmlEnd = matchInlineHtml(s, pos, limits);
        if (htmlEnd > pos) {
          tokens.push(s.slice(pos, htmlEnd));
          pos = htmlEnd;
          continue;
        }
      }
      tokens.push("<");
      pos++;
      continue;
    }

    if (c === 38) {
      const ent = decodeEntity(s, pos, limits);
      if (ent !== null) {
        tokens.push(ent.value);
        pos = ent.end;
      } else {
        tokens.push("&");
        pos++;
      }
      continue;
    }

    const isImage = c === 33 && s.charCodeAt(pos + 1) === 91;
    if (isImage || c === 91) {
      brackets.push({ tokenIdx: tokens.length, isImage, active: true, delimBottom: delimIndices.length });
      tokens.push(isImage ? "![" : "[");
      pos += isImage ? 2 : 1;
      continue;
    }

    if (c === 93) {
      const opener = brackets.pop();
      const tailEnd =
        opener?.active && s.charCodeAt(pos + 1) === 40 ? matchInlineLinkTail(s, pos + 2, limits) : -1;
      if (tailEnd < 0 || !opener) {
        tokens.push("]");
        pos++;
        continue;
      }
      if (opener.isImage) {
        tokens.length = opener.tokenIdx;
        delimIndices.length = opener.delimBottom;
      } else {
        processEmphasis(tokens, delimIndices, opener.delimBottom);
        tokens[opener.tokenIdx] = "";
        for (let k = brackets.length - 1; k >= 0; k--) {
          const b = brackets[k];
          if (b && !b.isImage) b.active = false;
        }
      }
      pos = tailEnd;
      continue;
    }

    if (c === 42 || c === 95) {
      const ch = c === 42 ? "*" : "_";
      let runLen = 0;
      while (pos + runLen < n && s.charCodeAt(pos + runLen) === c) runLen++;
      const before = classifyFlankChar(s, pos - 1);
      const after = classifyFlankChar(s, pos + runLen);
      const leftFlanking = !after.ws && (!after.punct || before.ws || before.punct);
      const rightFlanking = !before.ws && (!before.punct || after.ws || after.punct);
      const canOpen = ch === "_" ? leftFlanking && (!rightFlanking || before.punct) : leftFlanking;
      const canClose = ch === "_" ? rightFlanking && (!leftFlanking || after.punct) : rightFlanking;
      if (canOpen || canClose) {
        delimIndices.push(tokens.length);
        tokens.push({ kind: "delim", char: ch, remLen: runLen, canOpen, canClose });
      } else {
        tokens.push(s.slice(pos, pos + runLen));
      }
      pos += runLen;
      continue;
    }

    if (c === 10 || c === 13) {
      const eol = c === 13 && s.charCodeAt(pos + 1) === 10 ? "\r\n" : (s[pos] as string);
      let trailingSpaces = 0;
      const lastTok = tokens[tokens.length - 1];
      if (typeof lastTok === "string") {
        let j = lastTok.length;
        while (j > 0 && lastTok.charCodeAt(j - 1) === 32) {
          trailingSpaces++;
          j--;
        }
        if (trailingSpaces >= 2) {
          tokens[tokens.length - 1] = lastTok.slice(0, j);
        } else {
          let k = lastTok.length;
          while (k > 0 && (lastTok.charCodeAt(k - 1) === 32 || lastTok.charCodeAt(k - 1) === 9)) k--;
          if (k < lastTok.length) tokens[tokens.length - 1] = lastTok.slice(0, k);
        }
      }
      pos += eol.length;
      while (pos < n && (s.charCodeAt(pos) === 32 || s.charCodeAt(pos) === 9)) pos++;
      if (trailingSpaces < 2) tokens.push(eol);
      continue;
    }

    const start = pos;
    pos++;
    while (pos < n && !(s.charCodeAt(pos) < 128 && INLINE_SPECIAL[s.charCodeAt(pos)] === 1)) pos++;
    tokens.push(s.slice(start, pos));
  }

  processEmphasis(tokens, delimIndices, 0);

  let out = "";
  let pending = "";
  for (const tok of tokens) {
    if (typeof tok === "string") {
      pending += tok;
    } else if (tok.kind === "code") {
      out += stripStrikeHighlight(pending) + tok.value;
      pending = "";
    }
  }
  return out + stripStrikeHighlight(pending);
}

/** Heading text as Obsidian uses it in the anchor: no emphasis or code markup, links by their text. */
export function cleanHeading(text: string): string {
  let hasSpecial = false;
  let hasCaret = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 128) {
      if (HEADING_SPECIAL[c] === 1) {
        hasSpecial = true;
        break;
      }
      if (c === 94) hasCaret = true;
    }
  }
  if (!hasSpecial) {
    const stripped = stripTrailingAsciiWs(text);
    return (hasCaret ? stripped.replace(/\s+\^[A-Za-z0-9-]+$/, "") : stripped).trim();
  }

  let s = text.includes("\0") ? text.replace(/\0/g, "\ufffd") : text;
  s = stripHeadingInlineLinks(stripHeadingWikiLinks(s));
  if (s.includes("\n") || s.includes("\r")) {
    const para = extractParagraphText(s);
    if (para === null) return "";
    s = para;
  }
  return stripCommonMarkInline(stripTrailingAsciiWs(s))
    .replace(/\s+\^[A-Za-z0-9-]+$/, "")
    .trim();
}

/**
 * Tags in the body: `#tag` or `#parent/child` preceded by the start of a line or a space, with at least
 * one letter (Obsidian does not accept a tag made only of digits). Headings (`# `) are not tags.
 */
export function bodyTags(md: string): string[] {
  const skip = mergedCodeRanges(md);
  const out = new Set<string>();
  for (const m of md.matchAll(/(^|[ \t(])#([\p{L}\p{N}_/-]*\p{L}[\p{L}\p{N}_/-]*)/gmu)) {
    const at = (m.index ?? 0) + (m[1] ?? "").length;
    if (inside(skip, at)) continue;
    const tag = (m[2] ?? "").replace(/\/+$/, "").toLowerCase();
    if (tag) out.add(tag);
  }
  return [...out];
}

/**
 * Replaces the links for which `next` returns a new target (and, optionally, new link text), keeping
 * `!` and the anchor; `null` leaves the link as it is. Returns the new markdown and how many links
 * changed. Code and comments stay as they are.
 */
export function rewriteLinks(
  md: string,
  next: (link: WikiLinkRef) => { target: string; linkText?: string | null } | null,
): { md: string; count: number } {
  let out = "";
  let last = 0;
  let count = 0;
  for (const l of parseWikiLinks(md)) {
    const to = l.target ? next(l) : null;
    if (!to) continue;
    const anchor = l.anchor ? `#${l.anchor}` : "";
    const linkText = to.linkText !== undefined ? to.linkText : l.linkText;
    const separator = l.raw.includes("\\|") ? "\\|" : "|";
    out += `${md.slice(last, l.start)}${l.embed ? "!" : ""}[[${to.target}${anchor}${linkText ? `${separator}${linkText}` : ""}]]`;
    last = l.end;
    count++;
  }
  return count ? { md: out + md.slice(last), count } : { md, count: 0 };
}

/** Slug from the title: lowercase, no accents, hyphens. The folder is not part of it. */
export function slugify(title: string): string {
  const s = title
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
  return s || "page";
}

/** The target as it is compared: without the trailing `.md` and trimmed. */
export const stripMd = (t: string) => t.replace(/\.md$/i, "").trim();

export interface LinkPage {
  slug: string;
  title: string;
  folder: string;
  /** Other titles of the page (Obsidian's `aliases`): they also resolve links. */
  aliases?: readonly string[] | null;
  /** A restricted page: in a tie it loses to a page the whole workspace reads. */
  restricted?: boolean;
}

const bySlug = (a: LinkPage, b: LinkPage) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);

const compareLinkPage = (a: LinkPage, b: LinkPage): number =>
  Number(!!a.restricted) - Number(!!b.restricted) || a.folder.length - b.folder.length || bySlug(a, b);

export interface TargetIndex<T extends LinkPage> {
  resolve(target: string): T | undefined;
}

function setBest<T extends LinkPage>(map: Map<string, T>, key: string, page: T): void {
  const prev = map.get(key);
  if (!prev || compareLinkPage(page, prev) < 0) map.set(key, page);
}

/**
 * Builds an index for repeated `resolveTarget` lookups over one readable candidate list.
 * Create a fresh index per viewer and per candidate snapshot; never share across users or renames.
 */
export function createTargetIndex<T extends LinkPage>(pages: readonly T[]): TargetIndex<T> {
  const byExactSlug = new Map<string, T>();
  const byTitle = new Map<string, T>();
  const byFolderTitle = new Map<string, T>();
  const byAlias = new Map<string, T>();
  const byFolderAlias = new Map<string, T>();

  for (const p of pages) {
    setBest(byExactSlug, p.slug, p);
    setBest(byTitle, p.title.toLowerCase(), p);
    if (p.folder) setBest(byFolderTitle, `${p.folder}/${p.title}`.toLowerCase(), p);
    if (p.aliases) {
      for (const a of p.aliases) {
        setBest(byAlias, a.toLowerCase(), p);
        if (p.folder) setBest(byFolderAlias, `${p.folder}/${a}`.toLowerCase(), p);
      }
    }
  }

  return {
    resolve(target: string): T | undefined {
      const raw = stripMd(target);
      const t = raw.toLowerCase();
      if (!t) return undefined;
      return (
        byExactSlug.get(t) ??
        byTitle.get(t) ??
        byFolderTitle.get(t) ??
        byAlias.get(t) ??
        byFolderAlias.get(t) ??
        byExactSlug.get(slugify(raw))
      );
    },
  };
}

/**
 * Resolves a link target: slug, title, folder/title, other title, folder/other title and slug of the text,
 * in that order (an old title kept as an alias also answers under the page's folder).
 * With two candidates at the same step, the page the whole workspace reads wins (a restricted one only
 * when nothing else matches), then the shortest folder (as in Obsidian) and then the slug. The server (page_links table) and the screen use this same function, so both find the same page.
 */
export function resolveTarget<T extends LinkPage>(target: string, pages: readonly T[]): T | undefined {
  const raw = stripMd(target);
  const t = raw.toLowerCase();
  if (!t) return undefined;
  const tries: ((p: T) => boolean)[] = [
    (p) => p.slug === t,
    (p) => p.title.toLowerCase() === t,
    (p) => !!p.folder && `${p.folder}/${p.title}`.toLowerCase() === t,
    (p) => (p.aliases ?? []).some((a) => a.toLowerCase() === t),
    (p) => !!p.folder && (p.aliases ?? []).some((a) => `${p.folder}/${a}`.toLowerCase() === t),
    (p) => p.slug === slugify(raw),
  ];
  for (const ok of tries) {
    let best: T | undefined;
    for (const p of pages) {
      if (ok(p) && (!best || compareLinkPage(p, best) < 0)) best = p;
    }
    if (best) return best;
  }
  return undefined;
}
