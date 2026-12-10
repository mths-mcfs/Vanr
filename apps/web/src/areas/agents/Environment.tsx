// Where the agent runs its tools: the runner it works on, the secrets it holds there (names only, never
// values) and the domains its commands asked to reach; and, a view of its own, the policy of its browser. Whoever edits the agent
// changes the runner, decides the domains and edits the policy; the private network ranges also need the
// person who paired that runner or someone who configures the workspace. Secrets and the browser's
// takeover are asked again every minute. The browser is watched live and handed back with a result.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type {
  AgentBrowserSettings,
  AgentDetail,
  AgentSecret,
  BrowserIntervention,
  BrowserLevel,
  InterventionFailReason,
  NetworkRequest,
  Runner,
  SiteAccess,
  SiteRule,
} from "@vanr/contract";
import { can } from "@vanr/contract";
import {
  BROWSER_LEVELS,
  checkRanges,
  PRIVATE_RANGES_MAX,
  SITE_PATTERN,
  SITES_MAX,
  sensitiveCategory,
} from "@vanr/engine/browser-policy";
import {
  Button,
  Callout,
  ConfirmDialog,
  Field,
  Input,
  Radio,
  RadioGroup,
  Select,
  SelectItem,
  Textarea,
} from "@vanr/ui";
import { Trash2 } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { AppLink } from "../../app/navigation.tsx";
import { useLocale, useMessages } from "../../i18n/react.tsx";
import { BrowserHistory } from "./BrowserHistory.tsx";
import { CloudUsage, CommandApproval } from "./CommandApproval.tsx";
import { LiveBrowser } from "./LiveBrowser.tsx";
import { type AgentRights, PartError, PartLoading, Section, useOutcome } from "./shared.tsx";

export const ENVIRONMENT_REFRESH_MS = 60_000;
/** The choice that takes the agent off any runner. */
const NO_RUNNER = "none";
/** The choice that puts the agent on its cloud environment. */
const CLOUD = "cloud";

type Props = { agent: AgentDetail; workspaceId: string; rights: AgentRights };

/** The runners a person may point the agent at: the ones they paired, the current one, every one for an admin. */
export function targetsFor(
  runners: readonly Runner[],
  userId: string | undefined,
  currentId: string | null,
  all: boolean,
) {
  return runners.filter(
    (runner) =>
      runner.revokedAt === null && (all || runner.pairedByUserId === userId || runner.id === currentId),
  );
}

/** A site as typed: trimmed and lowercase; undefined when it is not a site the policy takes. */
export function normalizeSite(typed: string): string | undefined {
  const site = typed.trim().toLowerCase();
  return SITE_PATTERN.test(site) ? site : undefined;
}

/** Where the agent works: the machine, what its commands may do there, its secrets and the sites it asked for. */
export function Environment(props: Props) {
  const runners = useApiQuery("listRunners", { workspaceId: props.workspaceId });
  const environment = useApiQuery("getAgentEnvironment", {
    workspaceId: props.workspaceId,
    agentId: props.agent.id,
  });
  const sandbox = useApiQuery("listSandboxSettings", { workspaceId: props.workspaceId });
  const target = environment.data?.target;
  const screen =
    target?.kind === "cloud" && sandbox.data?.cloudScreen === true && sandbox.data.screenAvailable;
  return (
    <>
      <Target {...props} runners={runners} />
      {target != null && <CommandApproval {...props} screen={screen} />}
      <Secrets {...props} />
      <Network {...props} />
    </>
  );
}

/** The agent's browser: its policy, the live screen to take over, and the steps it took. */
export function BrowserView(props: Props) {
  const runners = useApiQuery("listRunners", { workspaceId: props.workspaceId });
  const environment = useApiQuery("getAgentEnvironment", {
    workspaceId: props.workspaceId,
    agentId: props.agent.id,
  });
  const target = environment.data?.target;
  const runnerId = target?.kind === "runner" ? target.runnerId : null;
  return <Browser {...props} runners={runners.data ?? []} runnerId={runnerId} />;
}

function Target({
  agent,
  workspaceId,
  rights,
  runners,
}: Props & { runners: ReturnType<typeof useApiQuery<"listRunners">> }) {
  const t = useMessages("agents");
  const { locale } = useLocale();
  const outcome = useOutcome();
  const args = { workspaceId, agentId: agent.id };
  const environment = useApiQuery("getAgentEnvironment", args);
  const sandbox = useApiQuery("listSandboxSettings", { workspaceId });
  const move = useApiMutation("setAgentEnvironmentTarget", {
    invalidates: () => [
      { method: "getAgentEnvironment" as const, args },
      { method: "getAgent" as const, args },
      { method: "getAgentRuntime" as const, args },
      { method: "getAgentCommandPolicy" as const, args },
    ],
  });
  let body: ReactNode;
  if (environment.isPending || runners.isPending) body = <PartLoading />;
  else if (environment.isError || runners.isError) {
    const failed = environment.isError ? environment : runners;
    body = <PartError title={t("env.failed")} error={failed.error} onRetry={() => void failed.refetch()} />;
  } else {
    const target = environment.data.target;
    const currentId = target?.kind === "runner" ? target.runnerId : null;
    const options = targetsFor(runners.data, rights.userId, currentId, rights.manage);
    const onCloud = target?.kind === "cloud";
    // The cloud is offered only where the installation has a provider and the workspace turned it on.
    const cloud = onCloud || (sandbox.data?.available === true && sandbox.data.enabled);
    // Whether the runner is online comes from the runner list, which the runner events keep current.
    const online = runners.data.find((runner) => runner.id === currentId)?.online ?? target?.online === true;
    body = (
      <>
        <p role="status">
          {target === null
            ? t("env.noRunner")
            : target.kind === "cloud"
              ? t("env.onCloud")
              : t(online ? "env.onRunner" : "env.onRunnerOffline", { name: target.name ?? "" })}
          {environment.data.lastUsedAt !== null && (
            <span className="page__muted">
              {" "}
              {t("env.lastUsed", {
                when: new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
                  new Date(environment.data.lastUsedAt),
                ),
              })}
            </span>
          )}
        </p>
        {options.length === 0 && !cloud ? (
          <p className="page__muted">
            {t("env.noRunners")}{" "}
            <AppLink className="app-link" route="settings" params={{ workspaceId, section: "runners" }}>
              {t("env.connectRunner")}
            </AppLink>
          </p>
        ) : (
          <Field label={t("env.runner")}>
            <Select
              value={onCloud ? CLOUD : (currentId ?? NO_RUNNER)}
              disabled={!rights.editLook || move.isPending}
              onValueChange={(next) =>
                move.mutate(
                  {
                    ...args,
                    body:
                      next === CLOUD
                        ? { runnerId: null, cloud: true }
                        : { runnerId: next === NO_RUNNER ? null : next },
                  },
                  {
                    onSuccess: (moved) =>
                      outcome.done(
                        moved.kind === "runner"
                          ? t("env.moved", { name: moved.name ?? "" })
                          : next === CLOUD
                            ? t("env.movedCloud")
                            : t("env.removed"),
                      ),
                    onError: outcome.failed,
                  },
                )
              }
            >
              <SelectItem value={NO_RUNNER}>{t("env.none")}</SelectItem>
              {cloud && <SelectItem value={CLOUD}>{t("env.cloud")}</SelectItem>}
              {options.map((runner) => (
                <SelectItem key={runner.id} value={runner.id}>
                  {t(runner.online ? "env.runnerOnline" : "env.runnerOffline", { name: runner.name })}
                </SelectItem>
              ))}
            </Select>
          </Field>
        )}
      </>
    );
  }
  return (
    <Section title={t("env.title")} help={t("env.help")}>
      {body}
      {environment.data?.target?.kind === "cloud" && (
        <CloudUsage agent={agent} workspaceId={workspaceId} rights={rights} />
      )}
    </Section>
  );
}

function Secrets({ agent, workspaceId, rights }: Props) {
  const t = useMessages("agents");
  const outcome = useOutcome();
  const args = { workspaceId, agentId: agent.id };
  const secrets = useApiQuery("listAgentSecrets", args, { refetchInterval: ENVIRONMENT_REFRESH_MS });
  const runners = useApiQuery("listRunners", { workspaceId });
  const remove = useApiMutation("deleteAgentSecret", {
    invalidates: () => [{ method: "listAgentSecrets" as const, args }],
  });
  const [deleting, setDeleting] = useState<AgentSecret | null>(null);
  const mayDelete = (secret: AgentSecret) =>
    rights.editLook ||
    can(rights.role, "configure") ||
    runners.data?.some(
      (runner) => runner.id === secret.runnerId && runner.pairedByUserId === rights.userId,
    ) === true;
  let body: ReactNode;
  if (secrets.isPending) body = <PartLoading />;
  else if (secrets.isError)
    body = (
      <PartError title={t("secrets.failed")} error={secrets.error} onRetry={() => void secrets.refetch()} />
    );
  else if (secrets.data.length === 0) body = <p className="page__muted">{t("secrets.empty")}</p>;
  else
    body = (
      <ul className="agent-plain" aria-label={t("secrets.title")}>
        {secrets.data.map((secret) => (
          <li key={`${secret.runnerId}:${secret.name}`} className="access-rule">
            <code>{secret.name}</code>
            <span className="page__muted">
              {secret.browser !== null
                ? t("secrets.browser", { sites: secret.browser.sites.join(", ") })
                : secret.target.kind === "env"
                  ? t("secrets.env")
                  : t("secrets.file", { path: secret.target.path })}
            </span>
            {mayDelete(secret) && (
              <Button
                variant="ghost"
                size="sm"
                icon={<Trash2 size={16} />}
                aria-label={t("secrets.delete", { name: secret.name })}
                onClick={() => setDeleting(secret)}
              />
            )}
          </li>
        ))}
      </ul>
    );
  return (
    <Section title={t("secrets.title")} help={t("secrets.help")}>
      {body}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
        tone="danger"
        title={t("secrets.deleteTitle", { name: deleting?.name ?? "" })}
        description={t("secrets.deleteBody")}
        confirmLabel={t("skill.delete")}
        cancelLabel={t("instructions.discard")}
        confirming={remove.isPending}
        onConfirm={() => {
          if (deleting === null) return;
          remove.mutate(
            { ...args, secretId: deleting.name, query: { runnerId: deleting.runnerId } },
            {
              onSuccess: () => {
                outcome.done(t("secrets.deleted", { name: deleting.name }));
                setDeleting(null);
              },
              onError: (error) => {
                setDeleting(null);
                outcome.failed(error);
              },
            },
          );
        }}
      />
    </Section>
  );
}

function Network({ agent, workspaceId, rights }: Props) {
  const t = useMessages("agents");
  const outcome = useOutcome();
  const args = { workspaceId, agentId: agent.id };
  const environment = useApiQuery("getAgentEnvironment", args);
  const domains = useApiQuery("listAgentEnvironmentDomains", args);
  const invalidates = () => [{ method: "listAgentEnvironmentDomains" as const, args }];
  const allow = useApiMutation("allowNetworkRequest", { invalidates });
  const deny = useApiMutation("denyNetworkRequest", { invalidates });
  const remove = useApiMutation("deleteNetworkRequest", { invalidates });
  const busy = allow.isPending || deny.isPending || remove.isPending;
  const act = (request: NetworkRequest, kind: "allow" | "deny" | "remove") => {
    const mutation = kind === "allow" ? allow : kind === "deny" ? deny : remove;
    mutation.mutate(
      { workspaceId, networkRequestId: request.id },
      {
        onSuccess: () => outcome.done(t(`network.${kind}ed`, { domain: request.domain })),
        onError: outcome.failed,
      },
    );
  };
  let body: ReactNode;
  if (domains.isPending) body = <PartLoading />;
  else if (domains.isError)
    body = (
      <PartError title={t("network.failed")} error={domains.error} onRetry={() => void domains.refetch()} />
    );
  else {
    const shown = domains.data.filter((request) => request.status !== "removed");
    body =
      shown.length === 0 ? (
        <p className="page__muted">{t("network.empty")}</p>
      ) : (
        <ul className="agent-plain" aria-label={t("network.title")}>
          {shown.map((request) => (
            <li key={request.id} className="access-rule">
              <code>{request.domain}</code>
              <span className="agent-meta" data-tone={request.status === "pending" ? "decision" : undefined}>
                {t(`network.status.${request.status}`)}
              </span>
              {rights.editLook && (
                <span className="memory-note__actions">
                  {request.status !== "allowed" && (
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => act(request, "allow")}>
                      {t("network.allow")}
                    </Button>
                  )}
                  {request.status !== "denied" && (
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => act(request, "deny")}>
                      {t("network.deny")}
                    </Button>
                  )}
                  {request.status !== "pending" && (
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => act(request, "remove")}>
                      {t("network.remove")}
                    </Button>
                  )}
                </span>
              )}
            </li>
          ))}
        </ul>
      );
  }
  return (
    <Section
      title={t("network.title")}
      help={environment.isSuccess ? t(`network.mode.${environment.data.network}`) : undefined}
    >
      {body}
    </Section>
  );
}

type OnRunner = { runners: Runner[] /** The runner the agent works on now. */; runnerId: string | null };

function Browser({ agent, workspaceId, rights, runners, runnerId }: Props & OnRunner) {
  const t = useMessages("agents");
  const args = { workspaceId, agentId: agent.id };
  const policy = useApiQuery("getAgentBrowser", args);
  let body: ReactNode;
  if (policy.isPending) body = <PartLoading />;
  else if (policy.isError)
    body = (
      <PartError title={t("browser.failed")} error={policy.error} onRetry={() => void policy.refetch()} />
    );
  else
    body = (
      <PolicyForm
        key={JSON.stringify(policy.data)}
        saved={policy.data}
        agent={agent}
        workspaceId={workspaceId}
        rights={rights}
        runners={runners}
        runnerId={runnerId}
      />
    );
  return (
    <>
      <Section title={t("browser.title")} help={t("browser.help")}>
        {body}
      </Section>
      <Takeover
        agent={agent}
        workspaceId={workspaceId}
        rights={rights}
        runners={runners}
        runnerId={runnerId}
      />
    </>
  );
}

function PolicyForm({
  saved,
  agent,
  workspaceId,
  rights,
  runners,
  runnerId,
}: Props & OnRunner & { saved: AgentBrowserSettings }) {
  const t = useMessages("agents");
  const outcome = useOutcome();
  const args = { workspaceId, agentId: agent.id };
  const save = useApiMutation("setAgentBrowserPolicy", {
    invalidates: () => [{ method: "getAgentBrowser" as const, args }],
  });
  const [level, setLevel] = useState<BrowserLevel>(saved.level);
  const [sites, setSites] = useState<SiteRule[]>(saved.sites);
  const [typed, setTyped] = useState("");
  const [access, setAccess] = useState<SiteAccess>("read");
  const [ranges, setRanges] = useState(saved.privateRanges.join(" "));
  // Nothing changes while a save is on its way: the form starts over from what the server kept.
  const editable = rights.editLook && !save.isPending;
  const rangesRunner = runners.find((runner) => runner.id === saved.privateRangesRunnerId);
  // The ranges open the runner's own network: its pairer or someone who configures the workspace.
  const mayRanges =
    editable &&
    (can(rights.role, "configure") ||
      runners.some((runner) => runner.id === runnerId && runner.pairedByUserId === rights.userId));
  const rangeList = ranges.split(/\s+/).filter((each) => each !== "");
  const rangesChanged = rangeList.join(" ") !== saved.privateRanges.join(" ");
  const rangeCheck = checkRanges(rangeList);
  const rangesWrong = !rangeCheck.ok || rangeList.length > PRIVATE_RANGES_MAX;
  const site = normalizeSite(typed);
  const tooMany = sites.length > SITES_MAX;
  const dirty =
    level !== saved.level || JSON.stringify(sites) !== JSON.stringify(saved.sites) || rangesChanged;
  const sensitive = site === undefined ? null : sensitiveCategory(site.replace(/^\*\./, ""));

  return (
    <div className="section-form">
      <RadioGroup
        value={level}
        disabled={!editable}
        aria-label={t("browser.level")}
        onValueChange={(next) => setLevel(BROWSER_LEVELS.find((each) => each === next) ?? level)}
      >
        {BROWSER_LEVELS.map((each) => (
          <Radio
            key={each}
            value={each}
            label={t(`browser.level.${each}`)}
            hint={t(`browser.levelHint.${each}`)}
          />
        ))}
      </RadioGroup>
      {sites.length === 0 ? (
        <p className="page__muted">{t("browser.noSites")}</p>
      ) : (
        <ul className="agent-plain" aria-label={t("browser.sites")}>
          {sites.map((rule) => (
            <li key={rule.pattern} className="access-rule">
              <code>{rule.pattern}</code>
              <span className="agent-meta">{t(`browser.access.${rule.access}`)}</span>
              {editable && (
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<Trash2 size={16} />}
                  aria-label={t("browser.removeSite", { site: rule.pattern })}
                  onClick={() => setSites(sites.filter((each) => each !== rule))}
                />
              )}
            </li>
          ))}
        </ul>
      )}
      {tooMany && (
        <p className="agent-error" role="alert">
          {t("browser.tooMany", { max: SITES_MAX })}
        </p>
      )}
      {editable && (
        <div className="access-add">
          <Field
            label={t("browser.site")}
            hint={t("browser.siteHint")}
            error={typed.trim() !== "" && site === undefined ? t("browser.siteWrong") : undefined}
          >
            <Input value={typed} spellCheck={false} onChange={(event) => setTyped(event.target.value)} />
          </Field>
          <Field label={t("browser.siteAccess")}>
            <Select value={access} onValueChange={(next) => setAccess(next === "write" ? "write" : "read")}>
              <SelectItem value="read">{t("browser.access.read")}</SelectItem>
              <SelectItem value="write">{t("browser.access.write")}</SelectItem>
            </Select>
          </Field>
          <Button
            variant="quiet"
            disabled={site === undefined}
            onClick={() => {
              if (site === undefined) return;
              // A site already on the list takes the new access.
              setSites([...sites.filter((each) => each.pattern !== site), { pattern: site, access }]);
              setTyped("");
            }}
          >
            {t("browser.addSite")}
          </Button>
        </div>
      )}
      {sensitive !== null && <Callout tone="warning">{t("browser.sensitive")}</Callout>}
      <Field
        label={t("browser.ranges")}
        hint={t("browser.rangesHint", { max: PRIVATE_RANGES_MAX })}
        error={
          rangesWrong
            ? rangeCheck.ok
              ? t("browser.rangesTooMany", { max: PRIVATE_RANGES_MAX })
              : t("browser.rangeWrong", { range: rangeCheck.bad })
            : undefined
        }
      >
        <Input
          mono
          value={ranges}
          readOnly={!mayRanges}
          onChange={(event) => setRanges(event.target.value)}
        />
      </Field>
      {rangesRunner !== undefined && rangesRunner.id !== runnerId && saved.privateRanges.length > 0 && (
        <Callout tone="warning">{t("browser.rangesElsewhere", { name: rangesRunner.name })}</Callout>
      )}
      {rights.editLook && dirty && (
        <div className="section-form__actions">
          <Button
            variant="quiet"
            onClick={() => {
              setLevel(saved.level);
              setSites(saved.sites);
              setRanges(saved.privateRanges.join(" "));
            }}
          >
            {t("instructions.discard")}
          </Button>
          <Button
            variant="primary"
            disabled={rangesWrong || tooMany}
            loading={save.isPending}
            onClick={() =>
              save.mutate(
                {
                  ...args,
                  // The ranges go only when the person changed them: they open the network of the runner they are saved on.
                  body: { level, sites, ...(mayRanges && rangesChanged && { privateRanges: rangeList }) },
                },
                { onSuccess: () => outcome.done(t("browser.saved")), onError: outcome.failed },
              )
            }
          >
            {t("browser.save")}
          </Button>
        </div>
      )}
    </div>
  );
}

const FAIL_REASONS: readonly InterventionFailReason[] = ["needs_info", "site_blocked", "no_access", "other"];
const NOTE_MAX = 500;

/** Minutes left until `iso`, rounded up; zero once it passed. */
export const minutesLeft = (iso: string, now: number) =>
  Math.max(0, Math.ceil((Date.parse(iso) - now) / 60_000));

/**
 * The agent's browser, live, and taking it over: whoever may use the runner watches it, takes over (or
 * takes the agent's request to a person) and hands it back with a result the agent reads: Done, or I
 * couldn't with a reason, each with an optional note. Closing the browser ends its session.
 */
function Takeover({ agent, workspaceId, rights, runners, runnerId }: Props & OnRunner) {
  const t = useMessages("agents");
  const outcome = useOutcome();
  const args = { workspaceId, agentId: agent.id };
  const runner = runners.find((each) => each.id === runnerId);
  const archived = agent.archivedAt !== null;
  const usable = !archived && agent.reachable && runner?.online === true && runner.browser;
  const open = useApiQuery("listAgentBrowserInterventions", args, {
    enabled: usable,
    refetchInterval: ENVIRONMENT_REFRESH_MS,
  });
  const invalidates = () => [{ method: "listAgentBrowserInterventions" as const, args }];
  const start = useApiMutation("startAgentBrowserIntervention", { invalidates });
  const take = useApiMutation("controlBrowserIntervention", { invalidates });
  const stop = useApiMutation("stopAgentBrowser", { invalidates });
  let body: ReactNode;
  if (archived) body = <p className="page__muted">{t("takeover.archived")}</p>;
  else if (!agent.reachable) body = <p className="page__muted">{t("takeover.notAllowed")}</p>;
  else if (runner === undefined || !runner.online)
    body = <p className="page__muted">{t("takeover.offline")}</p>;
  else if (!runner.browser) body = <p className="page__muted">{t("takeover.noBrowser")}</p>;
  else if (open.isPending) body = <PartLoading />;
  else if (open.isError)
    body = <PartError title={t("takeover.failed")} error={open.error} onRetry={() => void open.refetch()} />;
  else {
    const current = open.data;
    const mine = current?.status === "active" && current.controllingUserId === rights.userId;
    const forMe =
      current?.status === "pending" &&
      (current.targetUserId === null || current.targetUserId === rights.userId);
    body = (
      <>
        {current?.status === "pending" && current.instructions !== "" && (
          <Callout tone="info" title={t("takeover.asks", { name: agent.name })}>
            {current.instructions}
          </Callout>
        )}
        <p className="page__muted">
          {current === null
            ? t("takeover.idle")
            : mine
              ? t("takeover.yours")
              : current.status === "pending" && !forMe
                ? t("takeover.forSomeoneElse")
                : t(`takeover.status.${current.status}`)}
        </p>
        <LiveBrowser agentId={agent.id} agentName={agent.name} meId={rights.userId} />
        {mine && (
          <HandBack key={current.id} workspaceId={workspaceId} agentName={agent.name} current={current} />
        )}
        <div className="memory-note__actions">
          {!mine && (current === null || forMe) && (
            <Button
              variant="primary"
              loading={start.isPending || take.isPending}
              onClick={() => {
                const done = {
                  onSuccess: () => outcome.done(t("takeover.started")),
                  onError: outcome.failed,
                };
                if (current === null) start.mutate({ ...args, body: {} }, done);
                else take.mutate({ workspaceId, interventionId: current.id }, done);
              }}
            >
              {t("takeover.start")}
            </Button>
          )}
          <Button
            variant="quiet"
            loading={stop.isPending}
            onClick={() =>
              stop.mutate(args, {
                onSuccess: () => outcome.done(t("takeover.stopped")),
                onError: outcome.failed,
              })
            }
          >
            {t("takeover.stop")}
          </Button>
        </div>
      </>
    );
  }
  return (
    <Section title={t("takeover.title")} help={t("takeover.help")}>
      {body}
      {/* The server's rule for the log: whoever may talk to the agent, or edits it. */}
      {(agent.reachable || rights.editor) && <BrowserHistory workspaceId={workspaceId} agentId={agent.id} />}
    </Section>
  );
}

/** Handing the browser back: Done, or I couldn't with why, and a note for the agent either way. */
function HandBack({
  workspaceId,
  agentName,
  current,
}: {
  workspaceId: string;
  agentName: string;
  current: BrowserIntervention;
}) {
  const t = useMessages("agents");
  const outcome = useOutcome();
  const [note, setNote] = useState("");
  const [failing, setFailing] = useState(false);
  const [reason, setReason] = useState<InterventionFailReason>("needs_info");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const invalidates = () => [
    { method: "listAgentBrowserInterventions" as const, args: { workspaceId, agentId: current.agentId } },
  ];
  const complete = useApiMutation("completeBrowserIntervention", { invalidates });
  const fail = useApiMutation("failBrowserIntervention", { invalidates });
  const target = { workspaceId, interventionId: current.id };
  const typed = note.trim();
  return (
    <form
      className="section-form handback"
      aria-label={t("takeover.handBack")}
      onSubmit={(e) => {
        e.preventDefault();
        if (failing)
          fail.mutate(
            { ...target, body: { reason, ...(typed !== "" && { note: typed }) } },
            { onSuccess: () => outcome.done(t("takeover.reported")), onError: outcome.failed },
          );
        else
          complete.mutate(
            { ...target, body: typed !== "" ? { note: typed } : {} },
            { onSuccess: () => outcome.done(t("takeover.done")), onError: outcome.failed },
          );
      }}
    >
      <p className="handback__left">
        {t("takeover.timeLeft", { count: minutesLeft(current.expiresAt, now) })}
      </p>
      {failing && (
        <RadioGroup
          value={reason}
          aria-label={t("takeover.reasonLabel")}
          onValueChange={(next) => setReason(FAIL_REASONS.find((each) => each === next) ?? reason)}
        >
          {FAIL_REASONS.map((each) => (
            <Radio key={each} value={each} label={t(`takeover.reason.${each}`)} />
          ))}
        </RadioGroup>
      )}
      <Field label={t("takeover.note", { agent: agentName })}>
        <Textarea value={note} maxLength={NOTE_MAX} rows={2} onChange={(e) => setNote(e.target.value)} />
      </Field>
      <div className="section-form__actions">
        {failing ? (
          <>
            <Button variant="quiet" onClick={() => setFailing(false)}>
              {t("takeover.back")}
            </Button>
            <Button type="submit" variant="danger" loading={fail.isPending}>
              {t("takeover.failSubmit")}
            </Button>
          </>
        ) : (
          <>
            <Button variant="quiet" onClick={() => setFailing(true)}>
              {t("takeover.cantDo")}
            </Button>
            <Button type="submit" variant="primary" loading={complete.isPending}>
              {t("takeover.complete")}
            </Button>
          </>
        )}
      </div>
    </form>
  );
}
