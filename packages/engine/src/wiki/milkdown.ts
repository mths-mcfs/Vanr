// Wiki editor schema on Milkdown 7 (ProseMirror + remark), the same in the browser and on the server.
// The markdown is the source of truth and the round trip md → editor → md must not change the text.
// What plain markdown does not know becomes a first-class node/mark or an atom that comes out identical:
// - `highlight` mark: ==highlighted text==;
// - `toggle` / `toggle_summary`: <details><summary>...</summary>\n\n...\n\n</details>;
// - `wiki_mention`: opaque entity reference @(vanr:<kind>:<id>);
// - `wiki_link`: [[target]], [[target|text]], [[target#Heading]], [[target#^block]], ![[embed]];
// - `wiki_raw`: %%comment%%, [!callout], $math$, #tag, ^block id, link reference and
//   definition (`[x][ref]`, `[ref]: url`), a lone `<br>`, $$ and %% blocks.
import { remarkStringifyOptionsCtx } from "@milkdown/kit/core";
import type { Ctx, MilkdownPlugin } from "@milkdown/kit/ctx";
import { commonmark, syncHeadingIdPlugin } from "@milkdown/kit/preset/commonmark";
import {
  extendListItemSchemaForTask,
  gfm,
  tableCellSchema,
  tableHeaderSchema,
} from "@milkdown/kit/preset/gfm";
import { Plugin } from "@milkdown/kit/prose/state";
import type { RemarkPluginRaw } from "@milkdown/kit/transformer";
import { $markSchema, $nodeSchema, $prose, $remark, type GetNodeSchema } from "@milkdown/kit/utils";
import { parseLinkInner } from "./links";
import { formatWikiMention, isValidMentionId, isWikiMentionKind, parseWikiMention } from "./mentions";
import {
  encodeToggleSummary,
  groupToggleItems,
  indexOfAsciiIgnoreCase,
  MAX_TOGGLE_DEPTH,
  type ToggleOpenMatch,
} from "./toggle";

export { WIKI_EDITOR_SCHEMA_VERSION } from "./schema-version";

export type RawKind = "comment" | "mark" | "callout" | "math" | "tag" | "block" | "ref" | "html";

/** Inline snippets kept as atoms. Order matters: links before everything else. */
export const INLINE_RAW =
  /!?\[\[[^\]\n]+?\]\]|%%[^\n]*?%%|\[![A-Za-z-]+\][+-]?|\$(?=\S)[^$\n]*?\S\$(?!\d)|(?<=^|\s)#[\p{L}\p{N}_/-]*\p{L}[\p{L}\p{N}_/-]*|(?<=\s)\^[A-Za-z0-9-]+(?=\s*$)/mu;

/**
 * A whole paragraph that is a raw block: $$ math $$, a multi-line %% comment %%, or a paragraph with an
 * HTML tag split over more than one line (the indentation of the inner lines would be lost). The same
 * as `/^(?:\$\$[\s\S]*?\$\$|%%[\s\S]*?%%)\s*$|<[A-Za-z][\w-]*\s[^<>]*\n[^<>]*>/`, in one pass: that
 * expression backtracks over every line break of an unclosed tag (quadratic in the paragraph).
 */
export function isBlockRaw(text: string): boolean {
  const trimmed = text.trimEnd();
  for (const fence of ["$$", "%%"])
    if (trimmed.length >= 4 && trimmed.startsWith(fence) && trimmed.endsWith(fence)) return true;
  // `<tag` then one space; then up to the first `<` or `>`: a `>` there with a line break before it.
  const word = /[\w-]/;
  for (let i = text.indexOf("<"); i >= 0; ) {
    let j = i + 1;
    if (!/[A-Za-z]/.test(text[j] ?? "")) {
      i = text.indexOf("<", j);
      continue;
    }
    j++;
    while (j < text.length && word.test(text[j] as string)) j++;
    if (!/\s/.test(text[j] ?? "")) {
      i = text.indexOf("<", j);
      continue;
    }
    let broken = false;
    for (j++; j < text.length && text[j] !== "<" && text[j] !== ">"; j++) if (text[j] === "\n") broken = true;
    if (text[j] === ">" && broken) return true;
    i = text.indexOf("<", j);
  }
  return false;
}

export function rawKind(raw: string): RawKind | "link" {
  if (raw.startsWith("[[") || raw.startsWith("![[")) return "link";
  if (raw.startsWith("%%")) return "comment";
  if (raw.startsWith("==")) return "mark";
  if (raw.startsWith("[!")) return "callout";
  if (raw.startsWith("$")) return "math";
  if (raw.startsWith("#")) return "tag";
  if (raw.startsWith("^")) return "block";
  if (raw.startsWith("<")) return "html";
  return "ref";
}

type MdPos = {
  start: { line?: number; column?: number; offset?: number };
  end: { line?: number; column?: number; offset?: number };
};

type MdNode = {
  type: string;
  value?: string;
  summary?: string;
  kind?: string;
  id?: string;
  children?: MdNode[];
  position?: MdPos;
};

const atom = (raw: string): MdNode =>
  rawKind(raw) === "link" ? { type: "wikiLink", value: raw } : { type: "wikiRaw", value: raw };

// ---- Micromark highlight (`==text==`) helpers (O(N) resolver + GFM autolink boundary reservation).

const UNICODE_WS = /\s/;

function isWsOrEof(code: number | null): boolean {
  if (code === null || code <= 0) return true;
  if (code < 128) return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
  return UNICODE_WS.test(String.fromCodePoint(code));
}

type MicromarkPoint = {
  line: number;
  column: number;
  offset: number;
  _index: number;
  _bufferIndex: number;
};
type MicromarkToken = {
  type: string;
  start: MicromarkPoint;
  end: MicromarkPoint;
  _open?: boolean;
  _close?: boolean;
};
type MicromarkEvent = ["enter" | "exit", MicromarkToken, unknown];
type MicromarkResolver = (events: MicromarkEvent[], context: MicromarkContext) => MicromarkEvent[];
type MicromarkContext = {
  previous: number | null;
  events: MicromarkEvent[];
  sliceSerialize(token: MicromarkToken): string;
  parser: { constructs: { insideSpan: { null?: { resolveAll?: MicromarkResolver }[] } } };
};

function advancePointInChunk(start: MicromarkPoint, delta: number): MicromarkPoint {
  const startBuf = start._bufferIndex < 0 ? 0 : start._bufferIndex;
  return {
    line: start.line,
    column: start.column + delta,
    offset: start.offset + delta,
    _index: start._index,
    _bufferIndex: startBuf + delta,
  };
}

function runResolvers(
  constructs: readonly { resolveAll?: MicromarkResolver }[],
  events: MicromarkEvent[],
  context: MicromarkContext,
): MicromarkEvent[] {
  const called: MicromarkResolver[] = [];
  let out = events;
  for (const c of constructs) {
    if (c.resolveAll && !called.includes(c.resolveAll)) {
      out = c.resolveAll(out, context);
      called.push(c.resolveAll);
    }
  }
  return out;
}

function resolveAllHighlight(events: MicromarkEvent[], context: MicromarkContext): MicromarkEvent[] {
  const out: MicromarkEvent[] = [];
  // Stack of exit-event indices in `out` for unmatched opening `==` sequences (keeps matching O(N)).
  const openers: number[] = [];

  const closeHighlight = (closeTok: MicromarkToken) => {
    const open = openers.pop();
    if (open === undefined) return;
    const openEv = out[open];
    if (!openEv) return;
    const openTok = openEv[1];
    openTok.type = "wikiHighlightSequence";
    closeTok.type = "wikiHighlightSequence";
    const highlight: MicromarkToken = {
      type: "wikiHighlight",
      start: { ...openTok.start },
      end: { ...closeTok.end },
    };
    const text: MicromarkToken = {
      type: "wikiHighlightText",
      start: { ...openTok.end },
      end: { ...closeTok.start },
    };
    const middleRaw = out.slice(open + 1);
    out.length = open - 1;
    const insideSpan = context.parser.constructs.insideSpan.null;
    const middle = insideSpan ? runResolvers(insideSpan, middleRaw, context) : middleRaw;
    out.push(
      ["enter", highlight, context],
      ["enter", openTok, context],
      ["exit", openTok, context],
      ["enter", text, context],
    );
    for (const m of middle) out.push(m);
    out.push(
      ["exit", text, context],
      ["enter", closeTok, context],
      ["exit", closeTok, context],
      ["exit", highlight, context],
    );
  };

  for (let index = 0; index < events.length; index++) {
    const ev = events[index];
    if (!ev) continue;

    // Reserve a trailing `==` swallowed by a GFM literal autolink (`==https://example.com==`) when a
    // highlight opener is waiting to close, leaving standalone URLs ending in `==` untouched.
    if (
      openers.length > 0 &&
      ev[0] === "enter" &&
      ev[1].type === "literalAutolink" &&
      index + 3 < events.length
    ) {
      const innerEnter = events[index + 1];
      const innerExit = events[index + 2];
      const outerExit = events[index + 3];
      if (
        innerEnter?.[0] === "enter" &&
        (innerEnter[1].type === "literalAutolinkHttp" || innerEnter[1].type === "literalAutolinkWww") &&
        innerExit?.[0] === "exit" &&
        innerExit[1] === innerEnter[1] &&
        outerExit?.[0] === "exit" &&
        outerExit[1] === ev[1]
      ) {
        const innerTok = innerEnter[1];
        const raw = context.sliceSerialize(innerTok);
        const sameChunk =
          innerTok.start.line === innerTok.end.line &&
          (innerTok.end._index === innerTok.start._index ||
            (innerTok.end._index === innerTok.start._index + 1 && innerTok.end._bufferIndex === -1));
        if (sameChunk && raw.endsWith("==") && !raw.endsWith("===")) {
          const topOpen = openers[openers.length - 1] ?? -1;
          // Collect unmatched inner emphasis/strikethrough openers inside the active highlight so
          // `==**https://example.com**==` splits both `**` and `==` off the autolink URL.
          const innerOpeners: {
            type: "attentionSequence" | "strikethroughSequenceTemporary";
            text: string;
          }[] = [];
          for (let k = topOpen + 1; k < out.length; k++) {
            const prevEv = out[k];
            if (prevEv?.[0] !== "exit") continue;
            const prevType = prevEv[1].type;
            if (prevType === "attentionSequence" || prevType === "strikethroughSequenceTemporary") {
              const seq = context.sliceSerialize(prevEv[1]);
              if (
                prevEv[1]._close &&
                innerOpeners.length > 0 &&
                innerOpeners[innerOpeners.length - 1]?.text === seq
              ) {
                innerOpeners.pop();
              } else if (prevEv[1]._open) {
                innerOpeners.push({ type: prevType, text: seq });
              }
            }
          }

          let trimmed = raw.slice(0, -2);
          const innerClosers: {
            type: "attentionSequence" | "strikethroughSequenceTemporary";
            startOffset: number;
            endOffset: number;
          }[] = [];
          while (innerOpeners.length > 0) {
            let matchedIdx = -1;
            for (let idx = 0; idx < innerOpeners.length; idx++) {
              const candidate = innerOpeners[idx];
              if (
                !candidate ||
                trimmed.length <= candidate.text.length ||
                !trimmed.endsWith(candidate.text)
              ) {
                continue;
              }
              const beforeIdx = trimmed.length - candidate.text.length - 1;
              if (beforeIdx >= 0 && trimmed.charCodeAt(beforeIdx) === candidate.text.charCodeAt(0)) continue;
              matchedIdx = idx;
              break;
            }
            if (matchedIdx < 0) break;
            const matched = innerOpeners.splice(matchedIdx, 1)[0];
            if (!matched) break;
            const endOffset = trimmed.length;
            const startOffset = endOffset - matched.text.length;
            innerClosers.push({ type: matched.type, startOffset, endOffset });
            trimmed = trimmed.slice(0, startOffset);
          }
          innerClosers.reverse();

          const validTrimmed =
            innerTok.type === "literalAutolinkHttp"
              ? trimmed.indexOf("://") >= 0 && trimmed.indexOf("://") + 3 < trimmed.length
              : trimmed.length > 4;
          if (validTrimmed) {
            const oldEnd = { ...innerTok.end };
            const urlEnd = advancePointInChunk(innerTok.start, trimmed.length);
            const hlStart = advancePointInChunk(innerTok.start, raw.length - 2);
            innerTok.end = { ...urlEnd };
            ev[1].end = { ...urlEnd };
            out.push(ev, innerEnter, innerExit, outerExit);
            for (const closer of innerClosers) {
              const delimTok: MicromarkToken = {
                type: closer.type,
                start: advancePointInChunk(innerTok.start, closer.startOffset),
                end: advancePointInChunk(innerTok.start, closer.endOffset),
                _close: true,
                _open: false,
              };
              out.push(["enter", delimTok, context], ["exit", delimTok, context]);
            }
            closeHighlight({
              type: "wikiHighlightSequence",
              start: hlStart,
              end: oldEnd,
              _close: true,
            });
            index += 3;
            continue;
          }
        }
      }
    }

    if (
      ev[0] === "enter" &&
      ev[1].type === "wikiHighlightSequenceTemporary" &&
      ev[1]._close &&
      openers.length > 0 &&
      events[index + 1]?.[0] === "exit" &&
      events[index + 1]?.[1] === ev[1]
    ) {
      closeHighlight(ev[1]);
      index++;
      continue;
    }

    out.push(ev);
    if (ev[0] === "exit" && ev[1].type === "wikiHighlightSequenceTemporary" && ev[1]._open) {
      openers.push(out.length - 1);
    }
  }

  for (const ev of out) {
    if (ev[1].type === "wikiHighlightSequenceTemporary") ev[1].type = "data";
  }
  // Mutate `events` in place because micromark's top-level subtokenizer keeps the original array reference.
  events.length = 0;
  for (const ev of out) events.push(ev);
  return events;
}

const CONSTRUCTS_WITHOUT_INLINE = [
  "autolink",
  "destinationLiteral",
  "destinationRaw",
  "reference",
  "titleQuote",
  "titleApostrophe",
];

type ToMdState = {
  bulletLastUsed?: string;
  createTracker(info: unknown): { move(v: string): string; current(): Record<string, unknown> };
  enter(name: string): () => void;
  containerPhrasing(node: unknown, info: Record<string, unknown>): string;
  containerFlow(node: unknown, info: unknown): string;
};

const highlightHandler = Object.assign(
  (node: MdNode, _parent: unknown, state: ToMdState, info: unknown) => {
    const tracker = state.createTracker(info);
    const exit = state.enter("wikiHighlight");
    const open = tracker.move("==");
    const inner = state.containerPhrasing(node, {
      ...tracker.current(),
      before: "=",
      after: "=",
    });
    const close = tracker.move("==");
    exit();
    return inner ? `${open}${inner}${close}` : "";
  },
  { peek: () => "=" },
);

const toggleHandler = Object.assign(
  (node: MdNode, _parent: unknown, state: ToMdState, info: unknown) => {
    const summary = encodeToggleSummary(String(node.summary ?? ""));
    const open = `<details><summary>${summary}</summary>`;
    const close = "</details>";
    if (!node.children || node.children.length === 0) return `${open}\n\n${close}`;
    const exit = state.enter("wikiToggle");
    state.bulletLastUsed = undefined;
    const body = state.containerFlow(node, info);
    state.bulletLastUsed = undefined;
    exit();
    return body ? `${open}\n\n${body}\n\n${close}` : `${open}\n\n${close}`;
  },
  { peek: () => "<" },
);

function makeToggleSummaryNode(src: string, open: MdNode, match: ToggleOpenMatch): MdNode {
  const baseStart = open.position?.start.offset;
  const baseEnd = open.position?.end.offset;
  if (baseStart !== undefined && baseEnd !== undefined) {
    const slice = src.slice(baseStart, baseEnd);
    let tagStart = match.summaryTagStart;
    let tagEnd = match.summaryTagEnd;
    let textStart = match.summaryTextStart;
    let textEnd = match.summaryTextEnd;
    if (slice !== (open.value ?? "")) {
      const sOpen = indexOfAsciiIgnoreCase(slice, "<summary>");
      const sClose = sOpen >= 0 ? indexOfAsciiIgnoreCase(slice, "</summary>", sOpen + 9) : -1;
      if (sOpen >= 0 && sClose >= 0) {
        tagStart = sOpen;
        textStart = sOpen + 9;
        textEnd = sClose;
        tagEnd = sClose + 10;
      }
    }
    return {
      type: "wikiToggleSummary",
      children: match.summary
        ? [
            {
              type: "text",
              value: match.summary,
              position: { start: { offset: baseStart + textStart }, end: { offset: baseStart + textEnd } },
            },
          ]
        : [],
      position: { start: { offset: baseStart + tagStart }, end: { offset: baseStart + tagEnd } },
    };
  }
  return {
    type: "wikiToggleSummary",
    children: match.summary ? [{ type: "text", value: match.summary }] : [],
  };
}

/**
 * A remark plugin that runs before commonmark: parses `highlight` (`==...==`), opaque `wiki_mention`
 * (`@(vanr:<kind>:<id>)`), grouped `toggle` blocks (`<details><summary>...</summary>`), and replaces
 * syntax Milkdown does not know with `wikiLink`/`wikiRaw` nodes holding the original text.
 */
export function remarkWikiSyntax(this: ThisParameterType<RemarkPluginRaw<unknown>>) {
  // Consume raw source as an HTML token, before CommonMark decodes escapes or parses marks.
  const inline = new RegExp(`^(?:${INLINE_RAW.source})$`, "mu");
  const data = this.data() as {
    micromarkExtensions?: Record<string, unknown>[];
    fromMarkdownExtensions?: Record<string, unknown>[];
    toMarkdownExtensions?: Record<string, unknown>[];
  };
  data.micromarkExtensions ??= [];
  data.fromMarkdownExtensions ??= [];
  data.toMarkdownExtensions ??= [];

  type State = (code: number | null) => State | undefined;
  type Effects = {
    enter(type: string): MicromarkToken;
    exit(type: string): MicromarkToken;
    consume(code: number | null): void;
  };

  const rawConstruct = {
    name: "wikiRaw",
    tokenize(effects: Effects, ok: State, nok: State) {
      let raw = "";
      let suffix = "";
      let prefix = "";
      let close = "";
      return start;
      function start(code: number | null): State | undefined {
        const c = String.fromCharCode(code ?? 0);
        prefix = c === "!" ? "![[" : c === "\\" ? "\\[[" : c === "[" ? "[[" : c === "$" ? "$" : c + c;
        close = prefix.endsWith("[[") ? "]]" : prefix;
        effects.enter("htmlText");
        return read(code);
      }
      function read(code: number | null): State | undefined {
        const c = code === -2 ? "\t" : String.fromCharCode(code ?? 0);
        if (raw.length >= prefix.length + close.length && suffix === close) {
          if (close === "$" && /\d/.test(c)) return nok(code);
          if (raw.startsWith("\\[[") || inline.test(raw)) {
            effects.exit("htmlText");
            return ok(code);
          }
          return nok(code);
        }
        if (code === null || code < -2) return nok(code);
        if (code === -1) {
          effects.consume(code);
          return read;
        }
        if (raw === "[" && c === "!") {
          prefix = "[!";
          close = "]";
        }
        if (raw.length < prefix.length) {
          if (c !== prefix[raw.length]) return nok(code);
        } else if (close === "]" && c !== "]" && !/[A-Za-z-]/.test(c)) return nok(code);
        else if (c === "[" && close === "]]" && raw.length > prefix.length && suffix.endsWith("["))
          return nok(code);
        raw += c;
        suffix = (suffix + c).slice(-close.length);
        effects.consume(code);
        return read;
      }
    },
  };

  const highlightConstruct = {
    name: "wikiHighlight",
    tokenize(this: MicromarkContext, effects: Effects, ok: State, nok: State) {
      const previous = this.previous;
      const events = this.events;
      let size = 0;
      return start;
      function start(code: number | null): State | undefined {
        if (previous === 61 && events[events.length - 1]?.[1].type !== "characterEscape") return nok(code);
        effects.enter("wikiHighlightSequenceTemporary");
        return more(code);
      }
      function more(code: number | null): State | undefined {
        if (code === 61) {
          if (size > 1) return nok(code);
          effects.consume(code);
          size++;
          return more;
        }
        if (size !== 2) return nok(code);
        const token = effects.exit("wikiHighlightSequenceTemporary");
        token._open = !isWsOrEof(code);
        token._close = !isWsOrEof(previous);
        return ok(code);
      }
    },
    resolveAll: resolveAllHighlight,
  };

  const MENTION_PREFIX = "@(vanr:";
  const mentionConstruct = {
    name: "wikiMention",
    tokenize(effects: Effects, ok: State, nok: State) {
      let raw = "";
      return start;
      function start(code: number | null): State | undefined {
        if (code !== 64) return nok(code);
        effects.enter("wikiMention");
        effects.consume(code);
        raw = "@";
        return readPrefix;
      }
      function readPrefix(code: number | null): State | undefined {
        if (raw.length < MENTION_PREFIX.length) {
          if (code === null || code < 0 || String.fromCharCode(code) !== MENTION_PREFIX[raw.length]) {
            return nok(code);
          }
          raw += MENTION_PREFIX[raw.length];
          effects.consume(code);
          return readPrefix;
        }
        return readBody(code);
      }
      function readBody(code: number | null): State | undefined {
        if (code === 41) {
          raw += ")";
          if (!parseWikiMention(raw)) return nok(code);
          effects.consume(code);
          effects.exit("wikiMention");
          return ok;
        }
        if (code === null || code < 0 || raw.length >= 160) return nok(code);
        const ch = String.fromCharCode(code);
        if (!/[A-Za-z0-9_.:-]/.test(ch)) return nok(code);
        raw += ch;
        effects.consume(code);
        return readBody;
      }
    },
  };

  data.micromarkExtensions.push({
    text: {
      33: rawConstruct,
      36: rawConstruct,
      37: rawConstruct,
      61: highlightConstruct,
      64: mentionConstruct,
      91: rawConstruct,
      92: rawConstruct,
    },
    insideSpan: { null: [highlightConstruct] },
    attentionMarkers: { null: [61] },
  });

  data.fromMarkdownExtensions.push({
    canContainEols: ["wikiHighlight"],
    enter: {
      wikiHighlight(this: { enter(node: MdNode, token: unknown): void }, token: unknown) {
        this.enter({ type: "wikiHighlight", children: [] }, token);
      },
      wikiMention(
        this: { enter(node: MdNode, token: unknown): void; sliceSerialize(token: unknown): string },
        token: unknown,
      ) {
        const raw = this.sliceSerialize(token);
        const parsed = parseWikiMention(raw);
        this.enter(
          {
            type: "wikiMention",
            value: raw,
            ...(parsed ? { kind: parsed.kind, id: parsed.id } : {}),
          },
          token,
        );
      },
    },
    exit: {
      wikiHighlight(this: { exit(token: unknown): void }, token: unknown) {
        this.exit(token);
      },
      wikiMention(this: { exit(token: unknown): void }, token: unknown) {
        this.exit(token);
      },
    },
  });

  data.toMarkdownExtensions.push({
    handlers: {
      wikiHighlight: highlightHandler,
      wikiToggle: toggleHandler,
    },
    unsafe: [
      {
        character: "=",
        before: "^|[^=]",
        after: "=[^=\\s]",
        inConstruct: "phrasing",
        notInConstruct: CONSTRUCTS_WITHOUT_INLINE,
      },
      {
        character: "=",
        before: "^=",
        inConstruct: "phrasing",
        notInConstruct: CONSTRUCTS_WITHOUT_INLINE,
      },
      {
        character: "=",
        after: "=$",
        inConstruct: "phrasing",
        notInConstruct: CONSTRUCTS_WITHOUT_INLINE,
      },
      {
        character: "@",
        after: "\\(vanr:",
        inConstruct: "phrasing",
        notInConstruct: CONSTRUCTS_WITHOUT_INLINE,
      },
    ],
  });

  const INLINE_ATOM_TYPES = new Set(["wikiLink", "wikiMention", "wikiRaw", "html", "image", "break"]);
  const MENTION_WRAPPER_TYPES = new Set(["link", "strong", "emphasis", "delete"]);
  const hasDescendant = (root: MdNode, predicate: (n: MdNode) => boolean): boolean => {
    const stack: MdNode[] = [...(root.children ?? [])];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur) continue;
      if (predicate(cur)) return true;
      if (cur.children) {
        for (const ch of cur.children) stack.push(ch);
      }
    }
    return false;
  };

  type ContainerPrefix = { quotes: number; indent: number };
  const NO_PREFIX: ContainerPrefix = { quotes: 0, indent: 0 };
  const containerPrefixOf = (src: string, offset: number): ContainerPrefix => {
    const lead = src.slice(src.lastIndexOf("\n", offset - 1) + 1, offset);
    const quotes = lead.match(/>/g)?.length ?? 0;
    const indent = lead
      .replace(/[-+*]|\d+[.)]/g, (m) => " ".repeat(m.length))
      .replace(/[ \t]*>[ \t]?/g, "").length;
    return { quotes, indent };
  };
  const stripContainerContinuation = (slice: string, prefix: ContainerPrefix): string => {
    if (!slice.includes("\n") || (prefix.quotes === 0 && prefix.indent === 0)) return slice;
    return slice
      .split("\n")
      .map((line, i) => {
        if (!i) return line;
        let rest = line;
        for (let q = 0; q < prefix.quotes; q++) rest = rest.replace(/^[ \t]*>[ \t]?/, "");
        let removed = 0;
        while (removed < prefix.indent && rest.charCodeAt(removed) === 32) removed++;
        return removed > 0 ? rest.slice(removed) : rest;
      })
      .join("\n");
  };

  return (tree: unknown, file: unknown) => {
    const src = String(file);
    const walk = (node: MdNode, toggleDepth = 0, prefix: ContainerPrefix = NO_PREFIX) => {
      if (!node.children) return;
      const canGroupToggles = node.type === "root" || node.type === "blockquote" || node.type === "listItem";
      const flow = canGroupToggles || node.type === "wikiToggle";
      const children = canGroupToggles
        ? groupToggleItems(
            node.children,
            {
              htmlOf: (item) => (item.type === "html" ? (item.value ?? "") : null),
              createToggle: (open, match, body, close) => {
                const start = open.position?.start;
                const end = (close ?? open).position?.end;
                return {
                  type: "wikiToggle",
                  summary: match.summary,
                  children: [makeToggleSummaryNode(src, open, match), ...body],
                  ...(start && end ? { position: { start, end } } : {}),
                };
              },
            },
            Math.max(0, MAX_TOGGLE_DEPTH - toggleDepth),
          )
        : node.children;
      const out: MdNode[] = [];
      for (const child of children) {
        if (child.type === "wikiToggleSummary") {
          out.push(child);
          continue;
        }
        const a = child.position?.start.offset;
        const b = child.position?.end.offset;
        const slice = a !== undefined && b !== undefined ? src.slice(a, b) : null;
        const childPrefix =
          (child.type === "paragraph" || child.type === "heading") && a !== undefined
            ? containerPrefixOf(src, a)
            : prefix;
        if (slice !== null) {
          if (child.type === "paragraph") {
            const logical = stripContainerContinuation(slice, childPrefix);
            if (isBlockRaw(logical)) {
              out.push({
                type: "paragraph",
                children: [{ type: "wikiRaw", value: logical.trimEnd() }],
                position: child.position,
              });
              continue;
            }
          }
          if (child.type === "html" && (slice.startsWith("\\[[") || inline.test(slice))) {
            out.push(slice.startsWith("\\[[") ? { type: "wikiRaw", value: slice } : atom(slice));
            continue;
          }
          // Reference and definition: Milkdown turns them into inline links (remark-inline-links).
          if (child.type === "linkReference" || child.type === "imageReference") {
            out.push({ type: "wikiRaw", value: stripContainerContinuation(slice, prefix) });
            continue;
          }
          if (child.type === "definition") {
            out.push({
              type: "paragraph",
              children: [{ type: "wikiRaw", value: slice }],
              position: child.position,
            });
            continue;
          }
          // A lone `<br>` in a block: Milkdown reads it as an empty paragraph and writes `<br />`.
          if (flow && child.type === "html" && /^<br\s*\/?>$/i.test((child.value ?? "").trim())) {
            out.push({
              type: "paragraph",
              children: [{ type: "wikiRaw", value: child.value ?? "" }],
              position: child.position,
            });
            continue;
          }
          // y-prosemirror drops marks on inline element atoms: keep links/marks wrapping a mention opaque.
          if (
            MENTION_WRAPPER_TYPES.has(child.type) &&
            hasDescendant(child, (n) => n.type === "wikiMention")
          ) {
            out.push({
              type: "wikiRaw",
              value: stripContainerContinuation(slice, prefix),
              position: child.position,
            });
            continue;
          }
        }
        // Remaining HTML blocks/comments inside a toggle must sit inside a paragraph to match `block*`.
        if (node.type === "wikiToggle" && child.type === "html") {
          out.push({
            type: "paragraph",
            children: [child],
            position: child.position,
          });
          continue;
        }
        if (child.type === "text" && child.value) {
          let last = 0;
          // Tags and block ids cannot contain CommonMark inline markup or escapes.
          for (const m of child.value.matchAll(
            /(?<=^|\s)#[\p{L}\p{N}_/-]*\p{L}[\p{L}\p{N}_/-]*|(?<=\s)\^[A-Za-z0-9-]+(?=\s*$)/gmu,
          )) {
            const at = m.index ?? 0;
            if (at > last) out.push({ type: "text", value: child.value.slice(last, at) });
            out.push(atom(m[0]));
            last = at + m[0].length;
          }
          if (last === 0) out.push(child);
          else if (last < child.value.length) out.push({ type: "text", value: child.value.slice(last) });
          continue;
        }
        walk(child, child.type === "wikiToggle" ? toggleDepth + 1 : toggleDepth, childPrefix);
        // Keep `==...==` opaque when it wraps any inline atom (wiki_link, wiki_mention, math, image)
        // because y-prosemirror only preserves marks on text nodes.
        if (
          child.type === "wikiHighlight" &&
          slice !== null &&
          hasDescendant(child, (n) => INLINE_ATOM_TYPES.has(n.type))
        ) {
          out.push({
            type: "wikiRaw",
            value: stripContainerContinuation(slice, prefix),
            position: child.position,
          });
          continue;
        }
        out.push(child);
      }
      node.children = out;
    };
    walk(tree as MdNode);
  };
}

const wikiSyntax = $remark("wikiSyntax", () => remarkWikiSyntax);

/** The link label on screen: the link text, or the target with the anchor. */
export function linkLabel(raw: string): string {
  const inner = raw.replace(/^!?\[\[|\]\]$/g, "");
  const { target, anchor, linkText } = parseLinkInner(inner);
  if (linkText) return linkText;
  if (!target && anchor) return anchor;
  return anchor ? `${target} › ${anchor}` : target;
}

export const highlightMark = $markSchema("highlight", () => ({
  priority: 45,
  parseDOM: [{ tag: "mark" }, { tag: "span.wiki-raw--mark" }],
  toDOM: () => ["mark", { class: "wiki-highlight" }, 0],
  parseMarkdown: {
    match: (n) => n.type === "wikiHighlight",
    runner: (state, n, markType) => {
      state.openMark(markType);
      state.next(n.children);
      state.closeMark(markType);
    },
  },
  toMarkdown: {
    match: (m) => m.type.name === "highlight",
    runner: (state, m) => {
      state.withMark(m, "wikiHighlight");
    },
  },
}));

export const wikiLinkNode = $nodeSchema("wiki_link", () => ({
  group: "inline",
  inline: true,
  atom: true,
  attrs: { raw: { default: "" } },
  toDOM: (node) => {
    const raw = String(node.attrs.raw);
    const embed = raw.startsWith("!");
    const { target, anchor } = parseLinkInner(raw.replace(/^!?\[\[|\]\]$/g, ""));
    return [
      "span",
      {
        class: embed ? "wiki-link wiki-link--embed" : "wiki-link",
        "data-raw": raw,
        "data-target": target,
        "data-anchor": anchor ?? "",
      },
      linkLabel(raw),
    ];
  },
  parseDOM: [
    {
      tag: "span.wiki-link[data-raw]",
      getAttrs: (dom) => ({
        raw: (dom as { getAttribute(name: string): string | null }).getAttribute("data-raw") ?? "",
      }),
    },
  ],
  parseMarkdown: {
    match: (n) => n.type === "wikiLink",
    runner: (state, n, type) => {
      state.addNode(type, { raw: String(n.value ?? "") });
    },
  },
  toMarkdown: {
    match: (n) => n.type.name === "wiki_link",
    runner: (state, n) => {
      state.addNode("wikiRaw", undefined, String(n.attrs.raw));
    },
  },
}));

export const wikiMentionNode = $nodeSchema("wiki_mention", () => ({
  group: "inline",
  inline: true,
  atom: true,
  attrs: {
    kind: { default: "person" },
    id: { default: "" },
  },
  toDOM: (node) => {
    const kind = String(node.attrs.kind ?? "");
    const id = String(node.attrs.id ?? "");
    const raw = isWikiMentionKind(kind) && isValidMentionId(id) ? formatWikiMention({ kind, id }) : "";
    return [
      "span",
      {
        class: `wiki-mention wiki-mention--${kind}`,
        "data-mention-kind": kind,
        "data-mention-id": id,
        "data-raw": raw,
      },
      `@${kind}`,
    ];
  },
  parseDOM: [
    {
      tag: "span.wiki-mention[data-mention-kind][data-mention-id]",
      getAttrs: (dom) => {
        const el = dom as { getAttribute(name: string): string | null };
        const kind = el.getAttribute("data-mention-kind") ?? "";
        const id = el.getAttribute("data-mention-id") ?? "";
        if (!isWikiMentionKind(kind) || !isValidMentionId(id)) return false;
        return { kind, id };
      },
    },
  ],
  parseMarkdown: {
    match: (n) => n.type === "wikiMention",
    runner: (state, n, type) => {
      const parsed = parseWikiMention(String(n.value ?? ""));
      if (parsed) state.addNode(type, { kind: parsed.kind, id: parsed.id });
    },
  },
  toMarkdown: {
    match: (n) => n.type.name === "wiki_mention",
    runner: (state, n) => {
      const kind = String(n.attrs.kind ?? "");
      const id = String(n.attrs.id ?? "");
      if (isWikiMentionKind(kind) && isValidMentionId(id)) {
        state.addNode("wikiRaw", undefined, formatWikiMention({ kind, id }));
      }
    },
  },
}));

export const wikiRawNode = $nodeSchema("wiki_raw", () => ({
  group: "inline",
  inline: true,
  atom: true,
  attrs: { raw: { default: "" } },
  toDOM: (node) => {
    const raw = String(node.attrs.raw);
    return ["span", { class: `wiki-raw wiki-raw--${rawKind(raw)}`, "data-raw": raw }, raw];
  },
  parseDOM: [
    {
      tag: "span.wiki-raw[data-raw]",
      getAttrs: (dom) => ({
        raw: (dom as { getAttribute(name: string): string | null }).getAttribute("data-raw") ?? "",
      }),
    },
  ],
  parseMarkdown: {
    match: (n) => n.type === "wikiRaw",
    runner: (state, n, type) => {
      state.addNode(type, { raw: String(n.value ?? "") });
    },
  },
  toMarkdown: {
    match: (n) => n.type.name === "wiki_raw",
    runner: (state, n) => {
      state.addNode("wikiRaw", undefined, String(n.attrs.raw));
    },
  },
}));

export const toggleSummaryNode = $nodeSchema("toggle_summary", () => ({
  content: "text*",
  marks: "",
  defining: true,
  toDOM: () => ["summary", { class: "wiki-toggle__summary" }, 0],
  parseDOM: [{ tag: "summary" }],
  parseMarkdown: {
    match: (n) => n.type === "wikiToggleSummary",
    runner: (state, n, type) => {
      state.openNode(type);
      state.next(n.children);
      state.closeNode();
    },
  },
  toMarkdown: {
    match: (n) => n.type.name === "toggle_summary",
    runner: () => {
      // Serialized by the parent `toggle` node into `<details><summary>...</summary>`.
    },
  },
}));

export const toggleNode = $nodeSchema("toggle", () => ({
  group: "block",
  content: "toggle_summary block*",
  defining: true,
  toDOM: () => ["details", { class: "wiki-toggle", open: "" }, 0],
  parseDOM: [{ tag: "details" }],
  parseMarkdown: {
    match: (n) => n.type === "wikiToggle",
    runner: (state, n, type) => {
      state.openNode(type);
      state.next(n.children);
      state.closeNode();
    },
  },
  toMarkdown: {
    match: (n) => n.type.name === "toggle",
    runner: (state, n) => {
      const first = n.firstChild;
      const summary = first?.type.name === "toggle_summary" ? first.textContent : "";
      state.openNode("wikiToggle", undefined, { summary });
      const body = first?.type.name === "toggle_summary" ? n.content.cut(first.nodeSize) : n.content;
      state.next(body);
      state.closeNode();
    },
  },
}));

// In remark-stringify, `peek` tells the first character of the node. With the default (`<`, from html),
// a line break before `[[x]]` turned into a space: the raw text came from that position, so this is safe.
const rawHandler = Object.assign((node: { value: string }) => node.value, { peek: () => "a" });

/**
 * Serializer options: `-` for lists and rules, and the handler for the atoms. Goes in the editor's
 * `.config()`: Milkdown's init reads the options once, before running the plugins.
 */
export function configureWikiMarkdown(ctx: Ctx) {
  ctx.update(remarkStringifyOptionsCtx, (o) => ({
    ...o,
    bullet: "-" as const,
    rule: "-" as const,
    handlers: { ...(o.handlers ?? {}), wikiRaw: rawHandler as never },
  }));
}

/**
 * A cell without alignment stays `null`, as remark reads it. gfm defaults to "left"; Yjs does not keep
 * null attributes, so the cell came back from the live session as "left" and a table nobody touched
 * went out with `:---` on publish.
 */
const alignNull =
  (prev: GetNodeSchema): GetNodeSchema =>
  (ctx) => {
    const spec = prev(ctx);
    return { ...spec, attrs: { ...spec.attrs, alignment: { ...spec.attrs?.alignment, default: null } } };
  };

const ATOM_NODE_TYPES = new Set(["wiki_mention", "wiki_link", "wiki_raw"]);

/**
 * Strips marks applied locally to inline atom nodes (`wiki_mention`, `wiki_link`, `wiki_raw`) so a
 * local editor never diverges from peers: `y-prosemirror` only syncs marks attached to text nodes.
 */
const stripMarksOnAtoms = $prose(
  () =>
    new Plugin({
      appendTransaction(transactions, _oldState, newState) {
        let minPos = Number.POSITIVE_INFINITY;
        let maxPos = -1;
        const docSize = newState.doc.content.size;
        const expand = (from: number, to: number, tIdx: number, startMapIdx: number) => {
          let a = from;
          let b = to;
          const cur = transactions[tIdx];
          if (cur) {
            for (let k = startMapIdx; k < cur.mapping.maps.length; k++) {
              const m = cur.mapping.maps[k];
              if (!m) continue;
              a = m.map(a, -1);
              b = m.map(b, 1);
            }
          }
          for (let j = tIdx + 1; j < transactions.length; j++) {
            const nextTr = transactions[j];
            if (!nextTr) continue;
            a = nextTr.mapping.map(a, -1);
            b = nextTr.mapping.map(b, 1);
          }
          a = Math.max(0, Math.min(docSize, a));
          b = Math.max(a, Math.min(docSize, b));
          if (a < minPos) minPos = a;
          if (b > maxPos) maxPos = b;
        };
        for (let t = 0; t < transactions.length; t++) {
          const tr = transactions[t];
          if (!tr?.docChanged) continue;
          for (let s = 0; s < tr.steps.length; s++) {
            const step = tr.steps[s] as { from?: number; to?: number; pos?: number } | undefined;
            const map = tr.mapping.maps[s];
            if (map) {
              map.forEach((_os, _oe, ns, ne) => {
                expand(ns, ne, t, s + 1);
              });
            }
            if (typeof step?.from === "number" && typeof step?.to === "number") {
              expand(step.from, step.to, t, s);
            } else if (typeof step?.pos === "number") {
              expand(step.pos, step.pos + 1, t, s);
            }
          }
        }
        if (maxPos < minPos) return null;
        let fix = null as typeof newState.tr | null;
        newState.doc.nodesBetween(minPos, maxPos, (node, pos) => {
          if (node.isInline && node.marks.length > 0 && ATOM_NODE_TYPES.has(node.type.name)) {
            fix ??= newState.tr;
            for (const mark of node.marks) fix.removeMark(pos, pos + node.nodeSize, mark);
          }
        });
        return fix;
      },
    }),
);

/**
 * Plugins in `.use()` order: the wiki syntax before commonmark (to catch references before
 * remark-inline-links), then the presets and the changes to their schema. No plugin here may change
 * the document on its own when it opens: in Yjs, that counts as an edit.
 */
export const wikiMarkdownPlugins: MilkdownPlugin[] = [
  wikiSyntax,
  highlightMark,
  wikiLinkNode,
  wikiMentionNode,
  wikiRawNode,
  stripMarksOnAtoms,
  // Without the automatic heading ids: the browser wrote them into the document when the page opened,
  // and in Yjs that becomes an edit by someone who is only reading (a dirty draft and the wrong author).
  // The table of contents uses the heading position, not the id.
  commonmark.filter((p) => p !== syncHeadingIdPlugin),
  gfm,
  // Keep `paragraph` first in the `block` group so empty docs fill with a paragraph, not a toggle.
  toggleSummaryNode,
  toggleNode,
  tableCellSchema.extendSchema(alignNull),
  tableHeaderSchema.extendSchema(alignNull),
  extendListItemSchemaForTask.extendSchema((prev) => (ctx) => {
    const spec = prev(ctx);
    return {
      ...spec,
      toMarkdown: {
        ...spec.toMarkdown,
        runner: (state, node) => {
          const first = node.firstChild;
          if (first?.type.name === "paragraph" && first.content.size === 0) {
            state.openNode("listItem", undefined, {
              label: node.attrs.label,
              listType: node.attrs.listType,
              spread: node.attrs.spread,
              checked: node.attrs.checked,
            });
            const startsWithToggle =
              node.attrs.checked == null && node.childCount > 1 && node.child(1).type.name === "toggle";
            if (!startsWithToggle) state.addNode("paragraph", []);
            state.next(node.content.cut(first.nodeSize));
            state.closeNode();
          } else spec.toMarkdown.runner(state, node);
        },
      },
    };
  }),
].flat();
