// Runners: the machines paired with the workspace, where the agent's work runs (commands, Claude Code,
// Codex and a browser). The settings section lists them, one row each with its state in plain words,
// and connecting another machine is its one action. A runner's page says what the machine is and
// whether it is in use, what it may run and who works on it; whoever may manage it renames it, turns a
// tool off, moves the work elsewhere, takes it out of use (revokes it) or removes it. Presence and
// changes arrive as runner events.
import { useApiMutation, useApiQuery } from "@vanr/client/react";
import type { HarnessExecutor, Runner, RunnerCli } from "@vanr/contract";
import {
  Button,
  ConfirmDialog,
  Dialog,
  DialogContent,
  EmptyState,
  Field,
  Group,
  GroupActions,
  IdentityRow,
  Input,
  Row,
  Screen,
  Select,
  SelectItem,
  SwitchRow,
  Tile,
} from "@vanr/ui";
import { ArrowLeft, Monitor, Plus } from "lucide-react";
import { type ReactNode, useState } from "react";
import { AppLink, useGo, useRouteParams } from "../../app/navigation.tsx";
import { ScreenLoading, useDocumentTitle } from "../../app/screens.tsx";
import { useLocale, useMessages } from "../../i18n/react.tsx";
import { useRelativeTime } from "../../i18n/relative-time.tsx";
import { PartError, PartLoading, useAgentRights, useOutcome } from "./shared.tsx";

export const RUNNER_NAME_MAX = 80;
const BASE_TOOLS = ["commands", "claude", "codex", "browser"] as const;
const ACP_TOOLS = ["antigravity", "acp", "opencode", "cursor", "cline", "copilot", "hermes"] as const;
type RunnerTool = (typeof BASE_TOOLS)[number] | (typeof ACP_TOOLS)[number];

const TOOL_EXECUTOR: Partial<Record<RunnerTool, HarnessExecutor>> = {
  claude: "claude_code",
  codex: "codex",
  antigravity: "antigravity",
  acp: "acp",
  opencode: "opencode",
  cursor: "cursor",
  cline: "cline",
  copilot: "copilot",
  hermes: "hermes",
};

/**
 * The tools shown on a runner's page: the four base tools always, plus any ACP/CLI harness that is
 * reported in `runner.cli`, explicitly enabled in `runner.access.tools`, or present in `runner.executors`.
 */
function visibleToolsOf(runner: Runner): RunnerTool[] {
  const acp = ACP_TOOLS.filter(
    (tool) =>
      runner.cli?.[tool] !== undefined ||
      runner.access.tools[tool] === true ||
      runner.executors?.includes(tool) === true,
  );
  return [...BASE_TOOLS, ...acp];
}

/** Localized version and login status for a reported CLI harness, or undefined when unreported. */
function useCliDetail(): (cli: RunnerCli | undefined) => string | undefined {
  const t = useMessages("agents");
  return (cli) => {
    if (cli === undefined) return undefined;
    const plan = cli.plan?.trim() ?? "";
    const status =
      cli.login === "subscription" && plan !== ""
        ? t("runner.cli.login.subscriptionPlan", { plan })
        : t(`runner.cli.login.${cli.login}`);
    const version = cli.version.trim();
    return version === "" ? status : t("runner.cli.detail", { version, status });
  };
}

/** A runner's state in plain words: "Online", "Last seen 2 days ago". */
function useRunnerState(): (runner: Runner) => string {
  const t = useMessages("agents");
  const ago = useRelativeTime();
  return (runner) => {
    if (runner.revokedAt !== null) return t("runners.revoked");
    if (runner.paused) return t("runners.paused");
    if (runner.online) return t("runners.online");
    return runner.lastOnlineAt === null
      ? t("runners.offline")
      : t("runners.lastSeen", { when: ago(runner.lastOnlineAt) });
  };
}

const machine = (size?: "sm") => <Tile tone="ink" icon={Monitor} {...(size !== undefined && { size })} />;

/** The settings section: every runner of the workspace, and connecting another machine. */
export function RunnersSection() {
  const t = useMessages("agents");
  const go = useGo();
  const stateOf = useRunnerState();
  const { workspaceId } = useRouteParams("settings");
  const runners = useApiQuery("listRunners", { workspaceId });
  const connect = (
    <Button variant="primary" icon={<Plus size={16} />} onClick={() => void go("runnerPairing", {})}>
      {t("runners.connect")}
    </Button>
  );
  if (runners.isPending) return <PartLoading />;
  if (runners.isError)
    return (
      <PartError title={t("runners.failed")} error={runners.error} onRetry={() => void runners.refetch()} />
    );
  if (runners.data.length === 0)
    return <EmptyState title={t("runners.empty")} description={t("runners.emptyBody")} action={connect} />;
  return (
    <>
      <div className="agents-head runners-bar">{connect}</div>
      <Group aria-label={t("runners.title")}>
        {runners.data.map((runner) => (
          <Row
            key={runner.id}
            leading={machine("sm")}
            title={runner.name}
            detail={stateOf(runner)}
            link={<AppLink route="runner" params={{ workspaceId, runnerId: runner.id }} />}
          />
        ))}
      </Group>
    </>
  );
}

/** One runner's page. */
export function RunnerScreen() {
  const t = useMessages("agents");
  const { workspaceId, runnerId } = useRouteParams("runner");
  const runners = useApiQuery("listRunners", { workspaceId });
  const runner = runners.data?.find((each) => each.id === runnerId);
  useDocumentTitle(runner?.name ?? t("runner.title"));
  if (runners.isPending) return <ScreenLoading />;
  let body: ReactNode;
  // Without the runner there is no identity row to name the page: the heading is for screen readers.
  const title = <h1 className="vr-visually-hidden">{t("runner.title")}</h1>;
  if (runners.isError)
    body = (
      <>
        {title}
        <PartError title={t("runners.failed")} error={runners.error} onRetry={() => void runners.refetch()} />
      </>
    );
  else if (runner === undefined)
    body = (
      <>
        {title}
        <EmptyState title={t("runner.missing")} description={t("runner.missingBody")} />
      </>
    );
  else
    body = (
      <RunnerDetails
        // Another runner, or the same name in another workspace, is another page: no dialog carries over.
        key={`${workspaceId}/${runner.id}`}
        runner={runner}
        others={runners.data}
        workspaceId={workspaceId}
      />
    );
  return (
    <Screen width="narrow">
      <div className="agents-head">
        <AppLink
          className="app-link runner-back"
          route="settings"
          params={{ workspaceId, section: "runners" }}
        >
          <ArrowLeft size={16} aria-hidden="true" /> {t("runner.back")}
        </AppLink>
      </div>
      {body}
    </Screen>
  );
}

function RunnerDetails({
  runner,
  others,
  workspaceId,
}: {
  runner: Runner;
  others: Runner[];
  workspaceId: string;
}) {
  const t = useMessages("agents");
  const common = useMessages("common");
  const { locale } = useLocale();
  const go = useGo();
  const outcome = useOutcome();
  const stateOf = useRunnerState();
  const detailOf = useCliDetail();
  const agents = useApiQuery("listAgents", { workspaceId });
  const [name, setName] = useState(runner.name);
  const [renaming, setRenaming] = useState(false);
  const [target, setTarget] = useState("");
  const [asking, setAsking] = useState<"revoke" | "delete" | null>(null);
  const invalidates = () => [{ method: "listRunners" as const, args: { workspaceId } }];
  const args = { workspaceId, runnerId: runner.id };
  const rename = useApiMutation("updateRunner", { invalidates });
  const reduce = useApiMutation("reduceRunnerAccess", { invalidates });
  const moveAgents = useApiMutation("moveRunnerAgents", {
    invalidates: () => [...invalidates(), { method: "listAgents" as const, args: { workspaceId } }],
  });
  const revoke = useApiMutation("revokeRunner", { invalidates });
  const remove = useApiMutation("deleteRunner", { invalidates });
  const manage = runner.manageable;
  const inUse = runner.revokedAt === null;
  // Moving the work changes where agents work: the server keeps it to whoever manages agents.
  const moveAllowed = useAgentRights(workspaceId).manage;
  const names = new Map((agents.data ?? []).map((agent) => [agent.id, agent.name]));
  const workers = runner.agents.map((agentId) => names.get(agentId) ?? t("team.someAgent"));
  const destinations = others.filter((each) => each.id !== runner.id && each.revokedAt === null);
  const sentence = t("runner.sentence", {
    hostname: runner.hostname,
    name: runner.pairedByName,
    state: stateOf(runner),
  });

  return (
    <>
      <Group>
        <IdentityRow tile={machine()} name={runner.name} nameAs="h1" description={sentence} />
        <Row
          kind="property"
          title={t("pair.system")}
          value={t("pair.systemValue", { os: runner.os, arch: runner.arch })}
        />
        <Row kind="property" title={t("runner.release")} value={runner.runnerRelease} />
        <Row
          kind="property"
          title={t("runner.sandbox")}
          value={
            runner.sandbox === null
              ? t("runner.sandbox.unknown")
              : t(`runner.sandbox.${runner.sandbox.state}`)
          }
        />
        <Row
          kind="property"
          className="runner-folder"
          title={t("runner.workDir")}
          value={<span>{runner.workDir ?? t("runner.notSet")}</span>}
        />
        {manage && (
          <GroupActions>
            <Button variant="quiet" onClick={() => setRenaming(true)}>
              {t("runner.rename")}
            </Button>
          </GroupActions>
        )}
      </Group>

      <Group label={t("runner.tools")}>
        {visibleToolsOf(runner).map((tool) => {
          const enabled = Boolean(runner.access.tools[tool]);
          const executor = TOOL_EXECUTOR[tool];
          const detail = executor === undefined ? undefined : detailOf(runner.cli?.[executor]);
          return (
            <SwitchRow
              key={tool}
              title={t(`runner.tool.${tool}`)}
              {...(detail !== undefined && { detail })}
              checked={enabled}
              // Turned off here, a tool comes back only from the machine itself.
              disabled={!manage || !inUse || !enabled || reduce.isPending}
              onCheckedChange={(on) => {
                if (on) return;
                reduce.mutate(
                  { ...args, body: { disableTool: tool } },
                  {
                    onSuccess: () => outcome.done(t("runner.toolOff", { tool: t(`runner.tool.${tool}`) })),
                    onError: outcome.failed,
                  },
                );
              }}
            />
          );
        })}
      </Group>
      <p className="runner-note">{t("runner.toolsHelp")}</p>

      <Group label={t("runner.work")} list={false}>
        <Row
          kind="property"
          title={t("runner.agents")}
          value={
            workers.length === 0
              ? t("runner.noAgents")
              : new Intl.ListFormat(locale, { type: "conjunction" }).format(workers)
          }
        />
        {moveAllowed && workers.length > 0 && destinations.length > 0 && (
          <form
            className="runner-move"
            aria-label={t("runner.move")}
            onSubmit={(event) => {
              event.preventDefault();
              if (target === "") return;
              moveAgents.mutate(
                { ...args, body: { toRunnerId: target } },
                {
                  onSuccess: (result) => outcome.done(t("runner.moved", { count: result.moved.length })),
                  onError: outcome.failed,
                },
              );
            }}
          >
            <Field label={t("runner.moveTo")}>
              <Select value={target} placeholder={t("runner.pickRunner")} onValueChange={setTarget}>
                {destinations.map((each) => (
                  <SelectItem key={each.id} value={each.id}>
                    {each.name}
                  </SelectItem>
                ))}
              </Select>
            </Field>
            <Button type="submit" variant="quiet" disabled={target === ""} loading={moveAgents.isPending}>
              {t("runner.move")}
            </Button>
          </form>
        )}
      </Group>

      {manage && (
        // One way out, and only the one that can work: a machine in use stops being used (revoked, it
        // comes back only when paired again); one no longer in use leaves the workspace.
        <Group>
          <Row
            className="runner-remove"
            title={t(inUse ? "runner.revokeRow" : "runner.deleteRow")}
            disabled={revoke.isPending || remove.isPending}
            onClick={() => setAsking(inUse ? "revoke" : "delete")}
          />
        </Group>
      )}

      {manage && (
        <Dialog
          open={renaming}
          onOpenChange={(open) => {
            setRenaming(open);
            if (!open) setName(runner.name);
          }}
        >
          <DialogContent closeLabel={common("action.close")} title={t("runner.rename")}>
            <form
              className="section-form"
              aria-label={t("runner.rename")}
              onSubmit={(event) => {
                event.preventDefault();
                if (name.trim() === "" || name.trim() === runner.name) return;
                rename.mutate(
                  { ...args, body: { name: name.trim() } },
                  {
                    onSuccess: () => {
                      setRenaming(false);
                      outcome.done(t("runner.renamed"));
                    },
                    onError: outcome.failed,
                  },
                );
              }}
            >
              <Field label={t("runner.name")}>
                <Input
                  value={name}
                  maxLength={RUNNER_NAME_MAX}
                  disabled={rename.isPending}
                  onChange={(event) => setName(event.target.value)}
                />
              </Field>
              <div className="section-form__actions">
                <Button
                  type="submit"
                  variant="primary"
                  disabled={name.trim() === "" || name.trim() === runner.name}
                  loading={rename.isPending}
                >
                  {t("runner.save")}
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      )}

      {manage && asking !== null && (
        <ConfirmDialog
          open={asking !== null}
          onOpenChange={(open) => {
            if (!open) setAsking(null);
          }}
          tone="danger"
          title={t(asking === "delete" ? "runner.deleteTitle" : "runner.revokeTitle", { name: runner.name })}
          description={t(asking === "delete" ? "runner.deleteBody" : "runner.revokeBody")}
          confirmLabel={t(asking === "delete" ? "runner.delete" : "runner.revoke")}
          cancelLabel={t("runner.keep")}
          confirming={revoke.isPending || remove.isPending}
          onConfirm={() => {
            if (asking === "revoke") {
              revoke.mutate(args, {
                onSuccess: () => {
                  setAsking(null);
                  outcome.done(t("runner.revokedDone", { name: runner.name }));
                },
                onError: (error) => {
                  setAsking(null);
                  outcome.failed(error);
                },
              });
            } else {
              remove.mutate(args, {
                onSuccess: () => {
                  outcome.done(t("runner.deleted", { name: runner.name }));
                  void go("settings", { workspaceId, section: "runners" });
                },
                onError: (error) => {
                  setAsking(null);
                  outcome.failed(error);
                },
              });
            }
          }}
        />
      )}
    </>
  );
}
