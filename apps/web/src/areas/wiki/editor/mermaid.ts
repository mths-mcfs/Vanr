// Draws fenced mermaid blocks; rejects any text referencing external loads to prevent leaks.
import { codeBlockSchema } from "@milkdown/kit/preset/commonmark";
import type { Node } from "@milkdown/kit/prose/model";
import type { EditorView, NodeView } from "@milkdown/kit/prose/view";
import { $view } from "@milkdown/kit/utils";
import type { MermaidConfig } from "mermaid";

const character = (code: string | undefined, otherwise: string) => {
  const point = Number.parseInt(code ?? "", 16);
  return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : otherwise;
};

const unescaped = (text: string) =>
  text
    .replace(/\\(?:x([0-9a-f]{2})|u([0-9a-f]{4})|u\{([0-9a-f]{1,6})\}|U([0-9a-f]{8}))/gi, (all, ...codes) =>
      character(
        codes.slice(0, 4).find((code) => code !== undefined),
        all,
      ),
    )
    .replace(/\\([0-9a-f]{1,6})\s?/gi, (all, code) => character(code, all))
    .replace(/\\/g, "");

const CSS_LOADS = /@import|image-set\s*\(|cross-fade\s*\(|url\s*\(\s*["']?\s*(?!["'#\s])/i;
const LOADS = [
  CSS_LOADS,
  // HTML in a label, also written with the `~` class diagrams read as angle brackets.
  /[<~][\s/]*(?:img|image|feimage|link|object|embed|iframe|use|svg|style|meta|base|source|input|video|audio)\b/i,
  /\b(?:src|srcset|poster|background|style)\s*=/i,
  // An image shape (`A@{ img: … }`) and a participant's icon (`properties A: {"icon": …}`).
  /@\{[\s\S]*\bimg\b/i,
  /"icon"\s*:/i,
];

/** True if diagram source requests external loads under raw, unescaped, or backslash-stripped parsing. */
export const loadsOutside = (source: string) =>
  [source, unescaped(source), source.replaceAll("\\", "")].some((text) =>
    LOADS.some((each) => each.test(text)),
  );

export function checkedDrawing(svg: string): SVGElement | null {
  const inert = document.createElement("template");
  inert.innerHTML = svg;
  const drawing = inert.content.firstElementChild;
  if (!(drawing instanceof SVGElement)) return null;
  for (const element of [drawing, ...drawing.querySelectorAll("*")]) {
    if (element.localName === "style" && CSS_LOADS.test(unescaped(element.textContent ?? ""))) return null;
    for (const { localName, value } of element.attributes) {
      const address = ["src", "srcset", "poster", "background", "data"].includes(localName);
      // A link opens on a click; any other element loads what it points at.
      const points = localName === "href" && element.localName !== "a";
      if ((address || points) && !value.startsWith("#")) return null;
      if (CSS_LOADS.test(unescaped(value)) && element.localName !== "a") return null;
    }
  }
  return drawing;
}

const TONES = ["teal", "amber", "cobalt", "rose", "moss", "violet", "clay", "ink"] as const;

function configuration(): MermaidConfig {
  const probe = document.createElement("span");
  document.body.append(probe);
  const color = (token: string) => {
    probe.style.color = `var(--vr-${token})`;
    return getComputedStyle(probe).color;
  };
  probe.style.fontFamily = "var(--vr-font-sans)";
  const { fontFamily } = getComputedStyle(probe);
  const [canvas, text, muted, card, sunken, active, line] = [
    color("bg-canvas"),
    color("fg"),
    color("fg-muted"),
    color("bg-raised"),
    color("bg-sunken"),
    color("bg-active"),
    color("line-control"),
  ];
  const inks = Array.from({ length: 12 }, (_, n) => color(`agent-${TONES[n % TONES.length]}-ink`));
  const themeVariables = {
    fontFamily,
    background: canvas,
    textColor: text,
    lineColor: muted,
    primaryColor: card,
    primaryTextColor: text,
    primaryBorderColor: line,
    secondaryColor: sunken,
    secondaryTextColor: text,
    secondaryBorderColor: line,
    tertiaryColor: active,
    tertiaryTextColor: text,
    tertiaryBorderColor: line,
    edgeLabelBackground: canvas,
    noteBkgColor: color("info-wash"),
    noteTextColor: text,
    noteBorderColor: line,
    pieStrokeColor: line,
    pieOuterStrokeColor: line,
    pieOpacity: "1",
    dropShadow: "none",
    doneTaskBkgColor: sunken,
    doneTaskBorderColor: line,
    critBkgColor: color("danger-wash"),
    critBorderColor: color("danger"),
    radar: { graticuleColor: color("line"), graticuleOpacity: 0.1 },
    // The list is apart by commas, so each color goes without its own.
    xyChart: { plotColorPalette: inks.map((ink) => ink.replaceAll(",", " ")).join() },
    // Mermaid counts slices from 1 and the rest from 0, up to 12 of each.
    ...Object.fromEntries(
      inks.flatMap((ink, n) => {
        const wash = color(`agent-${TONES[n % TONES.length]}-wash`);
        return [
          [`pie${n + 1}`, wash],
          [`cScale${n}`, wash],
          [`cScalePeer${n}`, line],
          [`cScaleLabel${n}`, text],
          [`git${n}`, ink],
          [`gitBranchLabel${n}`, canvas],
        ];
      }),
    ),
  };
  probe.remove();
  return {
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    htmlLabels: false,
    layout: "dagre",
    look: "classic",
    theme: "base",
    fontFamily,
    themeVariables,
    themeCSS: [
      `.edgeLabel rect { opacity: 1 } .legend rect { stroke: ${line} !important }`,
      "[class^=bar-plot] rect { fill-opacity: 0.3; stroke-width: 2px }",
      ...inks.map((ink, n) => `.radarCurve-${n}, .radarLegendBox-${n} { fill: ${ink}; stroke: ${ink} }`),
      "[class^=radarCurve] { fill-opacity: 0.1 } [class^=radarLegendBox] { fill-opacity: 1 }",
    ].join(" "),
    secure: [
      "secure",
      "securityLevel",
      "startOnLoad",
      "maxTextSize",
      "maxEdges",
      "suppressErrorRendering",
      "htmlLabels",
      "theme",
      "themeCSS",
      "themeVariables",
      "fontFamily",
      "altFontFamily",
      "look",
    ],
  };
}

export type Drawing = { kind: "drawn"; svg: SVGElement } | { kind: "outside" } | { kind: "broken" };

let made = 0;

export async function drawDiagram(source: string): Promise<Drawing> {
  if (loadsOutside(source)) return { kind: "outside" };
  try {
    const { default: mermaid } = await import("mermaid");
    mermaid.initialize(configuration());
    made += 1;
    const { svg } = await mermaid.render(`wiki-diagram-${made}`, source);
    const drawing = checkedDrawing(svg);
    if (drawing === null) return { kind: "outside" };
    // Mermaid lets a theme color only the first six people of a journey, so each one's dots take theirs here.
    for (const dot of drawing.querySelectorAll<SVGElement>("circle[class^=actor-]")) {
      const tone = TONES[Number(dot.getAttribute("class")?.slice("actor-".length)) % TONES.length];
      if (tone !== undefined) dot.style.fill = `var(--vr-agent-${tone}-ink)`;
    }
    return { kind: "drawn", svg: drawing };
  } catch {
    return { kind: "broken" };
  }
}

export type DiagramText = {
  label: string;
  showSource: string;
  hideSource: string;
  broken: string;
  outside: string;
};

export type DiagramLanguagePicker = {
  createSelect: (onChange: (nextLanguage: string) => void) => {
    select: HTMLSelectElement;
    destroy: () => void;
  };
  editableListeners: Set<() => void>;
};

const SETTLE_MS = 300;

class Diagram implements NodeView {
  readonly dom = document.createElement("div");
  readonly contentDOM = document.createElement("code");
  readonly #figure = document.createElement("figure");
  readonly #toggle = document.createElement("button");
  readonly #notice = document.createElement("p");
  readonly #bar: HTMLDivElement | null = null;
  readonly #select: HTMLSelectElement | null = null;
  readonly #destroySelect: (() => void) | null = null;
  readonly #themes = new MutationObserver(() => this.#schedule(0));
  readonly #scheme = matchMedia("(prefers-color-scheme: dark)");
  readonly #repaint = () => this.#schedule(0);
  #timer: ReturnType<typeof setTimeout> | undefined;
  #asked = 0;

  constructor(
    private node: Node,
    private readonly view: EditorView,
    private readonly getPos: () => number | undefined,
    private readonly text: () => DiagramText,
    private readonly draw: typeof drawDiagram,
    private readonly languagePicker?: DiagramLanguagePicker,
  ) {
    this.dom.className = "wiki-diagram";
    const code = document.createElement("pre");
    code.dataset.language = "mermaid";
    code.append(this.contentDOM);
    const drawn = document.createElement("div");
    drawn.className = "wiki-diagram__drawn";
    drawn.contentEditable = "false";
    this.#figure.className = "wiki-diagram__figure";
    this.#figure.setAttribute("role", "img");
    this.#toggle.type = "button";
    this.#toggle.className = "vr-button vr-button--ghost vr-button--sm";
    this.#toggle.addEventListener("click", () => this.#open(this.dom.dataset.source !== "open"));
    this.#notice.className = "wiki-diagram__notice";
    this.#notice.setAttribute("role", "note");
    drawn.append(this.#figure, this.#notice, this.#toggle);
    if (languagePicker !== undefined) {
      const bar = document.createElement("div");
      bar.className = "wiki-diagram__bar";
      bar.contentEditable = "false";
      const { select, destroy } = languagePicker.createSelect((nextLanguage) =>
        this.#onLanguageChange(nextLanguage),
      );
      bar.append(select);
      this.#bar = bar;
      this.#select = select;
      this.#destroySelect = destroy;
      this.dom.append(bar, code, drawn);
      this.#syncEditable();
      languagePicker.editableListeners.add(this.#syncEditable);
    } else {
      this.dom.append(code, drawn);
    }
    this.#themes.observe(document.documentElement, {
      attributeFilter: ["data-theme", "data-accent"],
    });
    this.#scheme.addEventListener("change", this.#repaint);
    this.#open(false);
    this.#show(null);
    this.#schedule(0);
  }

  readonly #syncEditable = () => {
    if (this.#bar === null || this.#select === null) return;
    const canEdit = this.view.editable;
    this.#bar.hidden = !canEdit;
    this.#select.hidden = !canEdit;
    this.#select.disabled = !canEdit;
  };

  #onLanguageChange(nextLanguage: string) {
    if (!this.view.editable) {
      if (this.#select !== null) this.#select.value = "mermaid";
      return;
    }
    const pos = this.getPos();
    if (pos === undefined) return;
    const current = this.view.state.doc.nodeAt(pos);
    if (current === null || current.type !== this.node.type) return;
    if (String(current.attrs.language ?? "") === nextLanguage) return;
    this.view.dispatch(
      this.view.state.tr.setNodeMarkup(pos, undefined, { ...current.attrs, language: nextLanguage }),
    );
  }

  #open(open: boolean) {
    this.dom.dataset.source = open ? "open" : "closed";
    const { showSource, hideSource } = this.text();
    this.#toggle.textContent = open ? hideSource : showSource;
    this.#toggle.setAttribute("aria-expanded", String(open));
  }

  #schedule(wait: number) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#redraw(), wait);
  }

  async #redraw() {
    this.#asked += 1;
    const asked = this.#asked;
    const source = this.node.textContent;
    const drawing = source.trim() === "" ? null : await this.draw(source);
    if (asked !== this.#asked) return;
    if (drawing?.kind === "drawn" && this.#writing()) this.#open(true);
    this.#show(drawing);
  }

  #writing(): boolean {
    const at = this.getPos();
    const { from } = this.view.state.selection;
    return this.view.hasFocus() && at !== undefined && from > at && from < at + this.node.nodeSize;
  }

  #show(drawing: Drawing | null) {
    const svg = drawing?.kind === "drawn" ? drawing.svg : null;
    const { label, broken, outside } = this.text();
    this.dom.dataset.drawn = String(svg !== null);
    this.#figure.setAttribute("aria-label", label);
    this.#figure.replaceChildren(...(svg === null ? [] : [svg]));
    this.#notice.textContent =
      drawing?.kind === "broken" ? broken : drawing?.kind === "outside" ? outside : "";
  }

  update(node: Node): boolean {
    if (node.type !== this.node.type || node.attrs.language !== this.node.attrs.language) return false;
    const changed = node.textContent !== this.node.textContent;
    this.node = node;
    this.#syncEditable();
    if (changed) this.#schedule(SETTLE_MS);
    return true;
  }

  stopEvent(event: Event): boolean {
    return event.target instanceof globalThis.Node && !this.contentDOM.contains(event.target);
  }

  ignoreMutation(mutation: { type: string; target: globalThis.Node }): boolean {
    return mutation.type !== "selection" && !this.contentDOM.contains(mutation.target);
  }

  destroy() {
    this.#asked += 1;
    clearTimeout(this.#timer);
    this.#themes.disconnect();
    this.#scheme.removeEventListener("change", this.#repaint);
    this.languagePicker?.editableListeners.delete(this.#syncEditable);
    this.#destroySelect?.();
  }
}

export function createDiagramView(
  node: Node,
  view: EditorView,
  getPos: () => number | undefined,
  text: () => DiagramText,
  draw = drawDiagram,
  languagePicker?: DiagramLanguagePicker,
): NodeView {
  return new Diagram(node, view, getPos, text, draw, languagePicker);
}

export const diagrams = (text: () => DiagramText, draw = drawDiagram) =>
  $view(codeBlockSchema.node, () => (node, view, getPos) => {
    if (node.attrs.language === "mermaid") return createDiagramView(node, view, getPos, text, draw);
    const dom = document.createElement("pre");
    if (node.attrs.language !== "") dom.dataset.language = node.attrs.language;
    const contentDOM = dom.appendChild(document.createElement("code"));
    return { dom, contentDOM };
  });
