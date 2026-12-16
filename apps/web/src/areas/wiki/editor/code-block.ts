// Unified `code_block` dispatcher for the wiki editor:
// - `mermaid` delegates directly to the Mermaid diagram NodeView in `mermaid.ts`;
// - future specialized fences (such as `base`) plug into `extensions` by language key;
// - every other code block gets a compact top bar (language picker in edit mode, badge in read-only,
//   accessible copy button with error handling) and lazy Shiki / unified-diff syntax highlighting via
//   ProseMirror inline decorations so editing, cursor, selection, proposals, and zero-write Yjs open
//   invariants stay intact.
import type { MilkdownPlugin } from "@milkdown/kit/ctx";
import { codeBlockSchema } from "@milkdown/kit/preset/commonmark";
import type { Node as ProseMirrorNode } from "@milkdown/kit/prose/model";
import { Plugin, PluginKey } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet, type EditorView, type NodeView } from "@milkdown/kit/prose/view";
import { $prose, $view } from "@milkdown/kit/utils";
import {
  classifyDiffLines,
  FONT_BOLD,
  FONT_ITALIC,
  FONT_UNDERLINE,
  isHighlightableLanguage,
  LANGUAGE_LABELS,
  loadLanguage,
  MAX_HIGHLIGHT_CHARS,
  normalizeLanguage,
  SELECTABLE_LANGUAGES,
  SHIKI_THEME_WIKI,
  type ThemedToken,
  tokenizeIfLoaded,
  withinDiffBounds,
  writeClipboard,
} from "../../../lib/shiki.ts";
import { createDiagramView, type DiagramText, drawDiagram } from "./mermaid.ts";

const SVG_NS = "http://www.w3.org/2000/svg";
const COPIED_RESET_MS = 2000;

export type CodeBlockText = {
  languageLabel: string;
  plain: string;
  diff: string;
  mermaid: string;
  base?: string;
  copy: string;
  copied: string;
  copyFailed: string;
  copyLabel: string;
  copiedLabel: string;
};

export type CodeBlockExtensionContext = {
  createSelect: (
    initialLanguage: string,
    onChange: (nextLanguage: string) => void,
  ) => {
    select: HTMLSelectElement;
    destroy: () => void;
  };
  editableListeners: Set<() => void>;
};

export type CodeBlockRenderer = (
  node: ProseMirrorNode,
  view: EditorView,
  getPos: () => number | undefined,
  context: CodeBlockExtensionContext,
) => NodeView;

export type CodeBlocksOptions = {
  code: () => CodeBlockText;
  diagram: () => DiagramText;
  drawDiagram?: typeof drawDiagram;
  /** Optional grammar loader override (primarily for deterministic tests). */
  loadGrammar?: (lang: string) => Promise<boolean>;
  /** Additional specialized code-block renderers keyed by lowercase language tag (e.g. `base`). */
  extensions?: Readonly<Record<string, CodeBlockRenderer>>;
};

function makeCopyIcon(copied: boolean): SVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  if (copied) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", "M20 6 9 17l-5-5");
    svg.append(path);
  } else {
    const rect = document.createElementNS(SVG_NS, "rect");
    rect.setAttribute("width", "14");
    rect.setAttribute("height", "14");
    rect.setAttribute("x", "8");
    rect.setAttribute("y", "8");
    rect.setAttribute("rx", "2");
    rect.setAttribute("ry", "2");
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2");
    svg.append(rect, path);
  }
  return svg;
}

function displayLanguage(raw: string, text: CodeBlockText): string {
  const trimmed = raw.trim();
  if (trimmed === "") return text.plain;
  const canonical = normalizeLanguage(trimmed);
  if (canonical === "diff") return text.diff;
  if (canonical !== null && Object.hasOwn(LANGUAGE_LABELS, canonical)) {
    return LANGUAGE_LABELS[canonical] ?? trimmed;
  }
  if (trimmed.toLowerCase() === "mermaid") return text.mermaid;
  if (trimmed.toLowerCase() === "base" && text.base !== undefined) return text.base;
  return trimmed;
}

function populateLanguageSelect(select: HTMLSelectElement, labels: CodeBlockText) {
  const plain = document.createElement("option");
  plain.value = "";
  plain.textContent = labels.plain;
  select.append(plain);

  for (const { value, label } of SELECTABLE_LANGUAGES) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = value === "diff" ? labels.diff : label;
    select.append(option);
  }

  const mermaid = document.createElement("option");
  mermaid.value = "mermaid";
  mermaid.textContent = labels.mermaid;
  select.append(mermaid);

  if (labels.base !== undefined) {
    const base = document.createElement("option");
    base.value = "base";
    base.textContent = labels.base;
    select.append(base);
  }
}

function createStandaloneLanguageSelect(
  text: () => CodeBlockText,
  initialValue: string,
  onChange: (nextLanguage: string) => void,
) {
  const labels = text();
  const select = document.createElement("select");
  select.className = "wiki-code__select";
  select.setAttribute("aria-label", labels.languageLabel);
  populateLanguageSelect(select, labels);
  select.value = initialValue;
  const listener = () => onChange(select.value);
  select.addEventListener("change", listener);
  return {
    select,
    destroy: () => select.removeEventListener("change", listener),
  };
}

function normalizedSelectValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  const lower = trimmed.toLowerCase();
  if (lower === "mermaid") return "mermaid";
  if (lower === "base") return "base";
  return normalizeLanguage(trimmed) ?? trimmed;
}

class CodeBlockView implements NodeView {
  readonly dom = document.createElement("div");
  readonly contentDOM = document.createElement("code");
  readonly #bar = document.createElement("div");
  readonly #pre = document.createElement("pre");
  readonly #select = document.createElement("select");
  readonly #langBadge = document.createElement("span");
  readonly #copyBtn = document.createElement("button");
  readonly #copyIconSlot = document.createElement("span");
  readonly #copyLabelSpan = document.createElement("span");
  readonly #liveRegion = document.createElement("span");
  #customOption: HTMLOptionElement | null = null;
  #copyState: "idle" | "copied" | "failed" = "idle";
  #copyTimer: ReturnType<typeof setTimeout> | null = null;
  #destroyed = false;

  constructor(
    private node: ProseMirrorNode,
    private readonly view: EditorView,
    private readonly getPos: () => number | undefined,
    private readonly text: () => CodeBlockText,
    private readonly isSpecialized: (lang: string) => boolean,
    private readonly editableListeners: Set<() => void>,
  ) {
    this.dom.className = "wiki-code";
    this.#bar.className = "wiki-code__bar";
    this.#bar.contentEditable = "false";

    this.#select.className = "wiki-code__select";
    this.#populateOptions();
    this.#select.addEventListener("change", this.#onLanguageChange);

    this.#langBadge.className = "wiki-code__lang";

    this.#copyBtn.type = "button";
    this.#copyBtn.className = "wiki-code__copy";
    this.#copyIconSlot.className = "wiki-code__copy-icon";
    this.#copyIconSlot.setAttribute("aria-hidden", "true");
    this.#copyBtn.append(this.#copyIconSlot, this.#copyLabelSpan);
    this.#copyBtn.addEventListener("click", this.#onCopyClick);

    this.#liveRegion.className = "vr-visually-hidden";
    this.#liveRegion.setAttribute("aria-live", "polite");
    this.#liveRegion.setAttribute("aria-atomic", "true");

    this.#bar.append(this.#select, this.#langBadge, this.#copyBtn, this.#liveRegion);

    this.#pre.className = "wiki-code__pre";
    this.#pre.append(this.contentDOM);
    this.dom.append(this.#bar, this.#pre);

    this.#syncLanguage();
    this.#syncCopyUi();
    this.syncEditable();
    this.editableListeners.add(this.syncEditable);
  }

  #populateOptions() {
    populateLanguageSelect(this.#select, this.text());
  }

  #syncLanguage() {
    const raw = String(this.node.attrs.language ?? "");
    const labels = this.text();
    const canonical = normalizeLanguage(raw);
    this.dom.dataset.lang = canonical ?? (raw.trim().toLowerCase() || "plain");
    if (raw !== "") this.#pre.dataset.language = raw;
    else delete this.#pre.dataset.language;

    this.#select.setAttribute("aria-label", labels.languageLabel);
    this.#langBadge.textContent = displayLanguage(raw, labels);

    const selectVal = normalizedSelectValue(raw);
    const known = [...this.#select.options].some(
      (opt) => opt !== this.#customOption && opt.value === selectVal,
    );
    if (!known && selectVal !== "") {
      if (this.#customOption === null) {
        this.#customOption = document.createElement("option");
        this.#select.append(this.#customOption);
      }
      this.#customOption.value = selectVal;
      this.#customOption.textContent = raw.trim();
    } else if (this.#customOption !== null) {
      this.#customOption.remove();
      this.#customOption = null;
    }
    this.#select.value = selectVal;
  }

  #syncCopyUi() {
    const labels = this.text();
    const copied = this.#copyState === "copied";
    const failed = this.#copyState === "failed";
    this.#copyIconSlot.replaceChildren(makeCopyIcon(copied));
    this.#copyLabelSpan.textContent = copied ? labels.copied : failed ? labels.copyFailed : labels.copy;
    this.#copyBtn.setAttribute("aria-label", copied ? labels.copiedLabel : labels.copyLabel);
    if (copied) this.#copyBtn.dataset.copied = "true";
    else delete this.#copyBtn.dataset.copied;
    if (failed) this.#copyBtn.dataset.failed = "true";
    else delete this.#copyBtn.dataset.failed;
    this.#liveRegion.textContent = copied ? labels.copiedLabel : failed ? labels.copyFailed : "";
  }

  readonly syncEditable = () => {
    const canEdit = this.view.editable;
    this.#select.hidden = !canEdit;
    this.#select.disabled = !canEdit;
    this.#langBadge.hidden = canEdit;
  };

  readonly #onLanguageChange = () => {
    if (!this.view.editable) {
      this.#syncLanguage();
      return;
    }
    const pos = this.getPos();
    if (pos === undefined) return;
    const current = this.view.state.doc.nodeAt(pos);
    if (current === null || current.type !== this.node.type) return;
    const nextLanguage = this.#select.value;
    if (String(current.attrs.language ?? "") === nextLanguage) return;
    this.view.dispatch(
      this.view.state.tr.setNodeMarkup(pos, undefined, { ...current.attrs, language: nextLanguage }),
    );
  };

  readonly #onCopyClick = () => {
    void this.#copyCode();
  };

  async #copyCode() {
    const ok = await writeClipboard(this.node.textContent);
    if (this.#destroyed) return;
    this.#copyState = ok ? "copied" : "failed";
    this.#syncCopyUi();
    if (this.#copyTimer !== null) clearTimeout(this.#copyTimer);
    this.#copyTimer = setTimeout(() => {
      this.#copyTimer = null;
      if (this.#destroyed) return;
      this.#copyState = "idle";
      this.#syncCopyUi();
    }, COPIED_RESET_MS);
  }

  update(node: ProseMirrorNode): boolean {
    if (node.type !== this.node.type) return false;
    const nextLang = String(node.attrs.language ?? "");
    if (this.isSpecialized(nextLang)) return false;
    const langChanged = nextLang !== String(this.node.attrs.language ?? "");
    this.node = node;
    if (langChanged) this.#syncLanguage();
    this.syncEditable();
    return true;
  }

  stopEvent(event: Event): boolean {
    return event.target instanceof globalThis.Node && this.#bar.contains(event.target);
  }

  ignoreMutation(mutation: { type: string; target: globalThis.Node }): boolean {
    return mutation.type !== "selection" && !this.contentDOM.contains(mutation.target);
  }

  destroy() {
    this.#destroyed = true;
    this.editableListeners.delete(this.syncEditable);
    if (this.#copyTimer !== null) {
      clearTimeout(this.#copyTimer);
      this.#copyTimer = null;
    }
    this.#select.removeEventListener("change", this.#onLanguageChange);
    this.#copyBtn.removeEventListener("click", this.#onCopyClick);
  }
}

type HighlightPluginState = {
  decorations: DecorationSet;
  pendingLangs: readonly string[];
};

const codeHighlightKey = new PluginKey<HighlightPluginState>("wiki-code-highlight");

function pushTokenDecorations(
  decorations: Decoration[],
  pos: number,
  codeLength: number,
  lines: readonly (readonly ThemedToken[])[],
) {
  const base = pos + 1;
  const maxPos = base + codeLength;
  for (const line of lines) {
    for (const token of line) {
      if (token.content.length === 0) continue;
      const styleBits = token.fontStyle ?? 0;
      if (!token.color && styleBits === 0) continue;
      const from = base + token.offset;
      const to = Math.min(maxPos, from + token.content.length);
      if (to <= from) continue;
      const attrs: Record<string, string> = { class: "wiki-code__token" };
      if (token.color) attrs.style = `color: ${token.color}`;
      if ((styleBits & FONT_ITALIC) !== 0) attrs["data-italic"] = "true";
      if ((styleBits & FONT_BOLD) !== 0) attrs["data-bold"] = "true";
      if ((styleBits & FONT_UNDERLINE) !== 0) attrs["data-underline"] = "true";
      decorations.push(Decoration.inline(from, to, attrs));
    }
  }
}

function pushDiffDecorations(decorations: Decoration[], pos: number, code: string) {
  let offset = pos + 1;
  for (const { line, kind } of classifyDiffLines(code)) {
    const len = line.length;
    if (len > 0) {
      decorations.push(
        Decoration.inline(offset, offset + len, { class: "wiki-code__diff-line", "data-diff": kind }),
      );
    }
    offset += len + 1;
  }
}

function buildHighlights(
  doc: ProseMirrorNode,
  isSpecialized: (lang: string) => boolean,
): HighlightPluginState {
  const decorations: Decoration[] = [];
  const pendingLangs: string[] = [];
  const seenPending = new Set<string>();

  doc.descendants((node, pos) => {
    if (node.type.name !== "code_block") return true;
    const rawLang = String(node.attrs.language ?? "");
    if (isSpecialized(rawLang)) return false;
    const canonical = normalizeLanguage(rawLang);
    if (canonical === null) return false;
    const code = node.textContent;
    if (code.length === 0) return false;

    if (canonical === "diff") {
      if (withinDiffBounds(code)) {
        pushDiffDecorations(decorations, pos, code);
        decorations.push(Decoration.node(pos, pos + node.nodeSize, { "data-highlighted": "true" }));
      }
      return false;
    }

    if (!isHighlightableLanguage(canonical) || code.length > MAX_HIGHLIGHT_CHARS) return false;

    const tokens = tokenizeIfLoaded(code, canonical, SHIKI_THEME_WIKI);
    if (tokens !== null) {
      pushTokenDecorations(decorations, pos, code.length, tokens);
      decorations.push(Decoration.node(pos, pos + node.nodeSize, { "data-highlighted": "true" }));
    } else if (!seenPending.has(canonical)) {
      seenPending.add(canonical);
      pendingLangs.push(canonical);
    }
    return false;
  });

  return {
    decorations: DecorationSet.create(doc, decorations),
    pendingLangs,
  };
}

/**
 * Registers the unified `code_block` NodeView dispatcher and lazy Shiki syntax highlighting plugin.
 * Replaces direct `diagrams(...)` registration in `Editor.tsx`.
 */
export function codeBlocks(options: CodeBlocksOptions): MilkdownPlugin[] {
  const editableListeners = new Set<() => void>();
  const extensions = options.extensions ?? {};
  const draw = options.drawDiagram ?? drawDiagram;
  const loadGrammar = options.loadGrammar ?? loadLanguage;

  const rendererFor = (lang: string): CodeBlockRenderer | null => {
    const key = lang.trim().toLowerCase();
    if (key === "mermaid") {
      return (node, view, getPos) =>
        createDiagramView(node, view, getPos, options.diagram, draw, {
          createSelect: (onChange) => createStandaloneLanguageSelect(options.code, "mermaid", onChange),
          editableListeners,
        });
    }
    return Object.hasOwn(extensions, key) ? (extensions[key] ?? null) : null;
  };

  const isSpecialized = (lang: string): boolean => rendererFor(lang) !== null;

  const extensionContext: CodeBlockExtensionContext = {
    createSelect: (initialLanguage, onChange) =>
      createStandaloneLanguageSelect(options.code, initialLanguage, onChange),
    editableListeners,
  };

  const viewPlugin = $view(codeBlockSchema.node, () => (node, view, getPos) => {
    const specialized = rendererFor(String(node.attrs.language ?? ""));
    if (specialized !== null) return specialized(node, view, getPos, extensionContext);
    return new CodeBlockView(node, view, getPos, options.code, isSpecialized, editableListeners);
  });

  const highlightPlugin = $prose(
    () =>
      new Plugin<HighlightPluginState>({
        key: codeHighlightKey,
        state: {
          init: (_, state) => buildHighlights(state.doc, isSpecialized),
          apply: (tr, value, _oldState, newState) => {
            if (tr.docChanged || tr.getMeta(codeHighlightKey) === "refresh") {
              return buildHighlights(newState.doc, isSpecialized);
            }
            return value;
          },
        },
        props: {
          decorations: (state) => codeHighlightKey.getState(state)?.decorations ?? DecorationSet.empty,
        },
        view(editorView) {
          let destroyed = false;
          let lastEditable = editorView.editable;
          let flushScheduled = false;
          const inFlightLangs = new Set<string>();
          const resolvedLangs = new Set<string>();

          const flush = (view: EditorView) => {
            flushScheduled = false;
            if (destroyed || resolvedLangs.size === 0) {
              resolvedLangs.clear();
              return;
            }
            const pendingNow = codeHighlightKey.getState(view.state)?.pendingLangs ?? [];
            const stillRelevant = pendingNow.some((lang) => resolvedLangs.has(lang));
            resolvedLangs.clear();
            if (!stillRelevant) return;
            view.dispatch(view.state.tr.setMeta(codeHighlightKey, "refresh"));
          };

          const scheduleFlush = (view: EditorView, lang: string) => {
            resolvedLangs.add(lang);
            if (flushScheduled) return;
            flushScheduled = true;
            queueMicrotask(() => flush(view));
          };

          const requestPending = (view: EditorView) => {
            const pendingLangs = codeHighlightKey.getState(view.state)?.pendingLangs ?? [];
            for (const lang of pendingLangs) {
              if (inFlightLangs.has(lang)) continue;
              inFlightLangs.add(lang);
              void loadGrammar(lang).then((loaded) => {
                inFlightLangs.delete(lang);
                if (destroyed || !loaded) return;
                scheduleFlush(view, lang);
              });
            }
          };

          requestPending(editorView);

          return {
            update(view) {
              if (view.editable !== lastEditable) {
                lastEditable = view.editable;
                for (const sync of editableListeners) sync();
              }
              requestPending(view);
            },
            destroy() {
              destroyed = true;
              inFlightLangs.clear();
              resolvedLangs.clear();
            },
          };
        },
      }),
  );

  return [viewPlugin, highlightPlugin];
}
