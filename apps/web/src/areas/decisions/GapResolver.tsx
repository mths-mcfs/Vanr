import { useApiQuery } from "@vanr/client/react";
import type { DecisionItem, DeskDecisionActions, DeskKnowledgeAction, WikiDocKind } from "@vanr/contract";
import {
  Button,
  Field,
  Group,
  Input,
  Radio,
  RadioGroup,
  Select,
  SelectItem,
  SwitchRow,
  Textarea,
} from "@vanr/ui";
import { useEffect } from "react";
import { AppLink } from "../../app/navigation.tsx";
import { useMessages } from "../../i18n/react.tsx";
import {
  BASE_SUMMARY_MAX,
  DOC_KINDS,
  isDeskDecisionItem,
  PATH_MAX,
  PRECEDENT_KINDS,
  PRECEDENT_MAX,
  type PrecedentDraft,
  type PrecedentKind,
  REPLY_MAX,
  TITLE_MAX,
  type WikiDraft,
} from "./payload.ts";
import { WikiDiff } from "./WikiDiff.tsx";

type Target = "new" | "existing";

export type WikiFields = { title: string; body: string; docKind: WikiDocKind };
export type LoadedPage = WikiFields & { id: string; slug: string; version: number };
export type PageSync = "idle" | "loading" | "ready" | "failed" | "replaced";

export type Capture = {
  precedentOn: boolean;
  precedent: PrecedentDraft;
  wikiOn: boolean;
  target: Target;
  /** The new page's draft. It never takes text from a page picked to edit, which may be restricted. */
  fresh: WikiFields;
  picked: string | null;
  page: LoadedPage | null;
  pageSync: PageSync;
  /** The edit of the loaded page. It never goes to a new page. */
  edit: WikiFields;
  refreshed: boolean;
  replyOn: boolean;
  replyText: string;
  knowledgeAction: DeskKnowledgeAction;
  baseRecord: { databaseId: string; summary: string };
  resumeAi: boolean;
};

type CaptureItem = Pick<DecisionItem, "kind" | "processRunId" | "sectorId" | "subjectKind" | "title">;

const KNOWLEDGE_ACTIONS = [
  "none",
  "faq_external",
  "base_record",
  "policy",
] as const satisfies readonly DeskKnowledgeAction[];
const NO_BASE = "none";
const EMPTY_EDIT: WikiFields = { title: "", body: "", docKind: "doc" };

const fieldsOf = (page: WikiFields): WikiFields => ({
  title: page.title,
  body: page.body,
  docKind: page.docKind,
});
const sameFields = (a: WikiFields, b: WikiFields) =>
  a.title === b.title && a.body === b.body && a.docKind === b.docKind;

const defaultDocKind = (item: CaptureItem): WikiDocKind =>
  isDeskDecisionItem(item) ? "faq_external" : item.processRunId !== null ? "policy" : "doc";

export function newCapture(item: CaptureItem): Capture {
  return {
    precedentOn: false,
    precedent: { text: "", kind: "decision", path: "", scope: "sector" },
    wikiOn: false,
    target: "new",
    fresh: { title: item.title, body: "", docKind: defaultDocKind(item) },
    picked: null,
    page: null,
    pageSync: "idle",
    edit: EMPTY_EDIT,
    refreshed: false,
    replyOn: false,
    replyText: "",
    knowledgeAction: "none",
    baseRecord: { databaseId: "", summary: "" },
    resumeAi: false,
  };
}

const editedPage = (capture: Capture): LoadedPage | null =>
  capture.page !== null && capture.page.slug === capture.picked && capture.pageSync === "ready"
    ? capture.page
    : null;

const deskDocKind = (action: DeskKnowledgeAction): WikiDocKind | null =>
  action === "faq_external" || action === "policy" ? action : null;

export function deskActionsOf(capture: Capture): DeskDecisionActions {
  return {
    replyCustomer: capture.replyOn ? { text: capture.replyText.trim() } : null,
    knowledgeAction: capture.knowledgeAction,
    baseRecord:
      capture.knowledgeAction === "base_record"
        ? {
            databaseId: capture.baseRecord.databaseId || null,
            summary: capture.baseRecord.summary.trim() || null,
          }
        : null,
    resumeAi: capture.resumeAi,
  };
}

export function draftsOf(
  capture: Capture,
  desk = false,
): { precedent: PrecedentDraft | null; wiki: WikiDraft | null } {
  const lockedKind = desk ? deskDocKind(capture.knowledgeAction) : null;
  const page = editedPage(capture);
  const draft: WikiDraft | null = !(desk ? lockedKind !== null : capture.wikiOn)
    ? null
    : capture.target === "new"
      ? { pageId: null, ...capture.fresh, version: null }
      : page === null
        ? // No page picked, or the picked one is loading, failed, or replaced: held back.
          { pageId: "", ...capture.edit, version: null }
        : // Bound to the page's immutable id so a reused slug can never overwrite another page.
          { pageId: page.id, ...capture.edit, version: page.version };
  const wiki = draft !== null && lockedKind !== null ? { ...draft, docKind: lockedKind } : draft;
  return { precedent: capture.precedentOn ? capture.precedent : null, wiki };
}

export function GapResolver({
  workspaceId,
  item,
  capture,
  onChange,
}: {
  workspaceId: string;
  item: CaptureItem;
  capture: Capture;
  onChange: (capture: Capture) => void;
}) {
  const t = useMessages("decisions");
  const set = (next: Partial<Capture>) => onChange({ ...capture, ...next });
  if (isDeskDecisionItem(item))
    return <DeskActs workspaceId={workspaceId} item={item} capture={capture} onChange={onChange} />;
  const mode =
    capture.precedentOn && capture.wikiOn
      ? "both"
      : capture.precedentOn
        ? "precedent"
        : capture.wikiOn
          ? "wiki"
          : "once";

  return (
    <Group label={t("capture.title")} list={false}>
      <p className="decision-note" aria-live="polite">
        {t(`capture.mode.${mode}`)}
      </p>
      <PrecedentAct item={item} capture={capture} onChange={onChange} />
      <SwitchRow
        title={t("capture.wiki")}
        detail={t("capture.wiki.hint")}
        checked={capture.wikiOn}
        onCheckedChange={(on) => set({ wikiOn: on })}
      />
      {capture.wikiOn && <WikiEditor workspaceId={workspaceId} capture={capture} onChange={onChange} />}
    </Group>
  );
}

function PrecedentAct({
  item,
  capture,
  onChange,
}: {
  item: CaptureItem;
  capture: Capture;
  onChange: (capture: Capture) => void;
}) {
  const t = useMessages("decisions");
  const set = (next: Partial<Capture>) => onChange({ ...capture, ...next });
  const setPrecedent = (next: Partial<PrecedentDraft>) =>
    set({ precedent: { ...capture.precedent, ...next } });
  const precedentAllowed = item.sectorId !== null;
  return (
    <>
      <SwitchRow
        title={t("capture.precedent")}
        detail={precedentAllowed ? t("capture.precedent.hint") : t("capture.precedent.noSector")}
        checked={capture.precedentOn}
        disabled={!precedentAllowed}
        onCheckedChange={(on) => set({ precedentOn: on })}
      />
      {capture.precedentOn && (
        <div className="decision-form">
          <Field label={t("precedent.text")} hint={t("precedent.text.hint")}>
            <Textarea
              value={capture.precedent.text}
              maxLength={PRECEDENT_MAX}
              rows={3}
              onChange={(event) => setPrecedent({ text: event.target.value })}
            />
          </Field>
          <div className="decision-form__row">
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
    </>
  );
}

function WikiEditor({
  workspaceId,
  capture,
  onChange,
  lockedKind,
}: {
  workspaceId: string;
  capture: Capture;
  onChange: (capture: Capture) => void;
  lockedKind?: WikiDocKind;
}) {
  const t = useMessages("decisions");
  const set = (next: Partial<Capture>) => onChange({ ...capture, ...next });
  const draft = capture.target === "new" ? capture.fresh : capture.edit;
  const setWiki = (next: Partial<WikiFields>) =>
    capture.target === "new"
      ? set({ fresh: { ...capture.fresh, ...next } })
      : set({ edit: { ...capture.edit, ...next } });
  const page = editedPage(capture);
  const loaded = (next: LoadedPage) => {
    const current = capture.page;
    if (current === null || current.slug !== next.slug)
      return set({ page: next, edit: fieldsOf(next), refreshed: false, pageSync: "ready" });
    if (current.id !== next.id) return set({ pageSync: "replaced" });
    const nextEdit: WikiFields = {
      title: capture.edit.title === current.title ? next.title : capture.edit.title,
      body: capture.edit.body === current.body ? next.body : capture.edit.body,
      docKind: capture.edit.docKind === current.docKind ? next.docKind : capture.edit.docKind,
    };
    const keptOwn =
      nextEdit.title !== next.title || nextEdit.body !== next.body || nextEdit.docKind !== next.docKind;
    set({
      page: next,
      edit: nextEdit,
      refreshed: keptOwn && (next.version !== current.version || !sameFields(next, current)),
      pageSync: "ready",
    });
  };
  const convertsFrom =
    lockedKind !== undefined && capture.target === "existing" && page !== null && page.docKind !== lockedKind
      ? page.docKind
      : null;
  return (
    <div className="decision-form">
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
          pageSync={capture.pageSync}
          onPick={(slug) =>
            set({
              picked: slug,
              page: null,
              pageSync: "loading",
              edit: EMPTY_EDIT,
              refreshed: false,
            })
          }
          onLoaded={loaded}
          onSync={(pageSync) => set({ pageSync })}
        />
      )}
      {capture.target === "existing" && page !== null && capture.refreshed && (
        <p className="decision-form__note" role="status">
          {t("wiki.page.refreshed")}
        </p>
      )}
      {(capture.target === "new" || page !== null) && (
        <>
          <div className="decision-form__row">
            <Field
              label={t("wiki.title")}
              hint={
                capture.target === "existing" &&
                capture.refreshed &&
                page !== null &&
                draft.title !== page.title
                  ? t("wiki.conflict.title", { latest: page.title })
                  : undefined
              }
            >
              <Input
                value={draft.title}
                maxLength={TITLE_MAX}
                onChange={(event) => setWiki({ title: event.target.value })}
              />
            </Field>
            {lockedKind === undefined && (
              <Field
                label={t("wiki.docKind")}
                hint={
                  capture.target === "existing" &&
                  capture.refreshed &&
                  page !== null &&
                  draft.docKind !== page.docKind
                    ? t("wiki.conflict.docKind", { latest: t(`wiki.docKind.${page.docKind}`) })
                    : undefined
                }
              >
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
            )}
          </div>
          {convertsFrom !== null && (
            <p className="decision-form__note" role="status">
              {t("desk.knowledge.converts", { kind: t(`wiki.docKind.${convertsFrom}`) })}
            </p>
          )}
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
  );
}

function DeskActs({
  workspaceId,
  item,
  capture,
  onChange,
}: {
  workspaceId: string;
  item: CaptureItem;
  capture: Capture;
  onChange: (capture: Capture) => void;
}) {
  const t = useMessages("decisions");
  const set = (next: Partial<Capture>) => onChange({ ...capture, ...next });
  const lockedKind = deskDocKind(capture.knowledgeAction);
  return (
    <>
      <Group label={t("desk.reply.title")} list={false}>
        <SwitchRow
          title={t("desk.reply.switch")}
          detail={capture.replyOn ? t("desk.reply.on") : t("desk.reply.off")}
          checked={capture.replyOn}
          onCheckedChange={(on) => set({ replyOn: on })}
        />
        {capture.replyOn && (
          <div className="decision-form">
            <Field label={t("desk.reply.text")} hint={t("desk.reply.text.hint")}>
              <Textarea
                value={capture.replyText}
                maxLength={REPLY_MAX}
                rows={4}
                onChange={(event) => set({ replyText: event.target.value })}
              />
            </Field>
          </div>
        )}
      </Group>
      <Group label={t("desk.knowledge.title")} list={false}>
        <div className="decision-form">
          <Field label={t("desk.knowledge.action")}>
            <RadioGroup
              value={capture.knowledgeAction}
              onValueChange={(value) =>
                set({ knowledgeAction: KNOWLEDGE_ACTIONS.find((action) => action === value) ?? "none" })
              }
            >
              {KNOWLEDGE_ACTIONS.map((action) => (
                <Radio
                  key={action}
                  value={action}
                  label={t(`desk.knowledge.${action}`)}
                  hint={t(`desk.knowledge.${action}.hint`)}
                />
              ))}
            </RadioGroup>
          </Field>
        </div>
        {lockedKind !== null && (
          <WikiEditor
            workspaceId={workspaceId}
            capture={capture}
            onChange={onChange}
            lockedKind={lockedKind}
          />
        )}
        {capture.knowledgeAction === "base_record" && (
          <BaseRecordFields
            workspaceId={workspaceId}
            value={capture.baseRecord}
            onChange={(baseRecord) => set({ baseRecord })}
          />
        )}
        {item.sectorId !== null && <PrecedentAct item={item} capture={capture} onChange={onChange} />}
      </Group>
      <Group label={t("desk.resume.title")} list={false}>
        <SwitchRow
          title={t("desk.resume.switch")}
          detail={t("desk.resume.hint")}
          checked={capture.resumeAi}
          onCheckedChange={(on) => set({ resumeAi: on })}
        />
      </Group>
    </>
  );
}

function BaseRecordFields({
  workspaceId,
  value,
  onChange,
}: {
  workspaceId: string;
  value: Capture["baseRecord"];
  onChange: (value: Capture["baseRecord"]) => void;
}) {
  const t = useMessages("decisions");
  const bases = useApiQuery("listBases", { workspaceId });
  return (
    <div className="decision-form">
      <Field label={t("desk.base")} hint={bases.isError ? t("desk.base.failed") : undefined}>
        <Select
          value={value.databaseId || NO_BASE}
          onValueChange={(id) => onChange({ ...value, databaseId: id === NO_BASE ? "" : id })}
        >
          <SelectItem value={NO_BASE}>{t("desk.base.none")}</SelectItem>
          {(bases.data ?? [])
            .filter((base) => base.kind === "database")
            .map((base) => (
              <SelectItem key={base.id} value={base.id}>
                {base.title}
              </SelectItem>
            ))}
        </Select>
      </Field>
      <Field label={t("desk.base.summary")} hint={t("desk.base.summary.hint")}>
        <Textarea
          value={value.summary}
          maxLength={BASE_SUMMARY_MAX}
          rows={3}
          onChange={(event) => onChange({ ...value, summary: event.target.value })}
        />
      </Field>
      <p className="decision-form__note">
        <AppLink route="bases" params={{ workspaceId }}>
          {t("desk.base.open")}
        </AppLink>
      </p>
    </div>
  );
}

function PagePicker({
  workspaceId,
  picked,
  page,
  pageSync,
  onPick,
  onLoaded,
  onSync,
}: {
  workspaceId: string;
  picked: string | null;
  page: LoadedPage | null;
  pageSync: PageSync;
  onPick: (slug: string) => void;
  onLoaded: (page: LoadedPage) => void;
  onSync: (sync: PageSync) => void;
}) {
  const t = useMessages("decisions");
  const pages = useApiQuery("listWikiPages", { workspaceId });
  const read = useApiQuery(
    "getWikiPage",
    { workspaceId, pageId: picked ?? "" },
    { enabled: picked !== null, retry: false },
  );
  const data = read.data;
  const loadedFields =
    data === undefined ? null : { title: data.title, body: data.body, docKind: data.docKind ?? "doc" };
  const replaced =
    page !== null &&
    page.slug === picked &&
    data !== undefined &&
    data.slug === picked &&
    data.id !== undefined &&
    data.id !== page.id;
  const matchesLoaded =
    page !== null &&
    page.slug === picked &&
    data !== undefined &&
    loadedFields !== null &&
    data.slug === picked &&
    data.id === page.id &&
    data.version === page.version &&
    sameFields(page, loadedFields);
  const nextSync: PageSync =
    picked === null
      ? "idle"
      : read.isFetching
        ? "loading"
        : replaced
          ? "replaced"
          : read.isError || (data !== undefined && data.id === undefined)
            ? "failed"
            : matchesLoaded
              ? "ready"
              : "loading";

  useEffect(() => {
    if (nextSync !== pageSync) onSync(nextSync);
  }, [nextSync, pageSync, onSync]);

  useEffect(() => {
    if (read.isFetching || read.isError || replaced || data === undefined || data.slug !== picked) return;
    if (data.id === undefined || matchesLoaded) return;
    onLoaded({
      id: data.id,
      slug: data.slug,
      title: data.title,
      body: data.body,
      docKind: data.docKind ?? "doc",
      version: data.version,
    });
  }, [read.isFetching, read.isError, replaced, data, picked, matchesLoaded, onLoaded]);

  const list = pages.data ?? [];
  return (
    <>
      <Field
        label={t("wiki.page")}
        hint={
          pages.isError ? t("wiki.page.failed") : nextSync === "loading" ? t("wiki.page.loading") : undefined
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
      {(nextSync === "failed" || nextSync === "replaced") && (
        <div className="decision-form__note decision-note--action" data-tone="danger" role="alert">
          <span>{t(nextSync === "replaced" ? "wiki.page.replaced" : "wiki.page.unavailable")}</span>
          {nextSync === "failed" && (
            <Button variant="quiet" size="sm" onClick={() => void read.refetch()}>
              {t("action.retry")}
            </Button>
          )}
        </div>
      )}
    </>
  );
}
