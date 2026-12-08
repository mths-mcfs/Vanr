// What a decision writes down with it, so the next case decides itself. Nothing ticked decides this case
// once. "Save a precedent" keeps the rule in the sector's memory (or the process's); "Write it in the
// wiki" creates a page or edits one, with the edit shown as a diff before sending. Whatever is ticked
// goes in the same transaction as the decision: all of it is written, or none.
import { useApiQuery } from "@vanr/client/react";
import type { DecisionItem, WikiDocKind } from "@vanr/contract";
import { Checkbox, Field, Input, Radio, RadioGroup, Select, SelectItem, Textarea } from "@vanr/ui";
import { useEffect } from "react";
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

export type WikiFields = { title: string; body: string; docKind: WikiDocKind };
export type LoadedPage = WikiFields & { slug: string; version: number };

export type Capture = {
  precedentOn: boolean;
  precedent: PrecedentDraft;
  wikiOn: boolean;
  target: Target;
  /** The new page's draft. It never takes text from a page picked to edit, which may be restricted. */
  fresh: WikiFields;
  /** The page picked to edit, by slug. */
  picked: string | null;
  /** The picked page as loaded (the diff's left side and the version the edit is made over); null until then. */
  page: LoadedPage | null;
  /** The edit of the loaded page. It never goes to a new page. */
  edit: WikiFields;
  /** The page moved while the person was editing it: the edit is kept, compared with the newer version. */
  refreshed: boolean;
};

const fieldsOf = (page: WikiFields): WikiFields => ({
  title: page.title,
  body: page.body,
  docKind: page.docKind,
});
const sameFields = (a: WikiFields, b: WikiFields) =>
  a.title === b.title && a.body === b.body && a.docKind === b.docKind;

export function newCapture(item: Pick<DecisionItem, "title">): Capture {
  return {
    precedentOn: false,
    precedent: { text: "", kind: "decision", path: "", scope: "sector" },
    wikiOn: false,
    target: "new",
    fresh: { title: item.title, body: "", docKind: "policy" },
    picked: null,
    page: null,
    edit: { title: "", body: "", docKind: "doc" },
    refreshed: false,
  };
}

/** The picked page, once the page loaded is that one: an edit is made over nothing else. */
const editedPage = (capture: Capture): LoadedPage | null =>
  capture.page !== null && capture.page.slug === capture.picked ? capture.page : null;

/** The drafts to send: null for what is not ticked. */
export function draftsOf(capture: Capture): { precedent: PrecedentDraft | null; wiki: WikiDraft | null } {
  const page = editedPage(capture);
  const wiki: WikiDraft | null = !capture.wikiOn
    ? null
    : capture.target === "new"
      ? { pageId: null, ...capture.fresh, version: null }
      : page === null
        ? // No page picked, or the picked one has not loaded: held back.
          { pageId: "", ...capture.edit, version: null }
        : // The wiki addresses a page by its slug.
          { pageId: page.slug, ...capture.edit, version: page.version };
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
  const draft = capture.target === "new" ? capture.fresh : capture.edit;
  const setWiki = (next: Partial<WikiFields>) =>
    capture.target === "new"
      ? set({ fresh: { ...capture.fresh, ...next } })
      : set({ edit: { ...capture.edit, ...next } });
  const page = editedPage(capture);
  /** A page arrived for the picked slug: the first load fills the edit; a newer version keeps the person's. */
  const loaded = (next: LoadedPage) => {
    const current = editedPage(capture);
    if (current === null || current.slug !== next.slug)
      return set({ page: next, edit: fieldsOf(next), refreshed: false });
    const untouched = sameFields(capture.edit, current);
    set({ page: next, ...(untouched ? { edit: fieldsOf(next), refreshed: false } : { refreshed: true }) });
  };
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
              picked={capture.picked}
              page={capture.page}
              // A new pick empties the editor until that page loads: nothing of the last one is sent.
              onPick={(slug) =>
                set({ picked: slug, page: null, edit: newCapture({ title: "" }).edit, refreshed: false })
              }
              onLoaded={loaded}
            />
          )}
          {capture.target === "existing" && page !== null && capture.refreshed && (
            <p className="decision-capture__mode" role="status">
              {t("wiki.page.refreshed")}
            </p>
          )}
          {(capture.target === "new" || page !== null) && (
            <>
              <div className="decision-capture__row">
                <Field label={t("wiki.title")}>
                  <Input
                    value={draft.title}
                    maxLength={TITLE_MAX}
                    onChange={(event) => setWiki({ title: event.target.value })}
                  />
                </Field>
                <Field label={t("wiki.docKind")}>
                  <Select
                    value={draft.docKind}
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
                  value={draft.body}
                  onChange={(event) => setWiki({ body: event.target.value })}
                />
              </Field>
              <WikiDiff before={capture.target === "existing" ? (page?.body ?? "") : ""} after={draft.body} />
            </>
          )}
        </div>
      )}
    </fieldset>
  );
}

/**
 * The page to edit, from the pages the person reads. Its text loads into the editor once chosen, and again
 * when a reload brings a newer version of it. A page that fails to load leaves nothing to send.
 */
function PagePicker({
  workspaceId,
  picked,
  page,
  onPick,
  onLoaded,
}: {
  workspaceId: string;
  picked: string | null;
  page: LoadedPage | null;
  onPick: (slug: string) => void;
  onLoaded: (page: LoadedPage) => void;
}) {
  const t = useMessages("decisions");
  const pages = useApiQuery("listWikiPages", { workspaceId });
  const read = useApiQuery(
    "getWikiPage",
    { workspaceId, pageId: picked ?? "" },
    { enabled: picked !== null, retry: false },
  );
  const data = read.data;
  useEffect(() => {
    if (data === undefined || data.slug !== picked) return;
    if (page !== null && page.slug === data.slug && page.version === data.version) return;
    onLoaded({
      slug: data.slug,
      title: data.title,
      body: data.body,
      version: data.version,
      docKind: data.docKind ?? "doc",
    });
  }, [data, picked, page, onLoaded]);
  const list = pages.data ?? [];
  const waiting = picked !== null && (page === null || page.slug !== picked);
  return (
    <Field
      label={t("wiki.page")}
      hint={
        pages.isError
          ? t("wiki.page.failed")
          : waiting && read.isError
            ? t("wiki.page.unavailable")
            : waiting
              ? t("wiki.page.loading")
              : undefined
      }
    >
      <Select value={picked ?? undefined} onValueChange={onPick} placeholder={t("wiki.page.placeholder")}>
        {list.map((each) => (
          <SelectItem key={each.slug} value={each.slug}>
            {each.title}
          </SelectItem>
        ))}
      </Select>
    </Field>
  );
}
