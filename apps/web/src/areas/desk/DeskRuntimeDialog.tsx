import { isApiError } from "@vanr/client";
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type * as T from "@vanr/contract";
import * as UI from "@vanr/ui";
import { useCallback, useRef, useState } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import {
  type BaseGrantStatus,
  type DeskRuntimeForm,
  formOf,
  patchOf,
  problemsOf,
  rebaseForm,
  same,
} from "./deskRuntime.ts";
import { FaqPreview } from "./FaqPreview.tsx";
import { GrantEditor } from "./GrantEditor.tsx";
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

/**
 * The customer-service runtime of one bridge: its sector, voice, FAQ, grants and tools. The form edits the bridge as
 * it was read when the dialog opened; a save names that version, so a change another admin saved meanwhile is never
 * overwritten: the dialog says so, and moves this admin's edits onto the newer settings to review.
 */
export function DeskRuntimeDialog({
  workspaceId,
  bridge,
  onClose,
}: {
  workspaceId: string;
  bridge: T.DeskBridge;
  onClose: () => void;
}) {
  const t = useMessages("desk");
  const common = useMessages("common");
  const describe = useErrorMessage("desk");
  const toast = UI.useToast();
  const bridges = useApiQuery("listDeskBridges", { workspaceId });
  const [opened, setOpened] = useState(bridge);
  const live = bridges.data?.find((b) => b.id === bridge.id) ?? opened;
  const [f, setF] = useState<DeskRuntimeForm>(() => formOf(bridge));
  const current = useRef(f);
  current.current = f;
  // Bumped when the form moves onto newer settings, so the sections that keep their own state start over.
  const [rev, setRev] = useState(0);
  const [baseStatus, setBaseStatus] = useState<Record<string, BaseGrantStatus>>({});
  const onBaseStatus = useCallback(
    (id: string, s: BaseGrantStatus) => setBaseStatus((cur) => (cur[id] === s ? cur : { ...cur, [id]: s })),
    [],
  );
  const set = (patch: Partial<DeskRuntimeForm>) => setF((cur) => ({ ...cur, ...patch }));
  const update = useApiMutation("updateDeskBridge", {
    invalidates: () => [{ method: "listDeskBridges" as const, args: { workspaceId } }],
    gcTime: 0,
  });
  const intake = useIntake(workspaceId, f.sectorId, f.intakeProcessId);

  const busy = update.isPending;
  const stale = live.version > opened.version;
  const body = patchOf(opened, f);
  const problems = problemsOf(f);
  // A changed `deskConfig` is checked whole by the server: every granted Base must hold against the Base as it is.
  const grants = body.deskConfig ? f.bases.map((g) => baseStatus[g.databaseId] ?? "loading") : [];
  const grantsInvalid = grants.some((s) => s !== "ok" && s !== "loading");
  const blocked = problems.length > 0 || stale || grants.some((s) => s !== "ok");

  const review = () => {
    setF((cur) => rebaseForm(opened, live, cur));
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
        size="lg"
        title={t("deskRuntime.title", { label: bridge.label })}
        description={t("deskRuntime.lead")}
        closeLabel={common("action.close")}
        footer={
          <>
            {(stale || grantsInvalid) && (
              <p className="desk-tone desk-sm" data-tone="warn">
                {t(stale ? "deskRuntime.stale.saveBlocked" : "deskRuntime.grants.basesInvalid")}
              </p>
            )}
            <UI.Button variant="secondary" disabled={busy} onClick={onClose}>
              {common("action.cancel")}
            </UI.Button>
            <UI.Button variant="primary" loading={busy} disabled={blocked} onClick={submit}>
              {t("deskRuntime.save")}
            </UI.Button>
          </>
        }
      >
        <form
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
          {/* Nothing changes while a save is on its way: what it sends is what the form shows. */}
          <fieldset key={rev} className="desk-fieldset desk-grid desk-runtime" disabled={busy}>
            <SectorBinding
              workspaceId={workspaceId}
              sectorId={f.sectorId}
              intakeProcessId={f.intakeProcessId}
              onChange={set}
            />
            <FaqPreview workspaceId={workspaceId} sectorId={f.sectorId} />
            <PersonaEditor persona={f.persona} onChange={(persona) => set({ persona })} />
            <GrantEditor
              workspaceId={workspaceId}
              sectorId={f.sectorId}
              bases={f.bases}
              calendarIds={f.calendarIds}
              onBasesChange={(bases) => set({ bases })}
              onCalendarsChange={(calendarIds) => set({ calendarIds })}
              onBaseStatus={onBaseStatus}
            />
            <RuntimeTuning
              debounceMs={f.debounceMs}
              tools={f.tools}
              has={{
                bases: f.bases.length > 0,
                calendars: f.calendarIds.length > 0,
                intake: intake.state.kind === "active" || intake.state.kind === "loading",
                intakeInactive: ["inactive", "missing", "failed"].includes(intake.state.kind),
              }}
              onDebounceChange={(debounceMs) => set({ debounceMs })}
              onToolsChange={(tools) => set({ tools })}
            />
          </fieldset>
        </form>
      </UI.DialogContent>
    </UI.Dialog>
  );
}
