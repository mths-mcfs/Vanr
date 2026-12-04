// A message's text as people write it: paragraphs, quotes, lists, task lists, GFM pipe tables and
// fenced code (with language tags, lazy syntax highlighting and unified diffs), plus bold, italic,
// strikethrough, inline code, links and @mentions inside. Everything becomes React elements; no text is
// ever read as HTML, and a link opens only when it is a web or mail address.
import { Fragment, type ReactNode } from "react";
import { CodeBlock, type CodeBlockLabels } from "./CodeBlock.tsx";

export type TableAlign = "left" | "center" | "right" | null;

export type TaskItem = { checked?: boolean; text: string };

export type Block =
  | { kind: "paragraph"; lines: string[] }
  | { kind: "quote"; lines: string[] }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "taskList"; ordered?: boolean; items: TaskItem[] }
  | { kind: "table"; headers: string[]; alignments: TableAlign[]; rows: string[][] }
  | { kind: "code"; lang?: string; text: string };

const TASK_MARK = /^\[([ xX])\]\s+(.*)$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/;
const QUOTED = /^>\s?(.*)$/;
const OPEN_FENCE = /^\s*(`{3,}|~{3,})\s*([^\s`~]*).*$/;
const ATX_HEADING = /^\s{0,3}#{1,6}(?:[ \t]|$)/;
const THEMATIC_BREAK = /^\s{0,3}(\*|-|_)(?:[ \t]*\1){2,}[ \t]*$/;
const INDENTED_QUOTE = /^\s{0,3}>/;
const TABLE_DELIM_CELL = /^:?-{1,}:?$/;
const SINGLE_DELIM_CELL = /^(:?-{1,}:|:-{1,}:?)$/;
/** Caps expanded GFM table cells (cols * rows) across a message before padding sparse rows. */
export const MAX_TABLE_CELLS = 4000;

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Index of an exact run of `tickLen` backticks starting at or after `from`, or -1 if none exists. */
function findClosingBackticks(text: string, from: number, tickLen: number): number {
  let i = from;
  while (i < text.length) {
    if (text[i] === "`") {
      let run = 0;
      while (i + run < text.length && text[i + run] === "`") run += 1;
      if (run === tickLen) return i;
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

/** Splits a single GFM pipe-table row into trimmed cells, respecting `\|` escapes and closed inline code spans. */
function splitTableRow(line: string, requirePipe = true): string[] | null {
  if (requirePipe && !line.includes("|")) return null;
  const trimmed = line.trim();
  if (trimmed === "" || trimmed === "|") return null;

  const cells: string[] = [];
  let current = "";
  let codeTickLen = 0;
  let endedWithPipe = false;
  let i = trimmed.startsWith("|") ? 1 : 0;

  while (i < trimmed.length) {
    const ch = trimmed[i] ?? "";
    // Per GFM spec, `\|` unescapes to a literal pipe both outside and inside inline code spans in table cells.
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      endedWithPipe = false;
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickLen = 0;
      while (i + tickLen < trimmed.length && trimmed[i + tickLen] === "`") tickLen += 1;
      if (codeTickLen === 0) {
        if (findClosingBackticks(trimmed, i + tickLen, tickLen) !== -1) codeTickLen = tickLen;
      } else if (tickLen === codeTickLen) {
        codeTickLen = 0;
      }
      current += trimmed.slice(i, i + tickLen);
      endedWithPipe = false;
      i += tickLen;
      continue;
    }
    if (ch === "|" && codeTickLen === 0) {
      cells.push(current.trim());
      current = "";
      endedWithPipe = true;
      i += 1;
      continue;
    }
    current += ch;
    endedWithPipe = false;
    i += 1;
  }

  // Trailing unescaped pipe terminates the final cell rather than creating an extra empty one.
  if (!endedWithPipe || current.trim() !== "") {
    cells.push(current.trim());
  }

  return cells.length > 0 ? cells : null;
}

function parseTableAlignments(line: string, expectedCols: number): TableAlign[] | null {
  const hasPipe = line.includes("|");
  const cells = hasPipe ? splitTableRow(line, true) : expectedCols === 1 ? [line.trim()] : null;
  if (cells === null || cells.length !== expectedCols) return null;
  if (!hasPipe && !SINGLE_DELIM_CELL.test(cells[0] ?? "")) return null;
  const alignments: TableAlign[] = [];
  for (const cell of cells) {
    if (!TABLE_DELIM_CELL.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    alignments.push(left && right ? "center" : right ? "right" : left ? "left" : null);
  }
  return alignments;
}

function breaksTable(line: string): boolean {
  return (
    OPEN_FENCE.test(line) ||
    INDENTED_QUOTE.test(line) ||
    BULLET.test(line) ||
    NUMBERED.test(line) ||
    ATX_HEADING.test(line) ||
    THEMATIC_BREAK.test(line)
  );
}

function isTableStart(lines: readonly string[], at: number): boolean {
  if (at + 1 >= lines.length) return false;
  const headerLine = lines[at] ?? "";
  if (breaksTable(headerLine)) return false;
  const headers = splitTableRow(headerLine, false);
  if (headers === null || headers.length === 0) return false;
  return parseTableAlignments(lines[at + 1] ?? "", headers.length) !== null;
}

function isClosingFence(line: string, marker: string): boolean {
  const trimmed = line.trim();
  const char = marker[0] ?? "`";
  if (trimmed.length < marker.length) return false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== char) return false;
  }
  return true;
}

/** The text split into its blocks. An unclosed fence runs to the end. */
export function blocksOf(text: string): Block[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let remainingCells = MAX_TABLE_CELLS;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const fence = OPEN_FENCE.exec(line);
    if (fence !== null) {
      const marker = fence[1] ?? "```";
      const lang = (fence[2] ?? "").trim();
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !isClosingFence(lines[i] ?? "", marker)) body.push(lines[i++] ?? "");
      i += 1;
      blocks.push(
        lang !== "" ? { kind: "code", lang, text: body.join("\n") } : { kind: "code", text: body.join("\n") },
      );
      continue;
    }
    if (line.trim() === "") {
      i += 1;
      continue;
    }
    if (isTableStart(lines, i)) {
      const start = i;
      const headers = splitTableRow(lines[i] ?? "", false) ?? [];
      const alignments = parseTableAlignments(lines[i + 1] ?? "", headers.length) ?? [];
      const cols = headers.length;
      let j = i + 2;
      const rawRows: string[][] = [];
      let exceeded = cols > remainingCells;
      while (j < lines.length) {
        const next = lines[j] ?? "";
        if (next.trim() === "" || breaksTable(next)) break;
        const cells = splitTableRow(next, false);
        if (cells === null) break;
        if (!exceeded) {
          if ((rawRows.length + 2) * cols > remainingCells) {
            exceeded = true;
            rawRows.length = 0;
          } else {
            rawRows.push(cells);
          }
        }
        j += 1;
      }
      if (exceeded) {
        blocks.push({ kind: "paragraph", lines: lines.slice(start, j) });
      } else {
        remainingCells -= (rawRows.length + 1) * cols;
        const rows = rawRows.map((cells) => headers.map((_, col) => cells[col] ?? ""));
        blocks.push({ kind: "table", headers, alignments, rows });
      }
      i = j;
      continue;
    }
    const take = (pattern: RegExp) => {
      const taken: string[] = [];
      while (i < lines.length) {
        const match = pattern.exec(lines[i] ?? "");
        if (match === null) break;
        taken.push(match[1] ?? "");
        i += 1;
      }
      return taken;
    };
    if (QUOTED.test(line)) blocks.push({ kind: "quote", lines: take(QUOTED) });
    else if (BULLET.test(line) || NUMBERED.test(line)) {
      const ordered = !BULLET.test(line);
      const pattern = ordered ? NUMBERED : BULLET;
      const parsed: TaskItem[] = [];
      let hasTask = false;
      while (i < lines.length) {
        const itemMatch = pattern.exec(lines[i] ?? "");
        if (itemMatch === null) break;
        const body = itemMatch[1] ?? "";
        const taskMatch = TASK_MARK.exec(body);
        if (taskMatch !== null) {
          hasTask = true;
          parsed.push({ checked: (taskMatch[1] ?? " ").toLowerCase() === "x", text: taskMatch[2] ?? "" });
        } else {
          parsed.push({ text: body });
        }
        i += 1;
      }
      if (hasTask) {
        blocks.push(
          ordered ? { kind: "taskList", ordered: true, items: parsed } : { kind: "taskList", items: parsed },
        );
      } else {
        blocks.push({ kind: "list", ordered, items: parsed.map((item) => item.text) });
      }
    } else {
      const taken: string[] = [];
      while (i < lines.length) {
        const next = lines[i] ?? "";
        if (
          next.trim() === "" ||
          OPEN_FENCE.test(next) ||
          QUOTED.test(next) ||
          BULLET.test(next) ||
          NUMBERED.test(next) ||
          isTableStart(lines, i)
        )
          break;
        taken.push(next);
        i += 1;
      }
      blocks.push({ kind: "paragraph", lines: taken });
    }
  }
  return blocks;
}

export type Inline =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong" | "em" | "strike"; children: Inline[] }
  | { kind: "link"; href: string; children: Inline[] }
  | { kind: "mention"; handle: string };

// The first of these to match at a position wins; backtick code spans are parsed first in inlineOf.
const INLINE: { pattern: RegExp; make: (match: RegExpExecArray) => Inline }[] = [
  {
    pattern: /\[([^\]\n]+)\]\(([^)\s]+)\)/y,
    make: (m) => ({ kind: "link", href: m[2] ?? "", children: inlineOf(m[1] ?? "") }),
  },
  {
    pattern: /\*\*(?=\S)([^\n]*?\S)\*\*/y,
    make: (m) => ({ kind: "strong", children: inlineOf(m[1] ?? "") }),
  },
  { pattern: /~~(?=\S)([^\n]*?\S)~~/y, make: (m) => ({ kind: "strike", children: inlineOf(m[1] ?? "") }) },
  { pattern: /[*_](?=\S)([^*_\n]*?\S)[*_]/y, make: (m) => ({ kind: "em", children: inlineOf(m[1] ?? "") }) },
  {
    pattern: /https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"]/y,
    make: (m) => ({ kind: "link", href: m[0], children: [{ kind: "text", text: m[0] }] }),
  },
  {
    pattern: /@([A-Za-z0-9][A-Za-z0-9_.-]*[A-Za-z0-9_]|[A-Za-z0-9])/y,
    make: (m) => ({ kind: "mention", handle: m[1] ?? "" }),
  },
];

/** Whether the character before `at` lets an emphasis or a mention start there. */
const startsWord = (text: string, at: number) => at === 0 || /[\s([{>"'*_~]/.test(text[at - 1] ?? "");

/** The inline pieces of one line. */
export function inlineOf(text: string): Inline[] {
  const out: Inline[] = [];
  let plain = "";
  let at = 0;
  const flush = () => {
    if (plain !== "") out.push({ kind: "text", text: plain });
    plain = "";
  };
  outer: while (at < text.length) {
    if (text[at] === "`") {
      let tickLen = 0;
      while (at + tickLen < text.length && text[at + tickLen] === "`") tickLen += 1;
      const closeAt = findClosingBackticks(text, at + tickLen, tickLen);
      if (closeAt !== -1) {
        flush();
        let inner = text.slice(at + tickLen, closeAt);
        if (inner.length >= 2 && inner.startsWith(" ") && inner.endsWith(" ") && inner.trim() !== "") {
          inner = inner.slice(1, -1);
        }
        out.push({ kind: "code", text: inner });
        at = closeAt + tickLen;
        continue;
      }
      plain += text.slice(at, at + tickLen);
      at += tickLen;
      continue;
    }
    for (const { pattern, make } of INLINE) {
      const char = text[at];
      const wordy = char === "@" || char === "*" || char === "_" || char === "~";
      if (wordy && !startsWord(text, at)) continue;
      pattern.lastIndex = at;
      const match = pattern.exec(text);
      if (match === null) continue;
      flush();
      // The end is read before `make`: building the inside parses again with the same patterns.
      const end = at + match[0].length;
      out.push(make(match));
      at = end;
      continue outer;
    }
    plain += text[at];
    at += 1;
  }
  flush();
  return out;
}

/** Whether a URL may become an anchor: strictly http:, https:, or mailto: with no control chars. */
export function isSafeHref(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === "" || hasControlChar(trimmed)) return false;
  if (/^mailto:/i.test(trimmed)) return trimmed.length > "mailto:".length && !/\s/.test(trimmed);
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export type MentionLookup = (handle: string) => { name: string; kind: "agent" | "person" } | undefined;

function inlinePiece(piece: Inline, mention: MentionLookup): ReactNode {
  switch (piece.kind) {
    case "text":
      return piece.text;
    case "code":
      return <code>{piece.text}</code>;
    case "strong":
      return <strong>{renderInline(piece.children, mention)}</strong>;
    case "em":
      return <em>{renderInline(piece.children, mention)}</em>;
    case "strike":
      return <s>{renderInline(piece.children, mention)}</s>;
    case "link":
      return isSafeHref(piece.href) ? (
        <a href={piece.href.trim()} target="_blank" rel="noopener noreferrer nofollow">
          {renderInline(piece.children, mention)}
        </a>
      ) : (
        renderInline(piece.children, mention)
      );
    case "mention": {
      const found = mention(piece.handle);
      if (found === undefined) return `@${piece.handle}`;
      return (
        <span className="chat-mention" data-kind={found.kind} title={found.name}>
          @{piece.handle}
        </span>
      );
    }
  }
}

function renderInline(pieces: Inline[], mention: MentionLookup): ReactNode[] {
  return pieces.map((piece, index) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of a message never move.
    <Fragment key={`${piece.kind}-${index}`}>{inlinePiece(piece, mention)}</Fragment>
  ));
}

function lines(texts: string[], mention: MentionLookup): ReactNode[] {
  return texts.flatMap((text, index) => [
    // biome-ignore lint/suspicious/noArrayIndexKey: the lines of a message never move.
    index > 0 ? <br key={`br-${index}`} /> : null,
    // biome-ignore lint/suspicious/noArrayIndexKey: the lines of a message never move.
    <Fragment key={`line-${index}`}>{renderInline(inlineOf(text), mention)}</Fragment>,
  ]);
}

function blockElement(block: Block, mention: MentionLookup, codeLabels?: CodeBlockLabels): ReactNode {
  switch (block.kind) {
    case "paragraph":
      return <p>{lines(block.lines, mention)}</p>;
    case "quote":
      return <blockquote>{lines(block.lines, mention)}</blockquote>;
    case "code":
      return <CodeBlock code={block.text} lang={block.lang} labels={codeLabels} />;
    case "taskList": {
      const List = block.ordered ? "ol" : "ul";
      return (
        <List className={block.ordered ? "chat-tasks chat-tasks--ordered" : "chat-tasks"}>
          {block.items.map((item, at) =>
            item.checked === undefined ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: the items of a message never move.
              <li key={at}>{renderInline(inlineOf(item.text), mention)}</li>
            ) : (
              // biome-ignore lint/suspicious/noArrayIndexKey: the task items of a message never move.
              <li key={at} className="chat-task" data-checked={item.checked || undefined}>
                <span className="chat-task__row">
                  <input
                    type="checkbox"
                    className="chat-task__box"
                    checked={item.checked}
                    disabled
                    readOnly
                    aria-label={item.text}
                  />
                  <span className="chat-task__text">{renderInline(inlineOf(item.text), mention)}</span>
                </span>
              </li>
            ),
          )}
        </List>
      );
    }
    case "table":
      return (
        <div className="chat-table-wrap">
          <table className="chat-table">
            <thead>
              <tr>
                {block.headers.map((header, col) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: table columns of a message never move.
                  <th key={col} scope="col" data-align={block.alignments[col] ?? undefined}>
                    {renderInline(inlineOf(header), mention)}
                  </th>
                ))}
              </tr>
            </thead>
            {block.rows.length > 0 && (
              <tbody>
                {block.rows.map((row, rowIndex) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: table rows of a message never move.
                  <tr key={rowIndex}>
                    {block.headers.map((_, col) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: table cells of a message never move.
                      <td key={col} data-align={block.alignments[col] ?? undefined}>
                        {renderInline(inlineOf(row[col] ?? ""), mention)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            )}
          </table>
        </div>
      );
    case "list": {
      const List = block.ordered ? "ol" : "ul";
      return (
        <List>
          {block.items.map((item, at) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the items of a message never move.
            <li key={at}>{renderInline(inlineOf(item), mention)}</li>
          ))}
        </List>
      );
    }
  }
}

export function MessageBody({
  text,
  mention,
  codeLabels,
}: {
  text: string;
  mention: MentionLookup;
  codeLabels?: CodeBlockLabels;
}) {
  return (
    <div className="chat-body">
      {blocksOf(text).map((block, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the blocks of a message never move.
        <Fragment key={`${block.kind}-${index}`}>{blockElement(block, mention, codeLabels)}</Fragment>
      ))}
    </div>
  );
}
