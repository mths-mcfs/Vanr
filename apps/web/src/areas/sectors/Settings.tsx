// The last group of a sector's page, with the rows that open what it may use and its settings, and the
// settings sub-view: its name and what it is for (its lead or an admin), its monthly cap (an admin), how its
// own model calls run (model, fast model and effort: its lead or an admin; the credential, runner and
// concurrency limit: an admin), and, for an admin, archiving or deleting it. Only a sector with no history can
// be deleted; the server answers 409 `sector.has_history` for any other, and the person is offered to archive
// it instead. An archived sector takes no change, so it has no settings to open.
import { isApiError } from "@vanr/client";
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { SectorExecutionProfile, SectorPatch } from "@vanr/contract";
import {
  Button,
  Callout,
  ConfirmDialog,
  Field,
  Group,
  GroupActions,
  Input,
  Row,
  Select,
  SelectItem,
  Textarea,
  useToast,
} from "@vanr/ui";
import { type FormEvent, useState } from "react";
import { useGo } from "../../app/navigation.tsx";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import { type SectorTabProps, sectorChanged } from "./access.ts";
import { useResources } from "./resources.ts";
import { DESCRIPTION_MAX, isArchived, NAME_MAX, parseBudget } from "./shared.ts";
import { SectorLink } from "./TabState.tsx";

/** The rows that open what the sector may use (its members and admins) and its settings (its lead or an admin). */
export function SetupGroup({ workspaceId, sector, access }: SectorTabProps) {
  const t = useMessages("sectors");
  const seesAccess = !(access.known && !access.member);
  const configures = access.manage && !isArchived(sector);
  if (!seesAccess && !configures) return null;
  return (
    <Group label={t("setup.title")}>
      {seesAccess && (
        <Row
          kind="property"
          title={t("grants.title")}
          link={<SectorLink workspaceId={workspaceId} sectorId={sector.id} view="access" />}
        />
      )}
      {configures && (
        <Row
          kind="property"
          title={t("settings.title")}
          link={<SectorLink workspaceId={workspaceId} sectorId={sector.id} view="settings" />}
        />
      )}
    </Group>
  );
}

/** The settings sub-view; the page opens it only for the sector's lead or an admin, and never once archived. */
export function SettingsView(props: SectorTabProps) {
  return (
    <>
      <SettingsForm {...props} />
      <ExecutionProfileForm {...props} />
      {props.access.admin && <DangerZone {...props} />}
    </>
  );
}

/** What the person typed and not saved yet; a field left out shows the sector as the server has it. */
type Draft = { name?: string; description?: string; budget?: string };

const budgetText = (usd: number | null) => (usd === null ? "" : String(usd));

function SettingsForm({ workspaceId, sector, access }: SectorTabProps) {
  const t = useMessages("sectors");
  const describe = useErrorMessage("sectors");
  const toast = useToast();
  // A change from elsewhere (a pause, another person's rename) shows in the fields not being edited and
  // never wipes what is being typed.
  const [draft, setDraft] = useState<Draft>({});
  const name = draft.name ?? sector.name;
  const description = draft.description ?? sector.description;
  const budget = draft.budget ?? budgetText(sector.budgetPerMonthUsd);
  const edit = (field: keyof Draft) => (value: string) => setDraft((was) => ({ ...was, [field]: value }));
  const update = useApiMutation("updateSector", {
    invalidates: () => sectorChanged(workspaceId, sector.id),
  });
  const cap = parseBudget(budget);
  const patch: SectorPatch = {
    ...(name.trim() !== sector.name && { name: name.trim() }),
    ...(description.trim() !== sector.description && { description: description.trim() }),
    ...(access.admin && cap.ok && cap.value !== sector.budgetPerMonthUsd && { budgetPerMonthUsd: cap.value }),
  };
  const ready = name.trim() !== "" && cap.ok && Object.keys(patch).length > 0 && !update.isPending;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    update.mutate(
      { workspaceId, sectorId: sector.id, body: patch },
      {
        onSuccess: () => {
          setDraft({});
          toast.push({ tone: "success", title: t("settings.saved") });
        },
      },
    );
  };
  return (
    <form aria-label={t("settings.title")} onSubmit={submit}>
      <Group label={t("settings.title")}>
        <div className="sector-fields">
          <Field label={t("field.name")} required>
            <Input value={name} maxLength={NAME_MAX} onChange={(event) => edit("name")(event.target.value)} />
          </Field>
          <Field label={t("field.description")}>
            <Textarea
              value={description}
              maxLength={DESCRIPTION_MAX}
              rows={3}
              onChange={(event) => edit("description")(event.target.value)}
            />
          </Field>
          {access.admin && (
            <Field
              label={t("field.budget")}
              hint={t("field.budget.hint")}
              {...(!cap.ok && { error: t("field.budget.invalid") })}
            >
              <Input
                inputMode="decimal"
                value={budget}
                onChange={(event) => edit("budget")(event.target.value)}
              />
            </Field>
          )}
          {update.isError && <Callout tone="danger">{describe(update.error)}</Callout>}
        </div>
        <GroupActions>
          <Button variant="primary" type="submit" disabled={!ready} loading={update.isPending}>
            {t("settings.save")}
          </Button>
        </GroupActions>
      </Group>
    </form>
  );
}

/** A select's value for "nothing picked": the workspace's default, or no credential or runner. */
const UNSET = "__unset__";
const EFFORTS = ["low", "medium", "high"] as const;
type Effort = (typeof EFFORTS)[number];
const isEffort = (value: string): value is Effort => EFFORTS.some((each) => each === value);

const CONCURRENCY_MIN = 1;
const CONCURRENCY_MAX = 50;

/** What the person picked and not saved yet; a field left out shows the sector's. */
type ProfileDraft = {
  model?: string;
  fastModel?: string;
  effort?: string;
  credentialId?: string;
  runnerId?: string;
  maxConcurrency?: string;
};

const shown = (value: string | null | undefined) => value || UNSET;
const picked = (value: string) => (value === UNSET ? undefined : value);
const concurrencyText = (value: number | null | undefined) => (value == null ? "" : String(value));

function parseConcurrency(text: string): { ok: true; value: number | null } | { ok: false } {
  const trimmed = text.trim();
  if (trimmed === "") return { ok: true, value: null };
  if (!/^\d+$/.test(trimmed)) return { ok: false };
  const value = Number(trimmed);
  return Number.isInteger(value) && value >= CONCURRENCY_MIN && value <= CONCURRENCY_MAX
    ? { ok: true, value }
    : { ok: false };
}

/**
 * The execution profile a save sends. The server replaces model, fast model, effort and token cap as sent, so the
 * ones not on this form go back as they are. The credential, runner and concurrency limit are an admin's: a lead
 * never sends them (the server refuses the whole save), and an admin sends one only when it changed, null to clear
 * it, so a grant revoked since never blocks saving the model.
 */
function profilePatch(
  current: SectorExecutionProfile,
  next: {
    model?: string;
    fastModel?: string;
    effort?: Effort;
    credentialId?: string;
    runnerId?: string;
    maxConcurrency?: number | null;
  },
  admin: boolean,
): SectorExecutionProfile {
  const body: SectorExecutionProfile = {
    ...(next.model !== undefined && { model: next.model }),
    ...(next.fastModel !== undefined && { fastModel: next.fastModel }),
    ...(next.effort !== undefined && { effort: next.effort }),
    ...(current.maxTokens !== undefined && { maxTokens: current.maxTokens }),
  };
  if (!admin) return body;
  if ((next.credentialId ?? null) !== (current.credentialId ?? null))
    body.credentialId = next.credentialId ?? null;
  if ((next.runnerId ?? null) !== (current.runnerId ?? null)) body.runnerId = next.runnerId ?? null;
  if (next.maxConcurrency !== undefined && (next.maxConcurrency ?? null) !== (current.maxConcurrency ?? null))
    body.maxConcurrency = next.maxConcurrency ?? null;
  return body;
}

/**
 * How the sector's own model calls run. The models offered are the ones the workspace can run, plus a saved one it
 * no longer offers. An admin picks the credential and the runner among the ones granted to the sector for use, the
 * only ones the server takes; a lead sees which ones run without a control to change them.
 */
function ExecutionProfileForm({ workspaceId, sector, access }: SectorTabProps) {
  const t = useMessages("sectors");
  const describe = useErrorMessage("sectors");
  const toast = useToast();
  const profile = sector.executionProfile;
  const [draft, setDraft] = useState<ProfileDraft>({});
  // Only an admin picks among the grants. A lead's summary names the saved runner (any member reads runners) but
  // never asks for the credentials, which only an admin may list.
  const grants = useApiQuery(
    "listSectorGrants",
    { workspaceId, sectorId: sector.id },
    { enabled: access.admin },
  );
  const resources = useResources(
    workspaceId,
    new Set<"credential" | "runner">([
      ...(access.admin ? ["credential" as const] : []),
      ...(access.admin || profile.runnerId ? ["runner" as const] : []),
    ]),
  );
  const settings = useApiQuery("getSettings", { workspaceId }, { enabled: access.admin });
  const credentialId = draft.credentialId ?? shown(profile.credentialId);
  const selectedCredentialId = access.admin ? picked(credentialId) : undefined;
  const candidateCredentialId =
    selectedCredentialId ?? (access.admin ? (settings.data?.primaryCredentialId ?? undefined) : undefined);
  const liveCredentials = resources.options("credential");
  const effectiveCredentialId =
    candidateCredentialId !== undefined &&
    (liveCredentials === null || liveCredentials.some((each) => each.id === candidateCredentialId))
      ? candidateCredentialId
      : undefined;
  const models = useApiQuery("listModels", {
    query: { workspaceId, ...(effectiveCredentialId ? { credentialId: effectiveCredentialId } : {}) },
  });
  const update = useApiMutation("updateSector", {
    invalidates: () => sectorChanged(workspaceId, sector.id),
  });

  const model = draft.model ?? shown(profile.model);
  const fastModel = draft.fastModel ?? shown(profile.fastModel);
  const effort = draft.effort ?? shown(profile.effort);
  const runnerId = draft.runnerId ?? shown(profile.runnerId);
  const maxConcurrency = draft.maxConcurrency ?? concurrencyText(profile.maxConcurrency);
  const concurrency = parseConcurrency(maxConcurrency);
  const edit = (field: keyof ProfileDraft) => (value: string) =>
    setDraft((was) => ({ ...was, [field]: value }));

  const runnable = (models.data?.models ?? []).filter(
    (each) => each.available && (effectiveCredentialId !== undefined || each.provider !== "custom"),
  );
  const modelItems = (saved: string | undefined) => [
    <SelectItem key={UNSET} value={UNSET}>
      {t("profile.default")}
    </SelectItem>,
    ...(saved !== undefined && !runnable.some((each) => each.id === saved)
      ? [
          <SelectItem key={saved} value={saved}>
            {models.data?.models.find((each) => each.id === saved)?.label ?? saved}
          </SelectItem>,
        ]
      : []),
    ...runnable.map((each) => (
      <SelectItem key={each.id} value={each.id}>
        {each.label}
      </SelectItem>
    )),
  ];
  // What the server takes (`sectorUses`): a live grant of the kind, for use or to write, of a resource still live (a
  // grant outlives a revoked key or a removed runner). Until the resources load, every such grant is offered and the
  // server has the last word. The saved one always shows, so a dead one stays visible and can be cleared.
  const granted = (kind: "credential" | "runner", saved: string | null | undefined) => {
    const live = resources.options(kind);
    const ids = (grants.data ?? [])
      .filter((each) => each.resourceKind === kind && each.revokedAt === null && each.mode !== "read")
      .map((each) => each.resourceId)
      .filter((id) => live === null || live.some((each) => each.id === id));
    return [...new Set(saved ? [saved, ...ids] : ids)];
  };

  const next = {
    model: picked(model),
    fastModel: picked(fastModel),
    effort: isEffort(effort) ? effort : undefined,
    credentialId: picked(credentialId),
    runnerId: picked(runnerId),
    ...(access.admin && concurrency.ok ? { maxConcurrency: concurrency.value } : {}),
  };
  const body = profilePatch(profile, next, access.admin);
  const changed =
    next.model !== profile.model ||
    next.fastModel !== profile.fastModel ||
    next.effort !== profile.effort ||
    "credentialId" in body ||
    "runnerId" in body ||
    "maxConcurrency" in body;
  const ready = (!access.admin || concurrency.ok) && changed && !update.isPending;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    update.mutate(
      { workspaceId, sectorId: sector.id, body: { executionProfile: body } },
      {
        onSuccess: () => {
          setDraft({});
          toast.push({ tone: "success", title: t("profile.saved") });
        },
      },
    );
  };
  const runnerName = profile.runnerId ? resources.name("runner", profile.runnerId) : t("profile.runner.none");

  return (
    <form aria-label={t("profile.title")} onSubmit={submit}>
      <Group label={t("profile.title")}>
        <div className="sector-fields">
          <p className="sector-fields__note">{t("profile.intro")}</p>
          <Field label={t("profile.model")} hint={t("profile.model.hint")}>
            <Select value={model} disabled={update.isPending} onValueChange={edit("model")}>
              {modelItems(profile.model)}
            </Select>
          </Field>
          <Field label={t("profile.fastModel")} hint={t("profile.fastModel.hint")}>
            <Select value={fastModel} disabled={update.isPending} onValueChange={edit("fastModel")}>
              {modelItems(profile.fastModel)}
            </Select>
          </Field>
          <Field label={t("profile.effort")}>
            <Select value={effort} disabled={update.isPending} onValueChange={edit("effort")}>
              <SelectItem value={UNSET}>{t("profile.default")}</SelectItem>
              {EFFORTS.map((each) => (
                <SelectItem key={each} value={each}>
                  {t(`profile.effort.${each}`)}
                </SelectItem>
              ))}
            </Select>
          </Field>
          {access.admin ? (
            <>
              <Field label={t("profile.credential")} hint={t("profile.credential.hint")}>
                <Select value={credentialId} disabled={update.isPending} onValueChange={edit("credentialId")}>
                  <SelectItem value={UNSET}>{t("profile.credential.none")}</SelectItem>
                  {granted("credential", profile.credentialId).map((id) => (
                    <SelectItem key={id} value={id}>
                      {resources.name("credential", id)}
                    </SelectItem>
                  ))}
                </Select>
              </Field>
              <Field label={t("profile.runner")} hint={t("profile.runner.hint")}>
                <Select value={runnerId} disabled={update.isPending} onValueChange={edit("runnerId")}>
                  <SelectItem value={UNSET}>{t("profile.runner.none")}</SelectItem>
                  {granted("runner", profile.runnerId).map((id) => (
                    <SelectItem key={id} value={id}>
                      {resources.name("runner", id)}
                    </SelectItem>
                  ))}
                </Select>
              </Field>
              <Field
                label={t("profile.maxConcurrency")}
                hint={t("profile.maxConcurrency.hint")}
                {...(!concurrency.ok && { error: t("profile.maxConcurrency.invalid") })}
              >
                <Input
                  inputMode="numeric"
                  value={maxConcurrency}
                  disabled={update.isPending}
                  onChange={(event) => edit("maxConcurrency")(event.target.value)}
                />
              </Field>
            </>
          ) : (
            <>
              <dl className="sector-facts" aria-label={t("profile.adminOnly.title")}>
                <div>
                  <dt>{t("profile.credential")}</dt>
                  {/* Unnamed: a lead may not list the workspace's credentials. */}
                  <dd>{t(profile.credentialId ? "profile.credential.own" : "profile.credential.none")}</dd>
                </div>
                <div>
                  <dt>{t("profile.runner")}</dt>
                  <dd>{runnerName}</dd>
                </div>
                <div>
                  <dt>{t("profile.maxConcurrency")}</dt>
                  <dd>
                    {profile.maxConcurrency != null
                      ? String(profile.maxConcurrency)
                      : t("profile.maxConcurrency.default")}
                  </dd>
                </div>
              </dl>
              <p className="sector-fields__note">{t("profile.adminOnly")}</p>
            </>
          )}
          {update.isError && <Callout tone="danger">{describe(update.error)}</Callout>}
        </div>
        <GroupActions>
          <Button variant="primary" type="submit" disabled={!ready} loading={update.isPending}>
            {t("profile.save")}
          </Button>
        </GroupActions>
      </Group>
    </form>
  );
}

function DangerZone({ workspaceId, sector }: SectorTabProps) {
  const t = useMessages("sectors");
  const common = useMessages("common");
  const describe = useErrorMessage("sectors");
  const toast = useToast();
  const go = useGo();
  const [asking, setAsking] = useState<"archive" | "delete" | null>(null);
  const [hasHistory, setHasHistory] = useState(false);
  const archive = useApiMutation("archiveSector", {
    invalidates: () => sectorChanged(workspaceId, sector.id),
  });
  const remove = useApiMutation("deleteSector", {
    invalidates: () => [{ method: "listSectors", args: { workspaceId } }],
  });
  const doArchive = () =>
    archive.mutate(
      { workspaceId, sectorId: sector.id },
      {
        onSettled: () => setAsking(null),
        onSuccess: () => toast.push({ tone: "success", title: t("archive.done", { name: sector.name }) }),
      },
    );
  const doDelete = () =>
    remove.mutate(
      { workspaceId, sectorId: sector.id },
      {
        onSettled: () => setAsking(null),
        onSuccess: () => {
          toast.push({ tone: "success", title: t("delete.done", { name: sector.name }) });
          void go("sectors", { workspaceId });
        },
        onError: (error) => {
          if (isApiError(error) && error.status === 409 && error.rawCode === "sector.has_history")
            setHasHistory(true);
        },
      },
    );
  const failure = archive.error ?? (hasHistory ? null : remove.error);

  return (
    <Group label={t("danger.title")}>
      <div className="sector-fields">
        <p className="sector-fields__note">{t("danger.intro")}</p>
        {hasHistory && (
          <Callout
            tone="warning"
            title={t("delete.hasHistory.title")}
            actions={
              <Button onClick={() => setAsking("archive")} loading={archive.isPending}>
                {t("archive.action")}
              </Button>
            }
          >
            {t("delete.hasHistory.body")}
          </Callout>
        )}
        {failure !== null && <Callout tone="danger">{describe(failure)}</Callout>}
      </div>
      <GroupActions>
        <Button variant="quiet" onClick={() => setAsking("archive")}>
          {t("archive.action")}
        </Button>
        <Button variant="danger" onClick={() => setAsking("delete")} disabled={hasHistory}>
          {t("delete.action")}
        </Button>
      </GroupActions>
      <ConfirmDialog
        open={asking === "archive"}
        onOpenChange={(open) => !open && setAsking(null)}
        title={t("archive.title", { name: sector.name })}
        description={t("archive.body")}
        confirmLabel={t("archive.action")}
        cancelLabel={common("action.cancel")}
        confirming={archive.isPending}
        onConfirm={doArchive}
      />
      <ConfirmDialog
        open={asking === "delete"}
        onOpenChange={(open) => !open && setAsking(null)}
        title={t("delete.title", { name: sector.name })}
        description={t("delete.body")}
        confirmLabel={t("delete.action")}
        cancelLabel={common("action.cancel")}
        tone="danger"
        confirming={remove.isPending}
        onConfirm={doDelete}
      />
    </Group>
  );
}
