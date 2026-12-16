// Text people and agents write in an issue (the description, a comment), drawn with the little
// formatting they use: paragraphs, headings, lists, quotes, code, bold, italics and links. Everything
// becomes React elements, never HTML, and only an http or https address becomes a link.
import type { ReactNode } from "react";

/** The address, if it is one a link may open: http or https, nothing else. */
export function safeHref(raw: string): string | undefined {
  try {
    const url = new URL(raw.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** A block and the line it starts on, which is also its key. */
type Block = { line: number } & (
  | { kind: "heading"; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "quote"; text: string }
  | { kind: "code"; text: string }
  | { kind: "list"; ordered: boolean; items: { line: number; text: string }[] }
);

const BULLET = /^\s*[-*+]\s+(.*)$/;
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/;
const HEADING = /^#{1,6}\s+(.*)$/;
const QUOTE = /^>\s?(.*)$/;

/** The blocks of a text, line by line. */
export function blocksOf(text: string): Block[] {
  const blocks: Block[] = [];
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line.trim() === "") {
      i += 1;
      continue;
    }
    const start = i;
    if (line.trimStart().startsWith("```")) {
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trimStart().startsWith("```")) code.push(lines[i++] ?? "");
      i += 1;
      blocks.push({ line: start, kind: "code", text: code.join("\n") });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ line: start, kind: "heading", text: heading[1] ?? "" });
      i += 1;
      continue;
    }
    const list = BULLET.test(line) ? BULLET : NUMBERED.test(line) ? NUMBERED : null;
    if (list) {
      const items: { line: number; text: string }[] = [];
      while (i < lines.length && list.test(lines[i] ?? "")) {
        items.push({ line: i, text: list.exec(lines[i] ?? "")?.[1] ?? "" });
        i += 1;
      }
      blocks.push({ line: start, kind: "list", ordered: list === NUMBERED, items });
      continue;
    }
    const kind = QUOTE.test(line) ? "quote" : "paragraph";
    const own: string[] = [];
    while (i < lines.length) {
      const next = lines[i] ?? "";
      if (next.trim() === "" || next.trimStart().startsWith("```") || HEADING.test(next)) break;
      if (BULLET.test(next) || NUMBERED.test(next)) break;
      if ((kind === "quote") !== QUOTE.test(next)) break;
      own.push(kind === "quote" ? (QUOTE.exec(next)?.[1] ?? "") : next);
      i += 1;
    }
    blocks.push({ line: start, kind, text: own.join("\n") });
  }
  return blocks;
}

// `code`, [label](address), bare http(s) URL, bare email (kept verbatim so underscores/at-signs inside
// emails are neither italicized nor highlighted as mentions), @handle mentions (matched BEFORE _italic_
// so `@ana_da_silva` stays a single handle), **bold**, *italic*, and word-bounded _italic_.
const INLINE =
  /`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()]+)|([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})|(?<![\p{L}\p{N}_@.-])(@[a-z0-9][a-z0-9_-]{1,31})(?![a-z0-9_-])|\*\*([^*]+)\*\*|\*([^*\s][^*]*)\*|(?<![\p{L}\p{N}])_([^_\s][^_]*)_(?![\p{L}\p{N}])/giu;

function inline(text: string, key: string, highlightMentions: boolean): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let n = 0;
  for (const match of text.matchAll(INLINE)) {
    const at = match.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    const id = `${key}.${n++}`;
    const [whole, code, label, address, bare, email, mention, bold, star, under] = match;
    if (code !== undefined) out.push(<code key={id}>{code}</code>);
    else if (email !== undefined) out.push(email);
    else if (mention !== undefined) {
      out.push(
        highlightMentions ? (
          <span key={id} className="work-mention">
            {mention}
          </span>
        ) : (
          mention
        ),
      );
    } else if (bold !== undefined) out.push(<strong key={id}>{inline(bold, id, highlightMentions)}</strong>);
    else if (star !== undefined || under !== undefined)
      out.push(<em key={id}>{inline(star ?? under ?? "", id, highlightMentions)}</em>);
    else {
      const href = safeHref(address ?? bare ?? "");
      const shown = label ?? bare ?? whole;
      out.push(
        href === undefined ? (
          whole
        ) : (
          <a key={id} href={href} target="_blank" rel="noopener noreferrer">
            {shown}
          </a>
        ),
      );
    }
    last = at + whole.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** A line break inside a paragraph stays a line break. */
function lines(text: string, key: string, highlightMentions: boolean): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  for (const line of text.split("\n")) {
    if (at > 0) out.push(<br key={`${key}.br${at}`} />);
    out.push(...inline(line, `${key}.${at}`, highlightMentions));
    at += 1;
  }
  return out;
}

export function RichText({ text, highlightMentions = false }: { text: string; highlightMentions?: boolean }) {
  return (
    <div className="work-rich">
      {blocksOf(text).map((block) => {
        const key = `b${block.line}`;
        switch (block.kind) {
          case "heading":
            return (
              <p key={key} className="work-rich__heading">
                {inline(block.text, key, highlightMentions)}
              </p>
            );
          case "quote":
            return <blockquote key={key}>{lines(block.text, key, highlightMentions)}</blockquote>;
          case "code":
            return (
              <pre key={key}>
                <code>{block.text}</code>
              </pre>
            );
          case "list": {
            const items = block.items.map((item) => (
              <li key={`l${item.line}`}>{inline(item.text, `l${item.line}`, highlightMentions)}</li>
            ));
            return block.ordered ? <ol key={key}>{items}</ol> : <ul key={key}>{items}</ul>;
          }
          default:
            return <p key={key}>{lines(block.text, key, highlightMentions)}</p>;
        }
      })}
    </div>
  );
}
