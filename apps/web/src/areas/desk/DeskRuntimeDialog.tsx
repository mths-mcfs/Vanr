import { isApiError } from "@vanr/client";
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type * as T from "@vanr/contract";
import * as UI from "@vanr/ui";
import { useCallback, useRef, useState } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import {
  type BaseGrantStatus,
  DEBOUNCE_PRESETS,
  type DeskRuntimeForm,
  formOf,
  patchOf,
  problemsOf,
  rebaseFormWithConflicts,
  same,
} from "./deskRuntime.ts";
import { FaqPreview } from "./FaqPreview.tsx";
import { BaseGrantChecks, GrantEditor, ToolGrants } from "./GrantEditor.tsx";
import { PersonaEditor } from "./PersonaEditor.tsx";
import { RuntimeTuning } from "./RuntimeTuning.tsx";
import { SectorBinding, useIntake } from "./SectorBinding.tsx";

type ErrorKey =
  | `deskRuntime.error.${"sectorId" | "intakeProcessId" | "outboundPersona" | "deskConfig"}`
  | "deskRuntime.stale.title";

function errorKey(err: unknown): ErrorKey | null {
  if (!isApiError(err)) return null;
  if (err.code === "version.stale") return "deskRuntime.stale.title";
  if (err.code !== "invalid_request") return null;
  const field = err.params?.field;
  if (field === "sectorId") return "deskRuntime.error.sectorId";
  if (field === "intakeProcessId") return "deskRuntime.error.intakeProcessId";
  if (field === "outboundPersona") return "deskRuntime.error.outboundPersona";
  if (field === "deskConfig") return "deskRuntime.error.deskConfig";
  return null;
}

const hasAdvancedTuning = (form: DeskRuntimeForm) =>
  (form.debounceMs !== null && !(DEBOUNCE_PRESETS as readonly number[]).includes(form.debounceMs)) ||
  form.openPolicy.maxMessagesPerContactPerMin !== null ||
  form.openPolicy.maxNewContactsPerDay !== null;

export const RUNTIME_PARTS = ["speaks", "sector", "may", "limits"] as const;
export type RuntimePart = (typeof RUNTIME_PARTS)[number];

/**
 * One part of the customer-service runtime of one bridge: how it speaks, which sector answers, what it may do and
 * read, or its limits. The form edits the bridge as it was read when the dialog opened; a save names that version,
 * so a change another admin saved meanwhile is never overwritten: the dialog says so, and moves this admin's edits
 * onto the newer settings to review.
 */
export function DeskRuntimeDialog({
  workspaceId,
  bridge,
  part,
  onClose,
}: {
  workspaceId: string;
  bridge: T.DeskBridge;
  part: RuntimePart;
  onClose: () => void;
}) {
  const t = useMessages("desk");
  const common = useMessages("common");
  const describe = useErrorMessage("desk");
  const toast = UI.useToast();
  const bridges = useApiQuery("listDeskBridges", { workspaceId });
  const [opened, setOpened] = useState(bridge);
  const live = bridges.data?.find((b) => b.id === bridge.id) ?? opened;
  const [draft, setDraft] = useState<{ form: DeskRuntimeForm; baseConflicts: string[] }>(() => ({
    form: formOf(bridge),
    baseConflicts: [],
  }));
  const f = draft.form;
  const baseConflicts = draft.baseConflicts;
  const current = useRef(f);
  current.current = f;
  // Bumped when the form moves onto newer settings, so the sections that keep their own state start over.
  const [rev, setRev] = useState(0);
  const [advanced, setAdvanced] = useState(() => hasAdvancedTuning(formOf(bridge)));
  const [baseStatus, setBaseStatus] = useState<Record<string, BaseGrantStatus>>({});
  const onBaseStatus = useCallback(
    (id: string, s: BaseGrantStatus) => setBaseStatus((cur) => (cur[id] === s ? cur : { ...cur, [id]: s })),
    [],
  );
  const set = (patch: Partial<DeskRuntimeForm>) =>
    setDraft((cur) => ({ ...cur, form: { ...cur.form, ...patch } }));
  const update = useApiMutation("updateDeskBridge", {
    invalidates: () => [{ method: "listDeskBridges" as const, args: { workspaceId } }],
    gcTime: 0,
  });
  const intake = useIntake(workspaceId, f.sectorId, f.intakeProcessId);

  const busy = update.isPending;
  const stale = live.version > opened.version;
  const body = patchOf(opened, f);
  const problems = problemsOf(f, opened.audienceMode);
  // A changed `deskConfig` is checked whole by the server: every granted Base must hold against the Base as it is.
  const grants = body.deskConfig ? f.bases.map((g) => baseStatus[g.databaseId] ?? "loading") : [];
  const grantsInvalid = grants.some((s) => s !== "ok" && s !== "loading");
  const hasBaseConflicts = baseConflicts.length > 0;
  const blocked = problems.length > 0 || stale || hasBaseConflicts || grants.some((s) => s !== "ok");
  const limitProblem = problems.find(
    (p) =>
      p === "deskRuntime.grants.tooManyBases" ||
      p === "deskRuntime.grants.tooManyViews" ||
      p === "deskRuntime.grants.tooManyColumns" ||
      p === "deskRuntime.grants.tooManyCalendars",
  );
  const rangeProblem =
    part !== "limits" || !advanced
      ? problems.find(
          (p) =>
            p === "deskRuntime.debounce.outOfRange" ||
            p === "deskRuntime.openPolicy.perMinOutOfRange" ||
            p === "deskRuntime.openPolicy.dailyCapOutOfRange",
        )
      : undefined;
  const footerWarning = stale
    ? "deskRuntime.stale.saveBlocked"
    : hasBaseConflicts
      ? "deskRuntime.stale.baseConflictSaveBlocked"
      : (limitProblem ?? rangeProblem ?? (grantsInvalid ? "deskRuntime.grants.basesInvalid" : null));

  const review = () => {
    const next = rebaseFormWithConflicts(opened, live, f);
    const surviving = baseConflicts.filter((id) => next.form.bases.some((g) => g.databaseId === id));
    setDraft({
      form: next.form,
      baseConflicts: [...new Set([...surviving, ...next.baseConflicts])],
    });
    setAdvanced((cur) => cur || hasAdvancedTuning(next.form));
    setOpened(live);
    setRev((r) => r + 1);
  };

  const submit = () => {
    if (busy || blocked) return;
    if (Object.keys(body).length === 0) {
      onClose();
      return;
    }
    const submitted = f;
    void update
      .mutateAsync({ workspaceId, bridgeId: opened.id, body: { ...body, expectedVersion: opened.version } })
      .then(
        (res) => {
          if (same(current.current, submitted)) {
            toast.push({ tone: "success", title: t("deskRuntime.saved") });
            onClose();
            return;
          }
          // Something changed while it saved: keep it open, against what was just saved.
          setOpened(res.bridge);
          toast.push({ tone: "success", title: t("deskRuntime.savedEditing") });
        },
        (err: unknown) => {
          const key = errorKey(err);
          if (key === "deskRuntime.stale.title") void bridges.refetch();
          toast.push({ tone: "danger", title: key ? t(key) : describe(err) });
        },
      );
  };

  return (
    <UI.Dialog
      open
      onOpenChange={(o) => {
        if (!o && !busy) onClose();
      }}
    >
      <UI.DialogContent
        size={part === "may" ? "lg" : "md"}
        title={t(`bridges.row.${part}`)}
        description={bridge.label}
        closeLabel={common("action.close")}
        footer={
          <>
            {footerWarning !== null && (
              <p className="bridges-note bridges-note--footer" data-tone="warn">
                {t(footerWarning)}
              </p>
            )}
            <UI.Button variant="quiet" disabled={busy} onClick={onClose}>
              {common("action.cancel")}
            </UI.Button>
            <UI.Button variant="primary" loading={busy} disabled={blocked} onClick={submit}>
              {t("deskRuntime.save")}
            </UI.Button>
          </>
        }
      >
        <form
          className="bridges-dialog"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          {stale && (
            <UI.Callout
              tone="warning"
              title={t("deskRuntime.stale.title")}
              actions={
                <UI.Button size="sm" disabled={busy} onClick={review}>
                  {t("deskRuntime.stale.review")}
                </UI.Button>
              }
            >
              <p>{t("deskRuntime.stale.body")}</p>
            </UI.Callout>
          )}
          {hasBaseConflicts && (
            <UI.Callout
              tone="warning"
              role="alert"
              title={t("deskRuntime.stale.baseConflictTitle")}
              actions={
                <UI.Button
                  size="sm"
                  disabled={busy}
                  onClick={() => setDraft((cur) => ({ ...cur, baseConflicts: [] }))}
                >
                  {t("deskRuntime.stale.baseConflictKeep")}
                </UI.Button>
              }
            >
              <p>{t("deskRuntime.stale.baseConflictBody")}</p>
            </UI.Callout>
          )}
          {/* Nothing changes while a save is on its way: what it sends is what the form shows. */}
          <fieldset key={rev} className="bridges-fieldset" disabled={busy}>
            {part === "speaks" && (
              <PersonaEditor persona={f.persona} onChange={(persona) => set({ persona })} />
            )}
            {part === "sector" && (
              <>
                <SectorBinding
                  workspaceId={workspaceId}
                  sectorId={f.sectorId}
                  intakeProcessId={f.intakeProcessId}
                  onChange={set}
                />
                {f.sectorId !== null && <FaqPreview workspaceId={workspaceId} sectorId={f.sectorId} />}
              </>
            )}
            {part === "may" && (
              <>
                <ToolGrants
                  tools={f.tools}
                  has={{
                    bases: f.bases.length > 0,
                    calendars: f.calendarIds.length > 0,
                    intake: intake.state.kind === "active" || intake.state.kind === "loading",
                    intakeInactive: ["inactive", "missing", "failed"].includes(intake.state.kind),
                  }}
                  onToolsChange={(tools) => set({ tools })}
                />
                <GrantEditor
                  workspaceId={workspaceId}
                  sectorId={f.sectorId}
                  bases={f.bases}
                  calendarIds={f.calendarIds}
                  onBasesChange={(bases) =>
                    setDraft((cur) => ({
                      form: { ...cur.form, bases },
                      baseConflicts: cur.baseConflicts.filter((id) => {
                        const prev = cur.form.bases.find((g) => g.databaseId === id);
                        const next = bases.find((g) => g.databaseId === id);
                        return prev !== undefined && next !== undefined && same(prev, next);
                      }),
                    }))
                  }
                  onCalendarsChange={(calendarIds) => set({ calendarIds })}
                  onBaseStatus={onBaseStatus}
                />
              </>
            )}
            {part !== "may" && (
              <BaseGrantChecks workspaceId={workspaceId} bases={f.bases} onStatus={onBaseStatus} />
            )}
            {part === "limits" && (
              <RuntimeTuning
                model={f.model}
                debounceMs={f.debounceMs}
                audienceMode={opened.audienceMode}
                openPolicy={f.openPolicy}
                advanced={advanced}
                onAdvancedChange={setAdvanced}
                onModelChange={(model) => set({ model })}
                onDebounceChange={(debounceMs) => set({ debounceMs })}
                onOpenPolicyChange={(openPolicy) => set({ openPolicy })}
              />
            )}
          </fieldset>
        </form>
      </UI.DialogContent>
    </UI.Dialog>
  );
}
