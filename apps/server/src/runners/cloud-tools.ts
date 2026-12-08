// The agent's tools on its cloud machine: commands and files with the same names and results as on a paired
// runner (the browser, secrets and jobs stay with paired runners), and, when the workspace turns it on, screen
// control through the API's computer toolset. Each call is planned for the cloud and runs only if the agent is
// still on the cloud: an approval for the cloud never reaches a runner lent in the meantime.
import { judgeScreen } from "@vanr/engine/command-policy";
import { schema } from "@vanr/engine/db";
import { COMPUTER_ACTIONS, COMPUTER_TOOL, COMPUTER_TOOLSET, SCREEN } from "@vanr/engine/models/computer";
import type { OpArgs } from "@vanr/engine/runner-protocol";
import { TERMINAL_SIZE } from "@vanr/engine/terminal";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { lockActiveAgent } from "../agent-memory";
import type { AgentRow } from "../agents";
import type { AppDeps } from "../context";
import { defineStored } from "../runtime/base-tools";
import {
  define,
  type ToolContext,
  type ToolDef,
  ToolInputError,
  type ToolPlan,
  type ToolResult,
} from "../runtime/tools";
import {
  commandPlan,
  driveFileBytes,
  execText,
  FILE_MAX,
  gated,
  pathPlan,
  sandboxOf,
  saveToDrive,
  touch,
  writeBody,
} from "./agent-tools";
import { approvalPolicyFor, deniedText, planFields } from "./approval";
import { closeCloud, cloudCall, cloudScreen, cloudUsageOf } from "./cloud";
import {
  CLOUD_HOME,
  type CloudOp,
  type CloudResults,
  LOOK_ACTIONS,
  type ScreenAction,
  screenProblem,
} from "./cloud-provider";
import { cloudComputer, emitEnvironment, personMayUseRunner } from "./runners";

const { agents, agentEnvironments, messages, sandboxPolicies } = schema;

/**
 * Whether this person may use the agent's cloud computer: `canUseRunner`, the computer being its owner's.
 */
async function mayUseCloud(ctx: ToolContext, userId: string): Promise<boolean> {
  const [agent] = await ctx.deps.db
    .select({ ownerUserId: agents.ownerUserId })
    .from(agents)
    .where(eq(agents.id, ctx.agent.id));
  return (
    !!agent && personMayUseRunner(ctx.deps.db, { workspaceId: ctx.workspaceId, userId }, cloudComputer(agent))
  );
}

/**
 * Whether the person the run answers may use the cloud computer; null when no person asked (an assignment). A
 * routine's run answers the person it posts as.
 */
async function requesterMayUseCloud(ctx: ToolContext): Promise<boolean | null> {
  const personId = ctx.personId ?? ctx.trigger?.authorId ?? null;
  return personId ? mayUseCloud(ctx, personId) : null;
}

/** The run answers a person's own message: not a routine's post nor an assignment's turn, which post as one. */
async function personAsked(ctx: ToolContext): Promise<boolean> {
  if (!ctx.personId || !ctx.trigger) return false;
  const [m] = await ctx.deps.db
    .select({ meta: messages.meta })
    .from(messages)
    .where(eq(messages.id, ctx.trigger.id));
  return !!m && !m.meta.routine && !m.meta.assignmentTurn;
}

/**
 * `environment_start`: an environment a person stopped starts again only on the direct ask of someone who may use
 * it (the run's own requester). A routine, an assignment's turn or a run without a person's message doesn't lift
 * the stop.
 */
async function mayLiftStop(ctx: ToolContext): Promise<boolean> {
  return (await personAsked(ctx)) && (await mayUseCloud(ctx, ctx.personId as string));
}

/** On the cloud the isolation is the machine itself: for the approval, a sandbox that is on. */
const CLOUD_SANDBOXED = true;

/**
 * The agent works on the cloud now: no runner lent, the cloud chosen for it, a provider on this installation and
 * the workspace's cloud environment on. A run that started on a runner doesn't move to the cloud mid-run.
 */
async function onCloud(ctx: ToolContext, opts: { allowStopped?: boolean } = {}): Promise<void> {
  const { db } = ctx.deps;
  const [a] = await db
    .select({ environmentId: agents.environmentId })
    .from(agents)
    .where(and(eq(agents.id, ctx.agent.id), eq(agents.workspaceId, ctx.workspaceId)));
  if (a?.environmentId || ctx.runRunnerId != null)
    throw new ToolInputError(
      "Your environment was changed during this conversation, so this run can't use it. A new message starts a run on it.",
    );
  const [state] = await db
    .select()
    .from(agentEnvironments)
    .where(eq(agentEnvironments.agentId, ctx.agent.id));
  if (!state?.cloud || !ctx.deps.cloud)
    throw new ToolInputError("You have no environment. Ask a person to give you one in your settings.");
  const [s] = await db
    .select({ enabled: sandboxPolicies.enabled })
    .from(sandboxPolicies)
    .where(eq(sandboxPolicies.workspaceId, ctx.workspaceId));
  if (!s?.enabled)
    throw new ToolInputError("Cloud environments are turned off in this workspace. Tell the person.");
  // Choosing the cloud for the agent doesn't lend it to everyone who talks to the agent (card A15): the rule of
  // a paired runner.
  if ((await requesterMayUseCloud(ctx)) === false)
    throw new ToolInputError(
      "The person who asked may not use your cloud computer, so you can't use it for them: answer without it. Your owner or an admin has to ask.",
    );
  if (!opts.allowStopped && state.status === "stopped")
    throw new ToolInputError("Your environment is stopped. Call environment_start first.");
}

const plannedForCloud = z.object({ cloud: z.literal(true), effect: z.unknown() });

interface CloudTool<I> {
  name: string;
  description: string;
  input: z.ZodType<I>;
  effect: ToolDef<I>["effect"];
  builtin?: ToolDef<I>["builtin"];
  allowStopped?: boolean;
  plan?(ctx: ToolContext, input: I): Promise<ToolPlan>;
  run(ctx: ToolContext, input: I): Promise<ToolResult | string>;
}

/** The plan checks the cloud and pins it in the payload; the run checks it again and refuses a call planned elsewhere. */
function onTheCloud<I>(def: CloudTool<I>): ToolDef<I> {
  const { allowStopped, plan, run, ...rest } = def;
  return {
    ...rest,
    async plan(ctx, input) {
      await onCloud(ctx, { allowStopped: true });
      const own = plan ? await plan(ctx, input) : {};
      return { ...own, payload: { cloud: true, effect: own.payload ?? input } };
    },
    async run(ctx, input, planned) {
      if (!plannedForCloud.safeParse(planned?.payload).success)
        throw new ToolInputError("This call was not planned for your cloud environment; nothing was done.");
      await onCloud(ctx, { allowStopped: allowStopped === true });
      return run(ctx, input);
    },
  };
}

async function call<O extends CloudOp>(
  ctx: ToolContext,
  op: O,
  args: OpArgs<O>,
  opts: { timeoutMs?: number; stream?: boolean } = {},
): Promise<CloudResults[O]> {
  const data = await cloudCall(ctx.deps, {
    workspaceId: ctx.workspaceId,
    agentId: ctx.agent.id,
    op,
    args,
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    signal: ctx.signal,
    ...(opts.stream ? { onOutput: (chunk: string) => ctx.toolTerminal(chunk) } : {}),
  });
  await touch(ctx);
  return data;
}

const executeCode = defineStored(
  onTheCloud({
    name: "execute_code",
    description:
      "Run a shell command on your cloud environment (a Linux machine only you use), in your folder. Use it to run scripts, tests, git, package managers.",
    effect: "K2",
    input: z.object({
      command: z.string().trim().min(1).max(20_000),
      cwd: z.string().max(1024).optional(),
      timeoutSeconds: z.number().int().min(1).max(3600).optional(),
    }),
    // The cloud machine is the agent's own in any channel: its own rules, as its network and screen.
    plan: (ctx, input) => commandPlan(ctx, input, CLOUD_SANDBOXED, null),
    async run(ctx, input) {
      await gated(ctx, "execute_code", input.command);
      // Read again after an assignment's approval wait: the admin may have turned the cloud off during it.
      await onCloud(ctx);
      const limit = (await sandboxOf(ctx))?.commandTimeoutSec ?? 120;
      const timeoutSeconds = Math.min(input.timeoutSeconds ?? limit, limit);
      const data = await call(
        ctx,
        "exec",
        { command: input.command, cwd: input.cwd, timeoutSeconds, pty: TERMINAL_SIZE },
        { timeoutMs: timeoutSeconds * 1000, stream: true },
      );
      // It reached the machine: a failing command may have changed files, so a routine's key stays.
      return { content: execText(data), isError: data.exitCode !== 0, reached: true };
    },
  }),
);

const readFile = define(
  onTheCloud({
    name: "read_file",
    description: "Read a text file from your cloud environment (relative to your folder).",
    effect: "K0",
    input: z.object({ path: z.string().trim().min(1).max(1024) }),
    async plan(_ctx, input) {
      return { reads: [{ flag: "A", source: `read_file ${input.path}` }] };
    },
    async run(ctx, input) {
      const data = await call(ctx, "read", { path: input.path, maxBytes: 200_000 });
      if (data.encoding === "base64") return `${data.path} is a binary file (${data.size} bytes).`;
      return `${data.path} (${data.size} bytes${data.truncated ? ", cut" : ""})\n\n${data.content}`;
    },
  }),
);

const writeFile = define(
  onTheCloud({
    name: "write_file",
    description:
      "Write a text file on your cloud environment (creates folders). Set append to add to the end.",
    effect: "K1",
    input: z.object({
      path: z.string().trim().min(1).max(1024),
      content: z.string().max(2_000_000),
      append: z.boolean().optional(),
    }),
    plan: (ctx, input) =>
      pathPlan(ctx, "write_file", input.path, writeBody(input), CLOUD_SANDBOXED, CLOUD_HOME, null),
    async run(ctx, input) {
      const data = await call(ctx, "write", {
        path: input.path,
        content: input.content,
        encoding: "utf8",
        append: input.append ?? false,
      });
      return `Wrote ${data.path} (${data.bytes} bytes).`;
    },
  }),
);

const listFiles = define(
  onTheCloud({
    name: "list_files",
    description: "List a folder on your cloud environment. Default: your own folder.",
    effect: "K0",
    input: z.object({ path: z.string().trim().max(1024).default(".") }),
    async run(ctx, input) {
      const data = await call(ctx, "list", { path: input.path || "." });
      if (data.entries.length === 0) return `${data.path} is empty.`;
      const lines = data.entries.map(
        (e) => `${e.kind === "dir" ? `${e.name}/` : e.name}${e.kind === "file" ? ` (${e.size} B)` : ""}`,
      );
      return `${data.path}\n${lines.join("\n")}${data.truncated ? "\n[… more entries]" : ""}`;
    },
  }),
);

const exportFile = defineStored(
  onTheCloud({
    name: "export_file",
    description: "Save a file from your cloud environment into the Drive (attached to this conversation).",
    effect: "K1",
    input: z.object({
      path: z.string().trim().min(1).max(1024),
      title: z.string().trim().max(200).optional(),
    }),
    async run(ctx, input) {
      const data = await call(ctx, "read", { path: input.path, maxBytes: FILE_MAX });
      return saveToDrive(ctx, data, input.title);
    },
  }),
);

const importFile = define(
  onTheCloud({
    name: "import_file",
    description: "Copy a Drive file (by file id) to your cloud environment.",
    effect: "K1",
    input: z.object({ fileId: z.string().min(1).max(64), path: z.string().trim().min(1).max(1024) }),
    plan: (ctx, input) =>
      pathPlan(
        ctx,
        "import_file",
        input.path,
        `${input.fileId} → ${input.path}`,
        CLOUD_SANDBOXED,
        CLOUD_HOME,
        null,
      ),
    async run(ctx, input) {
      const { row, bytes } = await driveFileBytes(ctx, input.fileId);
      const data = await call(ctx, "write", {
        path: input.path,
        content: Buffer.from(bytes).toString("base64"),
        encoding: "base64",
        append: false,
      });
      return `Copied "${row.title}" to ${data.path} (${data.bytes} bytes).`;
    },
  }),
);

const environmentStatus = define(
  onTheCloud({
    name: "environment_status",
    description: "See your environment: its state and the minutes it used.",
    effect: "K0",
    input: z.object({}),
    allowStopped: true,
    async run(ctx) {
      const [state] = await ctx.deps.db
        .select({ status: agentEnvironments.status })
        .from(agentEnvironments)
        .where(eq(agentEnvironments.agentId, ctx.agent.id));
      const u = await cloudUsageOf(ctx.deps, ctx.workspaceId, ctx.agent.id);
      const machine =
        u.state === "running"
          ? "on"
          : u.state === "paused"
            ? "paused (it starts again when you use it)"
            : "not created yet";
      return [
        `Environment: a cloud machine (Linux, only you use it), ${state?.status ?? "stopped"}, ${machine}.`,
        `Your folder is ${CLOUD_HOME}. It pauses after ${u.idleMinutes} idle minutes and keeps your files.`,
        `Used ${u.usedMonthMinutes} of ${u.monthlyMinutes} minutes this month, ${u.usedTodayMinutes} of ${u.dailyMinutes} today.`,
        "Allowed: commands and files (no browser or secrets here).",
      ].join("\n");
    },
  }),
);

const setEnvironment = (status: "running" | "stopped") =>
  define(
    onTheCloud({
      name: status === "running" ? "environment_start" : "environment_stop",
      description:
        status === "running"
          ? "Start using your environment again after it was stopped."
          : "Stop using your environment (commands stop working until environment_start).",
      effect: "K1",
      input: z.object({}),
      allowStopped: true,
      async run(ctx) {
        const mayLift = status === "running" && (await mayLiftStop(ctx));
        await ctx.deps.db.transaction(async (tx) => {
          if (status === "running") {
            await lockActiveAgent(tx, ctx.agent.id);
            // Read on the locked row, in the transaction that writes the start: a person's stop at the same moment
            // either lands first and is seen here, or waits for this start and stops it after.
            const [state] = await tx
              .select({ stoppedBy: agentEnvironments.stoppedBy })
              .from(agentEnvironments)
              .where(eq(agentEnvironments.agentId, ctx.agent.id))
              .for("update");
            if (state?.stoppedBy && !mayLift)
              throw new ToolInputError(
                "A person stopped your environment: only your owner or an admin can start it again. Tell the person.",
              );
          }
          // The agent's own stop holds nobody back; starting lifts a person's stop.
          await tx
            .insert(agentEnvironments)
            .values({
              agentId: ctx.agent.id,
              workspaceId: ctx.workspaceId,
              status,
              lastUsedAt: ctx.deps.now(),
            })
            .onConflictDoUpdate({
              target: agentEnvironments.agentId,
              set: {
                status,
                updatedAt: ctx.deps.now(),
                ...(status === "running" ? { stoppedBy: null } : {}),
              },
            });
        });
        // Stopped first, so an op waiting to start refuses; then the machine pauses (its files stay) and stops
        // counting minutes.
        const closed = status === "running" || (await closeCloud(ctx.deps, ctx.agent.id, "pause"));
        await emitEnvironment(ctx.deps, ctx.workspaceId, ctx.agent.id);
        if (!closed)
          return "Your environment is stopped, but its machine did not confirm the pause. Call environment_stop again in a moment.";
        return status === "running" ? "Your environment is ready." : "Your environment is stopped.";
      },
    }),
  );

const CLOUD_TOOLS: readonly ToolDef<unknown>[] = [
  executeCode,
  readFile,
  writeFile,
  listFiles,
  exportFile,
  importFile,
  environmentStatus,
  setEnvironment("running"),
  setEnvironment("stopped"),
];

// ---- the cloud machine's screen ----
//
// Screen control through the API's computer toolset, only on the cloud machine (isolated, without secrets, with
// the workspace's network). The model calls each action by name (`left_click`, `type`...); the runtime folds them
// into one tool, `computer`, with the action in the input. Looking (a shot, the mouse's position, waiting) asks
// no one; changing the screen follows the agent's command approval.

const point = z.tuple([z.number().int(), z.number().int()]);

const screenInput = z.object({
  action: z.enum(COMPUTER_ACTIONS),
  coordinate: point.optional(),
  start_coordinate: point.optional(),
  text: z.string().max(5000).optional(),
  scroll_direction: z.enum(["up", "down", "left", "right"]).optional(),
  scroll_amount: z.number().int().min(1).max(30).optional(),
  repeat: z.number().int().min(1).max(100).optional(),
  duration: z.number().min(0).max(300).optional(),
  region: z.tuple([z.number().int(), z.number().int(), z.number().int(), z.number().int()]).optional(),
});

/** The action in a few words, for the approval card and the run steps. */
function screenSummary(a: ScreenAction): string {
  const at = a.coordinate ? ` at (${a.coordinate[0]}, ${a.coordinate[1]})` : "";
  switch (a.action) {
    case "type": {
      const text = a.text ?? "";
      return `type "${text.length > 200 ? `${text.slice(0, 200)}…` : text}"`;
    }
    case "key":
    case "hold_key":
      return `${a.action} ${a.text ?? ""}`;
    case "left_click_drag":
      return `drag from (${a.start_coordinate?.join(", ")}) to (${a.coordinate?.join(", ")})`;
    case "scroll":
      return `scroll ${a.scroll_direction} ${a.scroll_amount}${at}`;
    default:
      return `${a.action}${at}${a.text ? ` with ${a.text}` : ""}`;
  }
}

const screenTool = define(
  onTheCloud({
    name: COMPUTER_TOOL,
    builtin: COMPUTER_TOOLSET,
    description: `Look at and control the screen of your cloud environment (${SCREEN.width}x${SCREEN.height}): screenshot, click, type, keys, scroll.`,
    effect: "K2",
    input: screenInput,
    async plan(ctx, input) {
      const problem = screenProblem(input);
      if (problem) throw new ToolInputError(problem);
      const preview = { title: "Use the screen of your cloud environment", body: screenSummary(input) };
      // The shot brings what is on the screen (a web page, an open email): it raises A for the next calls.
      const reads = [{ flag: "A" as const, source: "cloud environment screen" }];
      if (LOOK_ACTIONS.includes(input.action))
        return { effect: "K0", destination: { kind: "none" }, reads, preview };
      const verdict = judgeScreen(
        await approvalPolicyFor(
          ctx.deps,
          { workspaceId: ctx.workspaceId, agentId: ctx.agent.id, sectorId: null },
          CLOUD_SANDBOXED,
        ),
      );
      if (verdict.kind === "deny") throw new ToolInputError(deniedText(verdict));
      const { ask, ...fields } = planFields(verdict);
      return {
        ...fields,
        // Clicking and typing reach the machine's network (a form, a send button): it acts outside.
        destination: { kind: "external", allowed: true, target: "environment" },
        reads,
        // "Always allow" covers this agent's screen control as a whole (a click can't be pinned).
        rule: { key: "computer:screen", label: "Control the screen of the cloud environment" },
        preview,
        card: {
          scope: "environment:screen",
          title: "Use the screen of your cloud environment",
          params: {
            action: input.action,
            summary: screenSummary(input),
            ...(ask ? { commandPolicy: ask } : {}),
          },
        },
      };
    },
    async run(ctx, input) {
      // In an assignment, its autonomy decides whether changing the screen goes on its own or waits for a person.
      if (!LOOK_ACTIONS.includes(input.action)) {
        await gated(ctx, "computer", screenSummary(input));
        await onCloud(ctx);
      }
      // Read again at the moment it runs, after any approval: an action approved after the workspace turned the
      // screen off doesn't run.
      const [policy] = await ctx.deps.db
        .select({ cloudScreen: sandboxPolicies.cloudScreen })
        .from(sandboxPolicies)
        .where(eq(sandboxPolicies.workspaceId, ctx.workspaceId));
      if (!policy?.cloudScreen)
        throw new ToolInputError("Screen control is turned off in this workspace. Tell the person.");
      const out = await cloudScreen(ctx.deps, {
        workspaceId: ctx.workspaceId,
        agentId: ctx.agent.id,
        action: input,
        signal: ctx.signal,
      });
      await touch(ctx);
      return {
        content: out.text,
        ...(out.image ? { images: [{ mediaType: out.image.mediaType, data: out.image.data }] } : {}),
      };
    },
  }),
);

/**
 * The cloud tools for this agent: only without a runner lent, with the cloud chosen for it and a provider on this
 * installation; the screen only when the provider has one and the workspace turned it on.
 */
export async function cloudToolsFor(ctx: { deps: AppDeps; agent: AgentRow }): Promise<ToolDef<unknown>[]> {
  if (ctx.agent.environmentId || !ctx.deps.cloud) return [];
  const [state] = await ctx.deps.db
    .select({ cloud: agentEnvironments.cloud })
    .from(agentEnvironments)
    .where(eq(agentEnvironments.agentId, ctx.agent.id));
  if (!state?.cloud) return [];
  const [s] = await ctx.deps.db
    .select({ cloudScreen: sandboxPolicies.cloudScreen })
    .from(sandboxPolicies)
    .where(eq(sandboxPolicies.workspaceId, ctx.agent.workspaceId));
  return s?.cloudScreen && ctx.deps.cloud.hasScreen ? [...CLOUD_TOOLS, screenTool] : [...CLOUD_TOOLS];
}
