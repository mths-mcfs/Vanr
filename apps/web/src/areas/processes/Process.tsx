// One process: who it is (its sector, what starts it, whether it is published), its working copy shown three ways
// (document, flow, code) over the same spec, what still keeps it from being published, and its life: save,
// publish, start a run, pause, archive, delete, its versions, dry runs and runs. The versions, the dry run, the
// runs and each step of the document are sub-views with their own address (`?panel=…`, `?step=…`), so the
// browser's back works and the working copy stays in memory while the person looks at them. Switching views never
// loses an edit: the code view keeps the person until its text is a spec, and keeps that text while they look at
// another sub-view. The editor starts from what the server holds when the screen opens and follows it while there
// is nothing unsaved. What would replace or leave unsaved changes (code that is not a spec yet included) asks
// first: opening or restoring a version, starting a run. Only a sector lead or a workspace admin is offered the
// changes, while the process is not archived; anyone else reads, with every view locked.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Process } from "@vanr/contract";
import {
  Button,
  Callout,
  ConfirmDialog,
  Group,
  GroupLabel,
  IdentityRow,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  Row,
  Screen,
  Tile,
} from "@vanr/ui";
import { ChevronLeft, Ellipsis, Workflow } from "lucide-react";
import { lazy, type ReactElement, Suspense, useMemo, useState } from "react";
import { z } from "zod";
import { AppLink, useGo, useRouteParams, useSearch } from "../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import type { BrokenCode } from "./CodeMode.tsx";
import { DocumentMode, StepView } from "./DocumentMode.tsx";
import { PublishDialog, StartRunDialog } from "./Lifecycle.tsx";
import { RunsPanel } from "./Runs.tsx";
import { SimulatePanel } from "./Simulate.tsx";
import {
  IssueList,
  processKeys,
  sectorTone,
  useDateTime,
  useManagedSectors,
  useOutcome,
  useSectors,
} from "./shared.tsx";
import {
  blankSpec,
  issuesByStep,
  issuesOf,
  type ProcessSpec,
  type ProcessTrigger,
  readSpec,
  sameSpec,
} from "./spec.ts";
import { VersionsPanel } from "./Versions.tsx";

const CodeMode = lazy(() => import("./CodeMode.tsx").then((module) => ({ default: module.CodeMode })));
const FlowMode = lazy(() => import("./FlowMode.tsx").then((module) => ({ default: module.FlowMode })));

export const MODES = ["document", "flow", "code"] as const;
export type Mode = (typeof MODES)[number];
const PANELS = ["versions", "simulate", "runs"] as const;

/** Where the screen is: the view of the definition, and the sub-view open over it, if any. */
const Address = z.object({
  view: z.enum(MODES).optional(),
  panel: z.enum(PANELS).optional(),
  step: z.string().min(1).optional(),
  version: z.string().regex(/^\d+$/).optional(),
});
type Address = z.infer<typeof Address>;
const HOME: Address = {};

/** What the server holds for the editor: the draft, else the version runs use; `at` is the process's update. */
type Source = { spec: unknown; at: string };

/** Something that replaces or leaves the working copy, held until the person says to go on. */
type Leaving = { proceed: () => void } & ({ action: "start" } | { action: "open" | "restore"; n: number });

export function ProcessScreen() {
  const { workspaceId, processId } = useRouteParams("process");
  return (
    <ProcessLoader key={`${workspaceId}/${processId}`} workspaceId={workspaceId} processId={processId} />
  );
}

function ProcessLoader({ workspaceId, processId }: { workspaceId: string; processId: string }) {
  const t = useMessages("processes");
  const shell = useMessages("shell");
  const query = useApiQuery("getProcess", { workspaceId, processId });
  const process = query.data;
  // With no draft, the editor starts from the version runs use.
  const published = process !== undefined && process.draftSpec === null ? process.version : null;
  const version = useApiQuery(
    "getProcessVersion",
    published === null ? undefined : { workspaceId, processId, n: String(published) },
    { enabled: published !== null },
  );
  // Read after the screen opened, and read well: a copy cached from an earlier visit never seeds the editor, even
  // when the read that should replace it fails.
  const current: Source | null =
    process === undefined || !query.isFetchedAfterMount || query.isError
      ? null
      : process.draftSpec !== null
        ? { spec: process.draftSpec, at: process.updatedAt }
        : published === null
          ? { spec: blankSpec(process.name), at: process.updatedAt }
          : version.data !== undefined && version.data.n === published
            ? { spec: version.data.spec, at: process.updatedAt }
            : null;
  // The last state the server was read in; a newer read replaces it once its spec is in.
  const [source, setSource] = useState<Source | null>(null);
  if (
    current !== null &&
    (source === null || source.at !== current.at || !sameSpec(source.spec, current.spec))
  )
    setSource(current);
  useDocumentTitle(process?.name ?? shell("route.process"));
  if (source === null && query.isError)
    return (
      <Screen width="narrow" className="processes">
        {/* The process is not known, so there is no identity row to carry the page's heading. */}
        <h1 className="vr-visually-hidden">{shell("route.process")}</h1>
        <ScreenError
          title={t("process.failed")}
          error={query.error}
          onRetry={() => void query.refetch()}
          namespace="processes"
        />
      </Screen>
    );
  // A version that could not be read is said so, never shown as an empty process.
  if (process !== undefined && source === null && current === null && version.isError)
    return (
      <Screen width="narrow" className="processes">
        <Group>
          <IdentityRow
            nameAs="h1"
            tile={<Tile tone={sectorTone(process.sectorId)} icon={Workflow} />}
            name={process.name}
            value={t(`state.${process.status}`)}
          />
        </Group>
        <ScreenError
          title={t("process.versionFailed", { n: published ?? 0 })}
          error={version.error}
          onRetry={() => void version.refetch()}
          namespace="processes"
        />
      </Screen>
    );
  if (process === undefined || source === null) return <ScreenLoading />;
  return <ProcessEditor workspaceId={workspaceId} process={process} source={source} />;
}

function ProcessEditor({
  workspaceId,
  process,
  source,
}: {
  workspaceId: string;
  process: Process;
  source: Source;
}) {
  const t = useMessages("processes");
  const common = useMessages("common");
  const go = useGo();
  const address = useSearch(Address, HOME);
  const outcome = useOutcome(workspaceId, process.id);
  const sectors = useSectors(workspaceId);
  const access = useManagedSectors(workspaceId, [process.sectorId]);
  const readable = useMemo(() => readSpec(source.spec), [source]);
  // The working copy and the copy last saved, to tell whether there is anything to save.
  const [spec, setSpec] = useState<ProcessSpec>(() => readable ?? blankSpec(process.name));
  const [saved, setSaved] = useState<ProcessSpec | null>(readable);
  const [synced, setSynced] = useState(source);
  const [broken, setBroken] = useState<BrokenCode | null>(null);
  const [codeKey, setCodeKey] = useState(0);
  const [opened, setOpened] = useState<number | null>(null);
  const [leaving, setLeaving] = useState<Leaving | null>(null);
  const [dialog, setDialog] = useState<"publish" | "start" | "archive" | "delete" | null>(null);
  const issues = useMemo(() => issuesOf(spec), [spec]);
  const dirty = saved === null || !sameSpec(spec, saved);
  // A newer read of the server replaces a working copy with nothing unsaved in it.
  if (synced !== source) {
    setSynced(source);
    const next = readSpec(source.spec);
    if (next !== null && !dirty && broken === null && !sameSpec(next, saved)) {
      setSpec(next);
      setSaved(next);
      setOpened(null);
    }
  }
  const versions = useApiQuery("listProcessVersions", { workspaceId, processId: process.id });
  const update = useApiMutation("updateProcess", { invalidates: () => processKeys(workspaceId, process.id) });
  const pause = useApiMutation("pauseProcess", { invalidates: () => processKeys(workspaceId, process.id) });
  const resume = useApiMutation("resumeProcess", { invalidates: () => processKeys(workspaceId, process.id) });
  const archive = useApiMutation("archiveProcess", {
    invalidates: () => processKeys(workspaceId, process.id),
  });
  const remove = useApiMutation("deleteProcess", {
    invalidates: () => [{ method: "listProcesses", args: { workspaceId } }],
  });
  const archived = process.status === "archived";
  const manage = access.manages(process.sectorId);
  const changeable = manage && !archived;
  const sector = sectors.sector(process.sectorId);
  const sectorHalted = sector !== undefined && (sector.status === "paused" || sector.archivedAt !== null);

  // The view of the definition: the address's, else the document (the code when the draft is not a spec). Code
  // that is not a spec yet keeps the person in the code view whatever the address says.
  const mode: Mode = broken !== null ? "code" : (address.view ?? (readable === null ? "code" : "document"));
  const params = { workspaceId, processId: process.id };
  const visit = (search: Address, replace = false) => void go("process", params, { search, replace });
  /** The address of a sub-view, keeping the view of the definition to come back to. */
  const at = (search: Address): Address => ({
    ...(address.view === undefined ? {} : { view: address.view }),
    ...search,
  });
  const link = (search: Address): ReactElement => (
    <AppLink route="process" params={params} search={at(search)} />
  );
  const back = at({});

  // Changes not saved: edits, or code that is not a spec yet. Only a person who may change the process has any.
  const unsaved = changeable && (dirty || broken !== null);
  /** Goes on at once with nothing unsaved; else asks first. */
  const guard = (next: Leaving) => (unsaved ? setLeaving(next) : next.proceed());

  const edit = (next: ProcessSpec) => {
    if (!changeable) return;
    setSpec(next);
    setOpened(null);
  };

  const save = async (): Promise<boolean> => {
    if (broken !== null || !changeable) return false;
    const sent = spec;
    try {
      const result = await update.mutateAsync({
        workspaceId,
        processId: process.id,
        body: {
          draftSpec: sent,
          ...(sent.name.trim() !== "" && sent.name !== process.name ? { name: sent.name } : {}),
        },
      });
      // The server keeps the edges in its own order; the working copy follows only if nothing changed since.
      const stored = readSpec(result.process.draftSpec) ?? sent;
      setSaved(stored);
      setSpec((current) => (current === sent ? stored : current));
      outcome.done(t("save.done"));
      return true;
    } catch (error) {
      outcome.failed(error);
      return false;
    }
  };

  /** Makes a spec the working copy, the code view's text included. */
  const take = (next: ProcessSpec) => {
    setSpec(next);
    setBroken(null);
    setCodeKey((key) => key + 1);
  };
  const openVersion = (next: ProcessSpec, n: number) => {
    take(next);
    setOpened(n);
    visit(back);
  };

  // Something to publish: a saved draft or changes not saved yet. Without it the screen has no primary action.
  const publishable = changeable && (dirty || broken !== null || process.draftSpec !== null);
  const canPublish = publishable && broken === null && issues.length === 0;
  const runnable = manage && process.version !== null && process.status === "active" && !sectorHalted;
  const name = spec.name.trim() === "" ? process.name : spec.name;

  // A step of the document, open as its own sub-view. Not while the code is not a spec: the document is locked.
  const openStep = broken === null ? spec.steps.find((each) => each.id === address.step) : undefined;
  const panel = address.panel;

  const dialogs = (
    <>
      {dialog === "publish" && (
        <PublishDialog
          workspaceId={workspaceId}
          process={process}
          saveFirst={dirty ? save : null}
          onClose={(published) => {
            setDialog(null);
            if (published) setSaved(spec);
          }}
        />
      )}
      {dialog === "start" && (
        <StartRunDialog workspaceId={workspaceId} process={process} onClose={() => setDialog(null)} />
      )}
      <ConfirmDialog
        open={leaving !== null}
        onOpenChange={(open) => !open && setLeaving(null)}
        tone="danger"
        title={leaving?.action === "start" ? t("start.leave.title") : t("open.title")}
        description={
          leaving?.action === "start"
            ? t("start.leave.body")
            : leaving?.action === "restore"
              ? t("restore.leave.body", { n: leaving.n })
              : t("open.body", { n: leaving?.n ?? 0 })
        }
        confirmLabel={
          leaving?.action === "start"
            ? t("start.leave.confirm")
            : leaving?.action === "restore"
              ? t("restore.leave.confirm", { n: leaving.n })
              : t("open.confirm", { n: leaving?.n ?? 0 })
        }
        cancelLabel={common("action.cancel")}
        onConfirm={() => {
          const held = leaving;
          setLeaving(null);
          held?.proceed();
        }}
      />
      <ConfirmDialog
        open={dialog === "archive"}
        onOpenChange={(open) => !open && setDialog(null)}
        tone="danger"
        title={t("archive.title", { name })}
        description={t("archive.body")}
        confirmLabel={t("archive.confirm")}
        cancelLabel={common("action.cancel")}
        confirming={archive.isPending}
        onConfirm={() =>
          archive.mutate(
            { workspaceId, processId: process.id },
            {
              onSuccess: () => {
                outcome.done(t("archive.done"));
                setDialog(null);
              },
              onError: (error) => {
                outcome.failed(error);
                setDialog(null);
              },
            },
          )
        }
      />
      <ConfirmDialog
        open={dialog === "delete"}
        onOpenChange={(open) => !open && setDialog(null)}
        tone="danger"
        title={t("delete.title", { name })}
        description={t("delete.body")}
        confirmLabel={t("delete.confirm")}
        cancelLabel={common("action.cancel")}
        confirming={remove.isPending}
        onConfirm={() =>
          remove.mutate(
            { workspaceId, processId: process.id },
            {
              onSuccess: () => {
                outcome.done(t("delete.done"));
                void go("processes", { workspaceId });
              },
              onError: (error) => {
                outcome.failed(error);
                setDialog(null);
              },
            },
          )
        }
      />
    </>
  );

  const backLink = (
    <AppLink
      route="process"
      params={params}
      search={back}
      className="processes__back"
      aria-label={t("process.back", { name })}
    >
      <ChevronLeft size={16} aria-hidden="true" />
      {name}
    </AppLink>
  );

  if (openStep !== undefined)
    return (
      <Screen width="narrow" className="processes processes--sub">
        {backLink}
        <StepView
          spec={spec}
          step={openStep}
          issues={changeable ? (issuesByStep(issues, spec).get(openStep.id) ?? []) : []}
          tone={sectorTone(process.sectorId)}
          readOnly={!changeable}
          onChange={edit}
          onRemove={(next) => {
            edit(next);
            visit(back, true);
          }}
        />
        {dialogs}
      </Screen>
    );

  if (panel === "versions")
    return (
      <Screen className="processes processes--sub">
        {backLink}
        <VersionsPanel
          workspaceId={workspaceId}
          process={process}
          versions={versions.data ?? []}
          picked={address.version === undefined ? null : Number(address.version)}
          link={(n) => link({ panel: "versions", version: String(n) })}
          changeable={changeable}
          onOpen={(next, n) => guard({ action: "open", n, proceed: () => openVersion(next, n) })}
          beforeRestore={(n, proceed) => guard({ action: "restore", n, proceed })}
          onRestored={(next) => {
            take(next);
            setSaved(next);
            setOpened(null);
          }}
        />
        {dialogs}
      </Screen>
    );

  if (panel === "simulate")
    return (
      <Screen width="narrow" className="processes processes--sub">
        {backLink}
        <SimulatePanel
          workspaceId={workspaceId}
          process={process}
          versions={versions.data ?? []}
          dirty={unsaved}
        />
        {dialogs}
      </Screen>
    );

  if (panel === "runs")
    return (
      <Screen className="processes processes--sub">
        {backLink}
        <RunsPanel workspaceId={workspaceId} processId={process.id} />
        {dialogs}
      </Screen>
    );

  const menu: { key: string; label: string; onSelect: () => void; disabled?: boolean; danger?: boolean }[] = [
    ...(changeable
      ? [
          {
            key: "save",
            label: t("process.save"),
            disabled: !dirty || broken !== null,
            onSelect: () => void save(),
          },
        ]
      : []),
    ...(manage
      ? [
          {
            key: "start",
            label: t("process.start"),
            disabled: !runnable,
            onSelect: () => guard({ action: "start", proceed: () => setDialog("start") }),
          },
          process.status === "paused"
            ? {
                key: "resume",
                label: t("process.resume"),
                disabled: resume.isPending,
                onSelect: () =>
                  resume.mutate(
                    { workspaceId, processId: process.id },
                    { onSuccess: () => outcome.done(t("process.resumed")), onError: outcome.failed },
                  ),
              }
            : {
                key: "pause",
                label: t("process.pause"),
                disabled: process.status !== "active" || pause.isPending,
                onSelect: () =>
                  pause.mutate(
                    { workspaceId, processId: process.id, body: {} },
                    { onSuccess: () => outcome.done(t("process.paused")), onError: outcome.failed },
                  ),
              },
          {
            key: "archive",
            label: t("process.archive"),
            disabled: archived,
            onSelect: () => setDialog("archive"),
          },
          { key: "delete", label: t("process.delete"), danger: true, onSelect: () => setDialog("delete") },
        ]
      : []),
  ];

  const pending = unsaved
    ? t("process.unsaved")
    : changeable && process.draftSpec !== null && process.version !== null
      ? t("process.unpublished")
      : null;

  return (
    <Screen width="wide" className="processes processes--editor">
      {(publishable || menu.length > 0) && (
        <div className="processes__bar" role="toolbar" aria-label={t("process.actions")}>
          {pending !== null && <span className="processes__pending">{pending}</span>}
          {publishable && (
            <Button variant="primary" disabled={!canPublish} onClick={() => setDialog("publish")}>
              {t("process.publish")}
            </Button>
          )}
          {menu.length > 0 && (
            <Menu>
              <MenuTrigger asChild>
                <Button
                  variant="ghost"
                  icon={<Ellipsis size={18} aria-hidden="true" />}
                  aria-label={t("process.more")}
                />
              </MenuTrigger>
              <MenuContent align="end">
                {menu.map((item) => (
                  <MenuItemOf key={item.key} item={item} />
                ))}
              </MenuContent>
            </Menu>
          )}
        </div>
      )}

      <Identity
        workspaceId={workspaceId}
        process={process}
        spec={spec}
        name={name}
        sectorName={sectors.name(process.sectorId)}
        issues={publishable ? issues : null}
      />

      {archived ? (
        <p className="processes__notice">{t("process.archivedNote")}</p>
      ) : (
        !manage && access.settled && <p className="processes__notice">{t("process.readOnly")}</p>
      )}
      {!archived && sector !== undefined && sectorHalted && (
        <p className="processes__notice" data-tone="warning">
          {sector.archivedAt !== null
            ? t("process.sectorArchived", { sector: sector.name })
            : t("process.sectorPaused", { sector: sector.name })}
        </p>
      )}
      {readable === null && (
        <p className="processes__notice" data-tone="warning">
          {t("process.unreadable")}
        </p>
      )}
      {opened !== null && <p className="processes__notice">{t("process.opened", { n: opened })}</p>}

      <div className="processes__definition-head">
        <GroupLabel>{t("process.definition")}</GroupLabel>
        <fieldset className="processes__mode-switch">
          <legend className="vr-visually-hidden">{t("mode.label")}</legend>
          {MODES.map((each) => (
            <button
              key={each}
              type="button"
              aria-pressed={mode === each}
              className="processes__mode"
              disabled={broken !== null && each !== mode}
              onClick={() =>
                broken === null && visit({ ...(each === "document" ? {} : { view: each }) }, true)
              }
            >
              {t(`mode.${each}`)}
            </button>
          ))}
        </fieldset>
      </div>
      {broken !== null && (
        <Callout
          tone="danger"
          title={t("code.stuck")}
          className="processes__stuck"
          actions={
            <Button
              variant="quiet"
              onClick={() => {
                setBroken(null);
                setCodeKey((key) => key + 1);
              }}
            >
              {t("code.discard")}
            </Button>
          }
        >
          {t("code.stuck.body")}
        </Callout>
      )}
      {mode === "document" && (
        <DocumentMode
          workspaceId={workspaceId}
          sectorId={process.sectorId}
          spec={spec}
          issues={changeable ? issues : []}
          readOnly={!changeable}
          stepLink={(id) => link({ step: id })}
          onChange={edit}
        />
      )}
      {mode === "flow" && (
        <Suspense fallback={<ScreenLoading />}>
          <FlowMode
            spec={spec}
            readOnly={!changeable}
            onChange={edit}
            onOpenStep={(id) => visit(at({ step: id }))}
          />
        </Suspense>
      )}
      {mode === "code" && (
        <Suspense fallback={<ScreenLoading />}>
          <CodeMode
            key={codeKey}
            spec={spec}
            broken={broken}
            readOnly={!changeable}
            onChange={edit}
            onBlocked={setBroken}
          />
        </Suspense>
      )}

      <Life workspaceId={workspaceId} process={process} link={link} />
      {dialogs}
    </Screen>
  );
}

function MenuItemOf({
  item,
}: {
  item: { label: string; onSelect: () => void; disabled?: boolean; danger?: boolean };
}) {
  return (
    <>
      {item.danger === true && <MenuSeparator />}
      <MenuItem
        disabled={item.disabled}
        tone={item.danger === true ? "danger" : "default"}
        onSelect={item.onSelect}
      >
        {item.label}
      </MenuItem>
    </>
  );
}

/** What starts the process, in a few words: the first way, and how many more there are. */
function useTriggerText() {
  const t = useMessages("processes");
  const one = (trigger: ProcessTrigger) =>
    trigger.kind === "event" && trigger.event.trim() !== ""
      ? t("trigger.eventNamed", { event: trigger.event })
      : t(`trigger.${trigger.kind}`);
  return {
    one,
    /** "When it runs", for the identity's sentence. */
    when: (triggers: readonly ProcessTrigger[]) => {
      const [first] = triggers;
      if (first === undefined) return t("when.none");
      const head =
        first.kind === "event" && first.event.trim() !== ""
          ? t("when.eventNamed", { event: first.event })
          : t(`when.${first.kind}`);
      return triggers.length > 1 ? t("when.more", { when: head, count: triggers.length - 1 }) : head;
    },
  };
}

/** The first group: the process itself, what starts it, the sector it belongs to and what keeps it unpublished. */
function Identity({
  workspaceId,
  process,
  spec,
  name,
  sectorName,
  issues,
}: {
  workspaceId: string;
  process: Process;
  spec: ProcessSpec;
  name: string;
  sectorName: string;
  /** What keeps it from being published, while there is something to publish; null otherwise. */
  issues: ReturnType<typeof issuesOf> | null;
}) {
  const t = useMessages("processes");
  const triggers = useTriggerText();
  const [showIssues, setShowIssues] = useState(false);
  const what = (spec.description ?? "").trim() || process.description.trim();
  const when = triggers.when(spec.triggers);
  return (
    <Group className="processes__identity">
      <IdentityRow
        nameAs="h1"
        tile={<Tile tone={sectorTone(process.sectorId)} icon={Workflow} />}
        name={name}
        description={what === "" ? t("identity.when", { when }) : t("identity.sentence", { when, what })}
        value={t(`state.${process.status}`)}
        valueTone={process.status === "active" ? "strong" : "muted"}
      />
      <Row
        kind="property"
        title={t("identity.trigger")}
        value={spec.triggers.map(triggers.one).join(", ") || t("when.none")}
      />
      <Row
        kind="property"
        title={t("identity.sector")}
        value={sectorName}
        link={<AppLink route="sector" params={{ workspaceId, sectorId: process.sectorId }} />}
      />
      {process.status === "paused" && process.pausedReason !== null && (
        <Row kind="property" title={t("identity.pausedWhy")} value={process.pausedReason} />
      )}
      {issues !== null &&
        (issues.length === 0 ? (
          <Row kind="property" title={t("ready.title")} value={t("ready.yes")} />
        ) : (
          <Row
            kind="property"
            title={t("ready.title")}
            value={t("ready.count", { count: issues.length })}
            trailing={null}
            onClick={() => setShowIssues((open) => !open)}
          />
        ))}
      {issues !== null && issues.length > 0 && showIssues && (
        <div className="processes__issues-row">
          <IssueList issues={issues} label={t("process.issues")} />
        </div>
      )}
    </Group>
  );
}

/** The process's life, each a sub-view: its versions, a dry run, and its runs with how the last one went. */
function Life({
  workspaceId,
  process,
  link,
}: {
  workspaceId: string;
  process: Process;
  link: (search: Address) => ReactElement;
}) {
  const t = useMessages("processes");
  const date = useDateTime();
  const last = useApiQuery("listProcessRuns", {
    workspaceId,
    processId: process.id,
    query: { limit: 1 },
  });
  const run = last.data?.runs[0];
  const simulable = process.draftSpec !== null || process.version !== null;
  return (
    <Group label={t("life.title")}>
      <Row
        title={t("versions.title")}
        value={process.version === null ? t("row.unpublished") : t("life.versions", { n: process.version })}
        link={link({ panel: "versions" })}
      />
      {simulable ? (
        <Row title={t("sim.title")} value={t("life.simulate")} link={link({ panel: "simulate" })} />
      ) : (
        <Row title={t("sim.title")} value={t("life.simulate.none")} />
      )}
      <Row
        title={t("runs.title")}
        value={
          run === undefined
            ? last.isPending
              ? ""
              : t("runs.none")
            : t("life.lastRun", { status: t(`run.status.${run.status}`), when: date(run.createdAt) })
        }
        valueTone={run?.status === "waiting" ? "decision" : "muted"}
        link={link({ panel: "runs" })}
      />
    </Group>
  );
}
