// Parser, serializer, ProseMirror NodeView, React portal wrapper, and `/base` picker for embedded
// Base views written as fenced ```base code blocks inside wiki pages.
import type { Node as ProseMirrorNode } from "@milkdown/kit/prose/model";
import type { EditorView, NodeView } from "@milkdown/kit/prose/view";
import { useApiQuery } from "@vanr/client/react";
import { Button, Callout, Dialog, DialogContent, Field } from "@vanr/ui";
import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import type { CodeBlockExtensionContext, CodeBlockRenderer } from "./code-block.ts";

const LazyEmbeddedBaseView = lazy(() => import("../../files/bases/EmbeddedBaseView.tsx"));

export type BaseEmbedRef = {
  baseId: string;
  viewId: string;
};

export type ParsedBaseEmbed = { ok: true; ref: BaseEmbedRef } | { ok: false; reason: "empty" | "invalid" };

const MAX_SOURCE_CHARS = 4_096;
const MAX_ID_CHARS = 200;
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars and whitespace in IDs
const VALID_ID = /^[^\s\u0000-\u001f\u007f]+$/;

function cleanId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > MAX_ID_CHARS || !VALID_ID.test(trimmed)) return null;
  return trimmed;
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Parses the body of a ```base code block into `{ baseId, viewId }`.
 * Accepts canonical JSON (`{ "baseId": "...", "viewId": "..." }`) as well as simple `key: value` lines.
 * Never throws on malformed, truncated, or adversarial input.
 */
export function parseBaseEmbed(source: string): ParsedBaseEmbed {
  const trimmed = source.trim();
  if (trimmed === "") return { ok: false, reason: "empty" };
  if (trimmed.length > MAX_SOURCE_CHARS) return { ok: false, reason: "invalid" };

  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return { ok: false, reason: "invalid" };
      }
      const record = parsed as Record<string, unknown>;
      const baseId = Object.hasOwn(record, "baseId") ? cleanId(record.baseId) : null;
      const viewId = Object.hasOwn(record, "viewId") ? cleanId(record.viewId) : null;
      if (baseId === null || viewId === null) return { ok: false, reason: "invalid" };
      return { ok: true, ref: { baseId, viewId } };
    } catch {
      return { ok: false, reason: "invalid" };
    }
  }

  let baseId: string | null = null;
  let viewId: string | null = null;
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) return { ok: false, reason: "invalid" };
    const key = line.slice(0, colon).trim();
    const value = cleanId(unquoteScalar(line.slice(colon + 1)));
    if (value === null) return { ok: false, reason: "invalid" };
    if (key === "baseId") {
      if (baseId !== null) return { ok: false, reason: "invalid" };
      baseId = value;
    } else if (key === "viewId") {
      if (viewId !== null) return { ok: false, reason: "invalid" };
      viewId = value;
    } else {
      return { ok: false, reason: "invalid" };
    }
  }
  if (baseId === null || viewId === null) return { ok: false, reason: "invalid" };
  return { ok: true, ref: { baseId, viewId } };
}

/** Canonical deterministic serialization for a ```base fenced code block. */
export function serializeBaseEmbed(ref: BaseEmbedRef): string {
  return JSON.stringify({ baseId: ref.baseId.trim(), viewId: ref.viewId.trim() }, null, 2);
}

/** Inserts a ```base block at the current editor selection, replacing an empty paragraph when possible. */
export function insertBaseEmbedBlock(view: EditorView, ref: BaseEmbedRef): boolean {
  if (!view.editable) return false;
  const codeBlockType = view.state.schema.nodes.code_block;
  if (codeBlockType === undefined) return false;
  const serialized = serializeBaseEmbed(ref);
  const node = codeBlockType.create(
    { language: "base" },
    serialized === "" ? null : view.state.schema.text(serialized),
  );
  const { $from } = view.state.selection;
  if (
    $from.depth >= 1 &&
    $from.parent.type.name === "paragraph" &&
    $from.parent.content.size === 0 &&
    $from
      .node($from.depth - 1)
      .canReplaceWith($from.index($from.depth - 1), $from.index($from.depth - 1) + 1, codeBlockType)
  ) {
    const pos = $from.before($from.depth);
    view.dispatch(view.state.tr.replaceWith(pos, pos + $from.parent.nodeSize, node));
    return true;
  }
  for (let depth = $from.depth; depth >= 1; depth--) {
    const parent = $from.node(depth - 1);
    const afterIndex = $from.index(depth - 1) + 1;
    if (parent.canReplaceWith(afterIndex, afterIndex, codeBlockType)) {
      const insertAt = $from.after(depth);
      view.dispatch(view.state.tr.insert(insertAt, node));
      return true;
    }
  }
  return false;
}

export type BaseEmbedPortalEntry = {
  id: string;
  host: HTMLElement;
  source: string;
  editable: boolean;
  updateRef: (next: BaseEmbedRef) => boolean;
};

export type BaseEmbedRegistry = {
  upsert: (entry: BaseEmbedPortalEntry) => void;
  remove: (id: string) => void;
};

export type BaseEmbedNodeText = {
  showSource: string;
  hideSource: string;
};

let nextEmbedId = 0;

class BaseEmbedView implements NodeView {
  readonly dom = document.createElement("div");
  readonly contentDOM = document.createElement("code");
  readonly #id = `base-embed-${++nextEmbedId}`;
  readonly #bar = document.createElement("div");
  readonly #host = document.createElement("div");
  readonly #select: HTMLSelectElement;
  readonly #destroySelect: () => void;
  readonly #sourceToggle = document.createElement("button");
  #destroyed = false;

  constructor(
    private node: ProseMirrorNode,
    private readonly view: EditorView,
    private readonly getPos: () => number | undefined,
    private readonly context: CodeBlockExtensionContext,
    private readonly text: () => BaseEmbedNodeText,
    private readonly registry: BaseEmbedRegistry,
    private readonly isEditable: () => boolean,
  ) {
    this.dom.className = "wiki-base-embed";

    this.#bar.className = "wiki-base-embed__bar";
    this.#bar.contentEditable = "false";
    const { select, destroy } = context.createSelect("base", (nextLanguage) =>
      this.#onLanguageChange(nextLanguage),
    );
    this.#select = select;
    this.#destroySelect = destroy;

    this.#sourceToggle.type = "button";
    this.#sourceToggle.className = "vr-button vr-button--ghost vr-button--sm";
    this.#sourceToggle.addEventListener("click", this.#onToggleSource);
    this.#bar.append(this.#select, this.#sourceToggle);

    const pre = document.createElement("pre");
    pre.className = "wiki-base-embed__source";
    pre.dataset.language = "base";
    pre.append(this.contentDOM);

    this.#host.className = "wiki-base-embed__host";
    this.#host.contentEditable = "false";

    this.dom.append(this.#bar, pre, this.#host);

    this.#setSourceOpen(false);
    this.#syncEditable();
    context.editableListeners.add(this.#syncEditable);
    this.#publish();
  }

  #canEdit(): boolean {
    return !this.#destroyed && this.view.editable && this.isEditable();
  }

  #setSourceOpen(open: boolean) {
    this.dom.dataset.source = open ? "open" : "closed";
    const labels = this.text();
    this.#sourceToggle.textContent = open ? labels.hideSource : labels.showSource;
    this.#sourceToggle.setAttribute("aria-expanded", String(open));
  }

  readonly #onToggleSource = () => {
    if (!this.#canEdit()) return;
    this.#setSourceOpen(this.dom.dataset.source !== "open");
  };

  #onLanguageChange(nextLanguage: string) {
    if (!this.#canEdit()) {
      this.#select.value = "base";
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

  readonly #updateRef = (next: BaseEmbedRef): boolean => {
    if (!this.#canEdit()) return false;
    const pos = this.getPos();
    if (pos === undefined) return false;
    const current = this.view.state.doc.nodeAt(pos);
    if (current === null || current.type !== this.node.type) return false;
    if (
      String(current.attrs.language ?? "")
        .trim()
        .toLowerCase() !== "base"
    )
      return false;
    const serialized = serializeBaseEmbed(next);
    if (current.textContent === serialized) return false;
    const from = pos + 1;
    const to = pos + current.nodeSize - 1;
    this.view.dispatch(this.view.state.tr.replaceWith(from, to, this.view.state.schema.text(serialized)));
    return true;
  };

  readonly #syncEditable = () => {
    const canEdit = this.#canEdit();
    this.#bar.hidden = !canEdit;
    this.#select.hidden = !canEdit;
    this.#select.disabled = !canEdit;
    this.#sourceToggle.hidden = !canEdit;
    this.#sourceToggle.disabled = !canEdit;
    if (!canEdit && this.dom.dataset.source === "open") {
      this.#setSourceOpen(false);
    }
    this.#publish();
  };

  #publish() {
    if (this.#destroyed) return;
    this.registry.upsert({
      id: this.#id,
      host: this.#host,
      source: this.node.textContent,
      editable: this.#canEdit(),
      updateRef: this.#updateRef,
    });
  }

  update(node: ProseMirrorNode): boolean {
    if (node.type !== this.node.type) return false;
    if (
      String(node.attrs.language ?? "")
        .trim()
        .toLowerCase() !== "base"
    )
      return false;
    this.node = node;
    this.#syncEditable();
    return true;
  }

  stopEvent(event: Event): boolean {
    return event.target instanceof globalThis.Node && !this.contentDOM.contains(event.target);
  }

  ignoreMutation(mutation: { type: string; target: globalThis.Node }): boolean {
    if (this.#host.contains(mutation.target)) return true;
    return mutation.type !== "selection" && !this.contentDOM.contains(mutation.target);
  }

  destroy() {
    this.#destroyed = true;
    this.context.editableListeners.delete(this.#syncEditable);
    this.#sourceToggle.removeEventListener("click", this.#onToggleSource);
    this.#destroySelect();
    this.registry.remove(this.#id);
  }
}

export function createBaseEmbedRenderer(options: {
  text: () => BaseEmbedNodeText;
  registry: BaseEmbedRegistry;
  isEditable: () => boolean;
}): CodeBlockRenderer {
  return (node, view, getPos, context) =>
    new BaseEmbedView(node, view, getPos, context, options.text, options.registry, options.isEditable);
}

/** Content rendered inside each ```base NodeView host via `createPortal` from `Editor.tsx`. */
export function BaseEmbedPortal({
  workspaceId,
  source,
  editable,
  onReconfigure,
}: {
  workspaceId: string | undefined;
  source: string;
  editable: boolean;
  onReconfigure: () => void;
}) {
  const t = useMessages("wiki");
  const parsed = parseBaseEmbed(source);
  if (!parsed.ok) {
    return (
      <div className="wiki-base-embed__state" role="note">
        <p className="wiki-base-embed__message">
          {parsed.reason === "empty" ? t("baseEmbed.empty") : t("baseEmbed.invalid")}
        </p>
        {editable && workspaceId !== undefined && (
          <div className="wiki-base-embed__actions">
            <Button size="sm" variant="quiet" onClick={onReconfigure}>
              {t("baseEmbed.selectView")}
            </Button>
          </div>
        )}
      </div>
    );
  }
  if (workspaceId === undefined) {
    return (
      <div className="wiki-base-embed__state" role="note">
        <p className="wiki-base-embed__message">{t("baseEmbed.noWorkspace")}</p>
      </div>
    );
  }
  return (
    <Suspense
      fallback={
        <div className="wiki-base-embed__state" role="status">
          <p className="wiki-base-embed__message">{t("baseEmbed.loading")}</p>
        </div>
      }
    >
      <LazyEmbeddedBaseView
        workspaceId={workspaceId}
        baseId={parsed.ref.baseId}
        viewId={parsed.ref.viewId}
        editable={editable}
        onReconfigure={editable ? onReconfigure : undefined}
      />
    </Suspense>
  );
}

/** Modal picker for `/base` insertion and re-selecting a view on an existing ```base block. */
export function BasePickerDialog({
  workspaceId,
  mode,
  initial,
  editable,
  onSelect,
  onClose,
}: {
  workspaceId: string;
  mode: "insert" | "edit";
  initial: BaseEmbedRef | null;
  editable: boolean;
  onSelect: (ref: BaseEmbedRef) => void;
  onClose: () => void;
}) {
  const t = useMessages("wiki");
  const filesT = useMessages("files");
  const common = useMessages("common");
  const describe = useErrorMessage("files");
  const formId = useId();
  const baseSelectId = useId();
  const viewSelectId = useId();
  const submittedRef = useRef(false);

  const [selectedBaseId, setSelectedBaseId] = useState(initial?.baseId ?? "");
  const [selectedViewId, setSelectedViewId] = useState(initial?.viewId ?? "");

  const bases = useApiQuery("listBases", { workspaceId });
  const availableBases = bases.data ?? [];

  // Default to the first readable Base when inserting or when the previously referenced Base is absent.
  useEffect(() => {
    if (bases.data === undefined || bases.data.length === 0) return;
    if (selectedBaseId !== "" && bases.data.some((each) => each.id === selectedBaseId)) return;
    const first = bases.data[0];
    if (first !== undefined) {
      setSelectedBaseId(first.id);
      setSelectedViewId("");
    }
  }, [bases.data, selectedBaseId]);

  const baseDetail = useApiQuery(
    "getBase",
    { workspaceId, baseId: selectedBaseId },
    { enabled: selectedBaseId !== "" },
  );

  // Guard against stale responses when the user switches Bases before an earlier request settles.
  const loadedBase = baseDetail.data?.id === selectedBaseId ? baseDetail.data : undefined;
  const views = loadedBase?.views ?? [];

  useEffect(() => {
    if (loadedBase === undefined) return;
    if (selectedViewId !== "" && loadedBase.views.some((each) => each.id === selectedViewId)) return;
    const preferred =
      initial !== null && initial.baseId === loadedBase.id
        ? loadedBase.views.find((each) => each.id === initial.viewId)
        : undefined;
    const nextView = preferred ?? loadedBase.views[0];
    setSelectedViewId(nextView?.id ?? "");
  }, [loadedBase, selectedViewId, initial]);

  useEffect(() => {
    if (!editable) onClose();
  }, [editable, onClose]);

  const canSubmit =
    editable &&
    selectedBaseId !== "" &&
    selectedViewId !== "" &&
    loadedBase !== undefined &&
    views.some((each) => each.id === selectedViewId);

  const submit = () => {
    if (submittedRef.current || !canSubmit) return;
    submittedRef.current = true;
    onSelect({ baseId: selectedBaseId, viewId: selectedViewId });
    onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        size="sm"
        title={t("baseEmbed.pickerTitle")}
        closeLabel={common("action.close")}
        footer={
          <>
            <Button variant="quiet" onClick={onClose}>
              {t("baseEmbed.pickerCancel")}
            </Button>
            <Button variant="primary" type="submit" form={formId} disabled={!canSubmit}>
              {mode === "edit" ? t("baseEmbed.pickerSave") : t("baseEmbed.pickerConfirm")}
            </Button>
          </>
        }
      >
        <form
          id={formId}
          className="wiki-base-picker"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          {bases.isError ? (
            <Callout tone="danger" role="alert" title={t("baseEmbed.pickerLoadFailed")}>
              {describe(bases.error)}
            </Callout>
          ) : !bases.isPending && availableBases.length === 0 ? (
            <p className="wiki-base-picker__note">{t("baseEmbed.pickerEmpty")}</p>
          ) : (
            <>
              <Field label={t("baseEmbed.pickerBase")} controlId={baseSelectId} required>
                <select
                  id={baseSelectId}
                  className="wiki-base-picker__select"
                  value={selectedBaseId}
                  disabled={bases.isPending}
                  onChange={(event) => {
                    setSelectedBaseId(event.target.value);
                    setSelectedViewId("");
                  }}
                >
                  <option value="">{t("baseEmbed.pickerBasePlaceholder")}</option>
                  {availableBases.map((each) => (
                    <option key={each.id} value={each.id}>
                      {each.title}
                    </option>
                  ))}
                </select>
              </Field>
              {selectedBaseId !== "" &&
                (baseDetail.isError ? (
                  <Callout tone="danger" role="alert" title={t("baseEmbed.pickerViewsFailed")}>
                    {describe(baseDetail.error)}
                  </Callout>
                ) : loadedBase !== undefined && views.length === 0 ? (
                  <p className="wiki-base-picker__note">{t("baseEmbed.pickerNoViews")}</p>
                ) : (
                  <Field label={t("baseEmbed.pickerView")} controlId={viewSelectId} required>
                    <select
                      id={viewSelectId}
                      className="wiki-base-picker__select"
                      value={selectedViewId}
                      disabled={loadedBase === undefined}
                      onChange={(event) => setSelectedViewId(event.target.value)}
                    >
                      <option value="">{t("baseEmbed.pickerViewPlaceholder")}</option>
                      {views.map((view) => {
                        const typeLabel = filesT(`view.type.${view.type}`);
                        const trimmed = view.name.trim();
                        const label =
                          trimmed === "" || trimmed.toLowerCase() === typeLabel.toLowerCase()
                            ? typeLabel
                            : `${trimmed} (${typeLabel})`;
                        return (
                          <option key={view.id} value={view.id}>
                            {label}
                          </option>
                        );
                      })}
                    </select>
                  </Field>
                ))}
            </>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}
