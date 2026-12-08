// One process: its working copy shown three ways (document, flow, code) over the same spec, what still keeps it
// from being published, and its life: save, publish, dry run, start a run, pause, archive, delete, its versions
// and its runs. Switching views never loses an edit: the code view keeps the person until its text is a spec,
// and keeps that text while they look at another panel. The editor starts from what the server holds when the
// screen opens and follows it while there is nothing unsaved. Only a sector lead or a workspace admin is offered
// the changes; anyone else reads.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { Process } from "@vanr/contract";
import { Button, Callout, ConfirmDialog, Tabs, TabsContent, TabsList, TabsTrigger } from "@vanr/ui";
import { FlaskConical, Play, Save, Upload } from "lucide-react";
import { useMemo, useState } from "react";
import { AppLink, useGo, useRouteParams } from "../../app/navigation.tsx";
import { ScreenError, ScreenLoading, useDocumentTitle } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { type BrokenCode, CodeMode } from "./CodeMode.tsx";
import { DocumentMode } from "./DocumentMode.tsx";
import { FlowMode } from "./FlowMode.tsx";
import { PublishDialog, StartRunDialog } from "./Lifecycle.tsx";
import { RunsPanel } from "./Runs.tsx";
import { SimulateDialog } from "./Simulate.tsx";
import {
  IssueList,
  ProcessState,
  processKeys,
  useManagedSectors,
  useOutcome,
  useSectors,
} from "./shared.tsx";
import { blankSpec, issuesOf, type ProcessSpec, readSpec, sameSpec } from "./spec.ts";
import { VersionsPanel } from "./Versions.tsx";

export const MODES = ["document", "flow", "code"] as const;
export type Mode = (typeof MODES)[number];
const PANELS = ["edit", "runs", "versions"] as const;
type Panel = (typeof PANELS)[number];

/** What the server holds for the editor: the draft, else the version runs use; `at` is the process's update. */
type Source = { spec: unknown; at: string };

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
  // Read after the screen opened: a copy cached from an earlier visit never seeds the editor.
  const current: Source | null =
    process === undefined || !query.isFetchedAfterMount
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
  if (process === undefined && !query.isPending)
    return (
      <div className="page">
        <h1 className="page__title">{shell("route.process")}</h1>
        <ScreenError
          title={t("process.failed")}
          error={query.error}
          onRetry={() => void query.refetch()}
          namespace="processes"
        />
      </div>
    );
  // A version that could not be read is said so, never shown as an empty process.
  if (process !== undefined && source === null && current === null && version.isError)
    return (
      <div className="page">
        <h1 className="page__title">{process.name}</h1>
        <ScreenError
          title={t("process.versionFailed", { n: published ?? 0 })}
          error={version.error}
          onRetry={() => void version.refetch()}
          namespace="processes"
        />
      </div>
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
  const shell = useMessages("shell");
  const common = useMessages("common");
  const go = useGo();
  const outcome = useOutcome(workspaceId, process.id);
  const sectors = useSectors(workspaceId);
  const access = useManagedSectors(workspaceId, [process.sectorId]);
  const readable = useMemo(() => readSpec(source.spec), [source]);
  // The working copy and the copy last saved, to tell whether there is anything to save.
  const [spec, setSpec] = useState<ProcessSpec>(() => readable ?? blankSpec(process.name));
  const [saved, setSaved] = useState<ProcessSpec | null>(readable);
  const [synced, setSynced] = useState(source);
  const [mode, setMode] = useState<Mode>(readable === null ? "code" : "document");
  const [panel, setPanel] = useState<Panel>("edit");
  const [broken, setBroken] = useState<BrokenCode | null>(null);
  const [codeKey, setCodeKey] = useState(0);
  const [focus, setFocus] = useState<string | null>(null);
  const [opened, setOpened] = useState<number | null>(null);
  const [opening, setOpening] = useState<{ spec: ProcessSpec; n: number } | null>(null);
  const [dialog, setDialog] = useState<"publish" | "simulate" | "start" | "archive" | "delete" | null>(null);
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

  const edit = (next: ProcessSpec) => {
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
    setOpening(null);
    setPanel("edit");
  };

  const switchMode = (next: Mode) => {
    if (broken !== null) return;
    setMode(next);
  };
  const openStep = (id: string) => {
    if (broken !== null) return;
    setFocus(id);
    setMode("document");
  };

  const canPublish =
    changeable && broken === null && issues.length === 0 && (dirty || process.draftSpec !== null);
  const runnable = manage && process.version !== null && process.status === "active" && !sectorHalted;
  const name = spec.name.trim() === "" ? process.name : spec.name;

  return (
    <div className="page page--wide processes processes--editor">
      <nav className="processes__crumbs" aria-label={t("process.crumbs")}>
        <AppLink route="processes" params={{ workspaceId }}>
          {shell("route.processes")}
        </AppLink>
        <span aria-hidden="true"> / </span>
        <span>{sectors.name(process.sectorId)}</span>
      </nav>
      <header className="processes__head">
        <div className="processes__lead">
          <h1 className="page__title">{name}</h1>
          <p className="processes__meta">
            <ProcessState process={process} /> ·{" "}
            {process.version === null ? t("row.unpublished") : t("row.version", { n: process.version })}
            {dirty && changeable
              ? ` · ${t("process.unsaved")}`
              : process.draftSpec !== null
                ? ` · ${t("row.draft")}`
                : ""}
          </p>
          {process.status === "paused" && process.pausedReason !== null && (
            <p className="page__muted">{t("row.paused", { reason: process.pausedReason })}</p>
          )}
        </div>
        <div className="processes__actions" role="toolbar" aria-label={t("process.actions")}>
          {changeable && (
            <>
              <Button
                variant={dirty ? "primary" : "secondary"}
                icon={<Save size={16} aria-hidden="true" />}
                loading={update.isPending}
                disabled={!dirty || broken !== null}
                onClick={() => void save()}
              >
                {t("process.save")}
              </Button>
              <Button
                icon={<Upload size={16} aria-hidden="true" />}
                disabled={!canPublish}
                onClick={() => setDialog("publish")}
              >
                {t("process.publish")}
              </Button>
            </>
          )}
          <Button
            icon={<FlaskConical size={16} aria-hidden="true" />}
            disabled={process.draftSpec === null && process.version === null}
            onClick={() => setDialog("simulate")}
          >
            {t("process.simulate")}
          </Button>
          {manage && (
            <>
              <Button
                icon={<Play size={16} aria-hidden="true" />}
                disabled={!runnable}
                onClick={() => setDialog("start")}
              >
                {t("process.start")}
              </Button>
              {process.status === "paused" ? (
                <Button
                  loading={resume.isPending}
                  onClick={() =>
                    resume.mutate(
                      { workspaceId, processId: process.id },
                      { onSuccess: () => outcome.done(t("process.resumed")), onError: outcome.failed },
                    )
                  }
                >
                  {t("process.resume")}
                </Button>
              ) : (
                <Button
                  loading={pause.isPending}
                  disabled={process.status !== "active"}
                  onClick={() =>
                    pause.mutate(
                      { workspaceId, processId: process.id, body: {} },
                      { onSuccess: () => outcome.done(t("process.paused")), onError: outcome.failed },
                    )
                  }
                >
                  {t("process.pause")}
                </Button>
              )}
              <Button disabled={archived} onClick={() => setDialog("archive")}>
                {t("process.archive")}
              </Button>
              <Button variant="danger" onClick={() => setDialog("delete")}>
                {t("process.delete")}
              </Button>
            </>
          )}
        </div>
      </header>

      {archived ? (
        <Callout tone="info">{t("process.archivedNote")}</Callout>
      ) : (
        !manage && access.settled && <Callout tone="info">{t("process.readOnly")}</Callout>
      )}
      {!archived && sector !== undefined && sectorHalted && (
        <Callout tone="warning">
          {sector.archivedAt !== null
            ? t("process.sectorArchived", { sector: sector.name })
            : t("process.sectorPaused", { sector: sector.name })}
        </Callout>
      )}
      {readable === null && <Callout tone="warning">{t("process.unreadable")}</Callout>}
      {opened !== null && <Callout tone="info">{t("process.opened", { n: opened })}</Callout>}
      <section className="processes__summary" aria-label={t("process.issues")}>
        {issues.length === 0 ? (
          <p className="processes__ok">{t("process.ready")}</p>
        ) : (
          <details>
            <summary>{t("process.issueCount", { count: issues.length })}</summary>
            <IssueList issues={issues} label={t("process.issues")} />
          </details>
        )}
      </section>

      <Tabs
        value={panel}
        onValueChange={(value) => setPanel(PANELS.find((each) => each === value) ?? "edit")}
      >
        <TabsList aria-label={t("process.panels")}>
          {PANELS.map((each) => (
            <TabsTrigger key={each} value={each}>
              {t(`panel.${each}`)}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="edit">
          <div className="processes__modes">
            <fieldset className="processes__mode-switch">
              <legend className="vr-visually-hidden">{t("mode.label")}</legend>
              {MODES.map((each) => (
                <button
                  key={each}
                  type="button"
                  aria-pressed={mode === each}
                  className="processes__mode"
                  disabled={broken !== null && each !== mode}
                  onClick={() => switchMode(each)}
                >
                  {t(`mode.${each}`)}
                </button>
              ))}
            </fieldset>
            {broken !== null && (
              <Callout
                tone="danger"
                title={t("code.stuck")}
                actions={
                  <Button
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
          </div>
          {mode === "document" && (
            <DocumentMode
              workspaceId={workspaceId}
              sectorId={process.sectorId}
              spec={spec}
              issues={issues}
              focus={focus}
              drafting={changeable}
              onChange={edit}
            />
          )}
          {mode === "flow" && <FlowMode spec={spec} onChange={edit} onOpenStep={openStep} />}
          {mode === "code" && (
            <CodeMode key={codeKey} spec={spec} broken={broken} onChange={edit} onBlocked={setBroken} />
          )}
        </TabsContent>
        <TabsContent value="runs">
          <RunsPanel workspaceId={workspaceId} processId={process.id} />
        </TabsContent>
        <TabsContent value="versions">
          <VersionsPanel
            workspaceId={workspaceId}
            process={process}
            versions={versions.data ?? []}
            changeable={changeable}
            dirty={dirty}
            onOpen={(next, n) => (dirty ? setOpening({ spec: next, n }) : openVersion(next, n))}
            onRestored={(next) => {
              take(next);
              setSaved(next);
              setOpened(null);
            }}
          />
        </TabsContent>
      </Tabs>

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
      {dialog === "simulate" && (
        <SimulateDialog
          workspaceId={workspaceId}
          process={process}
          versions={versions.data ?? []}
          dirty={dirty && changeable}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "start" && (
        <StartRunDialog workspaceId={workspaceId} process={process} onClose={() => setDialog(null)} />
      )}
      <ConfirmDialog
        open={opening !== null}
        onOpenChange={(open) => !open && setOpening(null)}
        tone="danger"
        title={t("open.title")}
        description={t("open.body", { n: opening?.n ?? 0 })}
        confirmLabel={t("open.confirm", { n: opening?.n ?? 0 })}
        cancelLabel={common("action.cancel")}
        onConfirm={() => opening !== null && openVersion(opening.spec, opening.n)}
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
    </div>
  );
}
