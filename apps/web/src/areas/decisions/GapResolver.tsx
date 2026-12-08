// What a decision writes down with it, so the next case decides itself. Nothing ticked decides this case
// once. "Save a precedent" keeps the rule in the sector's memory (or the process's); "Write it in the
// wiki" creates a page or edits one, with the edit shown as a diff before sending. Whatever is ticked
// goes in the same transaction as the decision: all of it is written, or none.
import { useApiQuery } from "@vanr/client/react";
import type { DecisionItem, WikiDocKind } from "@vanr/contract";
import { Checkbox, Field, Input, Radio, RadioGroup, Select, SelectItem, Textarea } from "@vanr/ui";
import { useEffect, useState } from "react";
import { useMessages } from "../../i18n/react.tsx";
import {
  DOC_KINDS,
  PATH_MAX,
  PRECEDENT_KINDS,
  PRECEDENT_MAX,
  type PrecedentDraft,
  type PrecedentKind,
  TITLE_MAX,
  type WikiDraft,
} from "./payload.ts";
import { WikiDiff } from "./WikiDiff.tsx";

type Target = "new" | "existing";

export type Capture = {
  precedentOn: boolean;
  precedent: PrecedentDraft;
  wikiOn: boolean;
  target: Target;
  /** The new page, or the edit of the chosen one. */
  wiki: { title: string; body: string; docKind: WikiDocKind };
  /** The chosen page: its address, and its text and version as loaded (the diff's left side). */
  page: { slug: string; body: string; version: number | null } | null;
};

export function newCapture(item: Pick<DecisionItem, "title">): Capture {
  return {
    precedentOn: false,
    precedent: { text: "", kind: "decision", path: "", scope: "sector" },
    wikiOn: false,
    target: "new",
    wiki: { title: item.title, body: "", docKind: "policy" },
    page: null,
  };
}

/** The drafts to send: null for what is not ticked. */
export function draftsOf(capture: Capture): { precedent: PrecedentDraft | null; wiki: WikiDraft | null } {
  const wiki: WikiDraft | null = !capture.wikiOn
    ? null
    : capture.target === "new"
      ? { pageId: null, ...capture.wiki, version: null }
      : {
          // The wiki addresses a page by its slug; an edit with no page chosen yet is held back.
          pageId: capture.page?.slug ?? "",
          ...capture.wiki,
          version: capture.page?.version ?? null,
        };
  return { precedent: capture.precedentOn ? capture.precedent : null, wiki };
}

export function GapResolver({
  workspaceId,
  item,
  capture,
  onChange,
}: {
  workspaceId: string;
  item: Pick<DecisionItem, "sectorId" | "processRunId">;
  capture: Capture;
  onChange: (capture: Capture) => void;
}) {
  const t = useMessages("decisions");
  const set = (next: Partial<Capture>) => onChange({ ...capture, ...next });
  const setPrecedent = (next: Partial<PrecedentDraft>) =>
    set({ precedent: { ...capture.precedent, ...next } });
  const setWiki = (next: Partial<Capture["wiki"]>) => set({ wiki: { ...capture.wiki, ...next } });
  // A precedent lives in a sector's memory: an item with no sector can't keep one.
  const precedentAllowed = item.sectorId !== null;
  const mode =
    capture.precedentOn && capture.wikiOn
      ? "both"
      : capture.precedentOn
        ? "precedent"
        : capture.wikiOn
          ? "wiki"
          : "once";

  return (
    <fieldset className="decision-capture">
      <legend className="decision-capture__title">{t("capture.title")}</legend>
      <p className="decision-capture__mode" aria-live="polite">
        {t(`capture.mode.${mode}`)}
      </p>
      <Checkbox
        label={t("capture.precedent")}
        hint={precedentAllowed ? t("capture.precedent.hint") : t("capture.precedent.noSector")}
        checked={capture.precedentOn}
        disabled={!precedentAllowed}
        onCheckedChange={(on) => set({ precedentOn: on === true })}
      />
      {capture.precedentOn && (
        <div className="decision-capture__group">
          <Field label={t("precedent.text")} hint={t("precedent.text.hint")}>
            <Textarea
              value={capture.precedent.text}
              maxLength={PRECEDENT_MAX}
              rows={3}
              onChange={(event) => setPrecedent({ text: event.target.value })}
            />
          </Field>
          <div className="decision-capture__row">
            <Field label={t("precedent.kind")}>
              <Select
                value={capture.precedent.kind}
                size="sm"
                onValueChange={(value) =>
                  setPrecedent({ kind: PRECEDENT_KINDS.find((kind) => kind === value) ?? "decision" })
                }
              >
                {PRECEDENT_KINDS.map((kind: PrecedentKind) => (
                  <SelectItem key={kind} value={kind}>
                    {t(`precedent.kind.${kind}`)}
                  </SelectItem>
                ))}
              </Select>
            </Field>
            <Field label={t("precedent.path")} hint={t("precedent.path.hint")}>
              <Input
                value={capture.precedent.path}
                maxLength={PATH_MAX}
                onChange={(event) => setPrecedent({ path: event.target.value })}
              />
            </Field>
          </div>
          {item.processRunId !== null && (
            <Field label={t("precedent.scope")}>
              <RadioGroup
                value={capture.precedent.scope}
                onValueChange={(value) => setPrecedent({ scope: value === "process" ? "process" : "sector" })}
              >
                <Radio value="sector" label={t("precedent.scope.sector")} />
                <Radio value="process" label={t("precedent.scope.process")} />
              </RadioGroup>
            </Field>
          )}
        </div>
      )}
      <Checkbox
        label={t("capture.wiki")}
        hint={t("capture.wiki.hint")}
        checked={capture.wikiOn}
        onCheckedChange={(on) => set({ wikiOn: on === true })}
      />
      {capture.wikiOn && (
        <div className="decision-capture__group">
          <Field label={t("wiki.target")}>
            <RadioGroup
              value={capture.target}
              onValueChange={(value) => set({ target: value === "existing" ? "existing" : "new" })}
            >
              <Radio value="new" label={t("wiki.target.new")} />
              <Radio value="existing" label={t("wiki.target.existing")} />
            </RadioGroup>
          </Field>
          {capture.target === "existing" && (
            <PagePicker
              workspaceId={workspaceId}
              slug={capture.page?.slug ?? null}
              onLoaded={(page) =>
                set({
                  page: { slug: page.slug, body: page.body, version: page.version },
                  // An edit keeps the page's kind unless the person changes it.
                  wiki: { title: page.title, body: page.body, docKind: page.docKind },
                })
              }
            />
          )}
          {(capture.target === "new" || capture.page !== null) && (
            <>
              <div className="decision-capture__row">
                <Field label={t("wiki.title")}>
                  <Input
                    value={capture.wiki.title}
                    maxLength={TITLE_MAX}
                    onChange={(event) => setWiki({ title: event.target.value })}
                  />
                </Field>
                <Field label={t("wiki.docKind")}>
                  <Select
                    value={capture.wiki.docKind}
                    size="sm"
                    onValueChange={(value) =>
                      setWiki({ docKind: DOC_KINDS.find((kind) => kind === value) ?? "doc" })
                    }
                  >
                    {DOC_KINDS.map((kind) => (
                      <SelectItem key={kind} value={kind}>
                        {t(`wiki.docKind.${kind}`)}
                      </SelectItem>
                    ))}
                  </Select>
                </Field>
              </div>
              <Field label={t("wiki.body")}>
                <Textarea
                  mono
                  rows={8}
                  value={capture.wiki.body}
                  onChange={(event) => setWiki({ body: event.target.value })}
                />
              </Field>
              <WikiDiff
                before={capture.target === "existing" ? (capture.page?.body ?? "") : ""}
                after={capture.wiki.body}
              />
            </>
          )}
        </div>
      )}
    </fieldset>
  );
}

/** The page to edit, from the pages the person reads; its text loads into the editor once chosen. */
function PagePicker({
  workspaceId,
  slug,
  onLoaded,
}: {
  workspaceId: string;
  slug: string | null;
  onLoaded: (page: {
    slug: string;
    title: string;
    body: string;
    version: number;
    docKind: WikiDocKind;
  }) => void;
}) {
  const t = useMessages("decisions");
  const pages = useApiQuery("listWikiPages", { workspaceId });
  const [picked, setPicked] = useState<string | null>(slug);
  const page = useApiQuery(
    "getWikiPage",
    { workspaceId, pageId: picked ?? "" },
    { enabled: picked !== null },
  );
  const loaded = page.data;
  useEffect(() => {
    if (loaded === undefined || loaded.slug === slug) return;
    onLoaded({
      slug: loaded.slug,
      title: loaded.title,
      body: loaded.body,
      version: loaded.version,
      docKind: loaded.docKind ?? "doc",
    });
  }, [loaded, slug, onLoaded]);
  const list = pages.data ?? [];
  return (
    <Field
      label={t("wiki.page")}
      hint={
        pages.isError
          ? t("wiki.page.failed")
          : picked !== null && loaded === undefined
            ? t("wiki.page.loading")
            : undefined
      }
    >
      <Select value={picked ?? undefined} onValueChange={setPicked} placeholder={t("wiki.page.placeholder")}>
        {list.map((each) => (
          <SelectItem key={each.slug} value={each.slug}>
            {each.title}
          </SelectItem>
        ))}
      </Select>
    </Field>
  );
}
