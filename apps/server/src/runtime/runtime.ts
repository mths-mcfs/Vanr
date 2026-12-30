import type { ActiveRun, Message } from "@vanr/contract";
import type { ModelProvider } from "@vanr/engine/models/types";
import type { AgentRow } from "../agents";
import type { ChannelRow } from "../channels";
import type {
  AppDeps,
  CompleteInput,
  CompleteResult,
  ModelTurnInput,
  ModelTurnResult,
  RuntimePort,
  SectorCompleteInput,
} from "../context";
import type { QuestionRow } from "../control";
import type { MessageRow } from "../messages";
import { BackgroundWork } from "./background";
import { budgetCheck, channelBudgetCheck, notifyBudget, reserveCall, seesUsage } from "./budget";
import { complete, completeForSector, modelTurn, providerForSector, providerForWorkspace } from "./complete";
import { answerQuestion, awaitsApproval, resolveApproval, reviewCall, reviseApproval } from "./control-waits";
import { messageChanged, onPersonMessage, routeMessage, runFor, startRun, steer, steerNow } from "./dispatch";
import { executeRun } from "./executor";
import { agentActive, cleanupInterruptedRuns, ended } from "./finish";
import { classify, triageMessage } from "./intake";
import {
  ACK_REACTION,
  type Answer,
  ack,
  currentRows,
  type Live,
  type ProviderLookup,
  type ProviderUnavailable,
  RunCanceled,
  type RunEnd,
  type RunFence,
  type RunLimits,
  type RuntimeHost,
  type RuntimeOptions,
  requesterOf,
  stopInfo,
  type UnresolvedFinish,
} from "./state";
import { createSweeper, type StartBackgroundOptions, type Sweeper } from "./sweep";
import type { ApprovalOutcome, ApprovalRequest } from "./tools";

export {
  ACK_REACTION,
  type ProviderLookup,
  type ProviderUnavailable,
  type RunEnd,
  type RunFence,
  type RunLimits,
  type RuntimeOptions,
  requesterOf,
  routeMessage,
};

export class AgentRuntime implements RuntimePort {
  private readonly live = new Map<string, Live>();
  private readonly byKey = new Map<string, string>();
  private stopped = false;
  private readonly unfailed: { live: Live; messageIds: string[] }[] = [];
  private readonly unresolvedFinishes: UnresolvedFinish[] = [];
  private readonly approvalWaiters = new Map<string, (o: ApprovalOutcome) => void>();
  private readonly approvalRevisers = new Map<string, ApprovalRequest["revise"]>();
  private readonly questionWaiters = new Map<string, (a: Answer) => void>();
  private readonly background = new BackgroundWork();
  private readonly runEndListeners: ((end: RunEnd) => void)[] = [];
  private readonly fences = new Map<string, number>();
  private readonly admissions = new Map<string, Promise<void>>();
  private readonly steering = new Map<string, Set<{ row: MessageRow }>>();
  private readonly host: RuntimeHost;
  private readonly sweeper: Sweeper;

  constructor(
    private readonly getDeps: () => AppDeps,
    private readonly opts: RuntimeOptions,
  ) {
    const self = this;
    this.host = {
      get deps() {
        return self.getDeps();
      },
      get opts() {
        return self.opts;
      },
      live: this.live,
      byKey: this.byKey,
      unfailed: this.unfailed,
      unresolvedFinishes: this.unresolvedFinishes,
      approvalWaiters: this.approvalWaiters,
      approvalRevisers: this.approvalRevisers,
      questionWaiters: this.questionWaiters,
      runEndListeners: this.runEndListeners,
      fences: this.fences,
      steering: this.steering,
      get stopped() {
        return self.stopped;
      },
      track: (work, what) => this.track(work, what),
      admit: (key, work) => this.admit(key, work),
      seesUsage: (workspaceId, userId) => this.seesUsage(workspaceId, userId),
      complete: (input) => complete(this.host, input),
      answerQuestion: (questionId, answer, actorUserId, won) =>
        answerQuestion(this.host, questionId, answer, actorUserId, won),
      startRun: (input) => this.startRun(input),
      steer: (live, row, keep) => steer(this.host, live, row, keep),
      execute: (live) => executeRun(this.host, live),
      ended: (live) => this.ended(live),
      cancel: (runId, actorUserId, fence) => this.cancel(runId, actorUserId, fence),
      current: (rows) => this.current(rows),
      ack: (channelId, agentId, messageId, on, opts) => this.ack(channelId, agentId, messageId, on, opts),
      triage: (agent, row, channel) => this.triage(agent, row, channel),
      classify: (agent, row, channel) => this.classify(agent, row, channel),
      agentActive: (agentId) => this.agentActive(agentId),
      budgetCheck: (agent, rejected, priceBook) => this.budgetCheck(agent, rejected, priceBook),
      reserveCall: (req) => this.reserveCall(req),
    };
    this.sweeper = createSweeper(this.host);
  }

  cleanupInterruptedRuns(): Promise<void> {
    return cleanupInterruptedRuns(this.host);
  }

  startBackground(opts?: StartBackgroundOptions): Promise<void> {
    return this.sweeper.startBackground(opts);
  }

  async start(): Promise<void> {
    await this.cleanupInterruptedRuns();
    await this.startBackground();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.sweeper.stop();
    for (const l of this.live.values()) l.controller.abort(new RunCanceled());
    await this.settle();
  }

  async settle(): Promise<void> {
    do {
      await Promise.allSettled([...this.admissions.values()]);
      await Promise.allSettled([...this.live.values()].map((l) => l.done));
      await this.background.settle();
    } while (this.live.size > 0);
  }

  onRunEnd(listener: (end: RunEnd) => void): void {
    this.runEndListeners.push(listener);
  }

  wakeAt(at: Date): void {
    this.sweeper.wakeAt(at);
  }

  track(work: Promise<unknown>, what: string): void {
    this.background.track(work, what);
  }

  port(): RuntimePort {
    const bind = <K extends keyof RuntimePort>(k: K): RuntimePort[K] => {
      const method: unknown = this[k];
      if (typeof method !== "function") throw new Error(`runtime.${k} is not a method`);
      return method.bind(this);
    };
    return {
      track: bind("track"),
      settle: bind("settle"),
      complete: bind("complete"),
      modelTurn: bind("modelTurn"),
      completeForSector: bind("completeForSector"),
      runFor: bind("runFor"),
      activeRun: bind("activeRun"),
      activeRunCount: bind("activeRunCount"),
      activeRuns: bind("activeRuns"),
      liveRun: bind("liveRun"),
      liveInfo: bind("liveInfo"),
      draftRuns: bind("draftRuns"),
      cancel: bind("cancel"),
      dropFences: bind("dropFences"),
      onRunEnd: bind("onRunEnd"),
      onPersonMessage: bind("onPersonMessage"),
      messageChanged: bind("messageChanged"),
      steerNow: bind("steerNow"),
      providerForWorkspace: bind("providerForWorkspace"),
      providerForSector: bind("providerForSector"),
      isBusy: bind("isBusy"),
      busyAgents: bind("busyAgents"),
      awaitsApproval: bind("awaitsApproval"),
      resolveApproval: bind("resolveApproval"),
      reviseApproval: bind("reviseApproval"),
      answerQuestion: bind("answerQuestion"),
      wakeAt: bind("wakeAt"),
    };
  }

  complete(input: CompleteInput): Promise<CompleteResult> {
    return complete(this.host, input);
  }

  modelTurn(input: ModelTurnInput): Promise<ModelTurnResult> {
    return modelTurn(this.host, input);
  }

  completeForSector(input: SectorCompleteInput): Promise<CompleteResult> {
    return completeForSector(this.host, input);
  }

  providerForWorkspace(workspaceId: string): Promise<ModelProvider | ProviderUnavailable> {
    return providerForWorkspace(this.host, workspaceId);
  }

  providerForSector(
    workspaceId: string,
    sectorId: string,
    model: string | null,
    credentialIdOverride?: string | null,
    expectedWorkspacePrimaryId?: string | null,
  ): Promise<ModelProvider | { error: string }> {
    return providerForSector(
      this.host,
      workspaceId,
      sectorId,
      model,
      credentialIdOverride,
      expectedWorkspacePrimaryId,
    );
  }

  isBusy(agentId: string): boolean {
    for (const l of this.live.values()) if (l.agent.id === agentId) return true;
    return false;
  }

  busyAgents(): Set<string> {
    return new Set([...this.live.values()].map((l) => l.agent.id));
  }

  activeRuns(filter: { workspaceId: string; channelId?: string }): ActiveRun[] {
    return [...this.live.values()]
      .filter(
        (l) =>
          l.workspaceId === filter.workspaceId && (!filter.channelId || l.channel.id === filter.channelId),
      )
      .map((l) => ({
        runId: l.runId,
        status: l.status,
        agentId: l.agent.id,
        channelId: l.channel.id,
        threadId: l.threadId,
        startedAt: l.startedAt.toISOString(),
        lastPingAt: l.lastPingAt.toISOString(),
        sourceMessageId: l.trigger.id,
        initiatedBy: requesterOf(l.trigger),
        browser: l.browser,
      }));
  }

  liveRun(runId: string): { workspaceId: string; channelId: string } | null {
    const l = this.live.get(runId);
    return l ? { workspaceId: l.workspaceId, channelId: l.channel.id } : null;
  }

  liveInfo(runId: string): { initiatedBy: string | null; ownerUserId: string } | null {
    const l = this.live.get(runId);
    return l ? stopInfo(l) : null;
  }

  draftRuns(
    workspaceId: string,
    agentId: string,
  ): { runId: string; draftFor: string; ownerUserId: string }[] {
    return [...this.live.values()].flatMap((l) =>
      l.workspaceId === workspaceId && l.agent.id === agentId && l.draftFor
        ? [{ runId: l.runId, draftFor: l.draftFor, ownerUserId: stopInfo(l).ownerUserId }]
        : [],
    );
  }

  awaitsApproval(approvalId: string): boolean {
    return awaitsApproval(this.host, approvalId);
  }

  resolveApproval(approvalId: string, outcome: ApprovalOutcome): boolean {
    return resolveApproval(this.host, approvalId, outcome);
  }

  reviseApproval(
    approvalId: string,
    edits: Record<string, unknown>,
  ): Promise<Awaited<ReturnType<ApprovalRequest["revise"]>> | null> {
    return reviseApproval(this.host, approvalId, edits);
  }

  answerQuestion(
    questionId: string,
    answer: string,
    actorUserId: string,
    won?: () => void,
  ): Promise<QuestionRow | "not_asked" | null> {
    return answerQuestion(this.host, questionId, answer, actorUserId, won);
  }

  activeRun(agentId: string, channelId: string, threadId: string | null): string | null {
    return this.byKey.get(`${agentId}:${channelId}:${threadId ?? "-"}`) ?? null;
  }

  activeRunCount(): number {
    return this.live.size;
  }

  dropFences(match: { key: string } | { prefix: string }): void {
    if ("key" in match) {
      this.fences.delete(match.key);
      return;
    }
    for (const key of [...this.fences.keys()]) if (key.startsWith(match.prefix)) this.fences.delete(key);
  }

  cancel(runId: string, actorUserId: string | null, fence?: RunFence): boolean {
    const l = this.live.get(runId);
    if (!l) return false;
    if (fence && (l.fence?.key !== fence.key || l.fence.token !== fence.token)) return false;
    l.canceledBy = actorUserId;
    l.controller.abort(new RunCanceled());
    return true;
  }

  onPersonMessage(input: {
    workspaceId: string;
    channel: ChannelRow;
    message: Message;
    delivery?: "now" | "queue";
  }): Promise<void> {
    return onPersonMessage(this.host, input);
  }

  private admit<T>(key: string, work: () => Promise<T>): Promise<T> {
    const turn = (this.admissions.get(key) ?? Promise.resolve()).then(work);
    const tail = turn.then(
      () => {},
      () => {},
    );
    this.admissions.set(key, tail);
    void tail.then(() => {
      if (this.admissions.get(key) === tail) this.admissions.delete(key);
    });
    return turn;
  }

  runFor(
    input: Parameters<RuntimePort["runFor"]>[0] & { deadlineAt?: Date | number },
  ): ReturnType<RuntimePort["runFor"]> {
    return runFor(this.host, input);
  }

  reviewCall(input: Parameters<typeof reviewCall>[1]): ReturnType<typeof reviewCall> {
    return reviewCall(this.host, input);
  }

  messageChanged(row: MessageRow): void {
    messageChanged(this.host, row);
  }

  steerNow(messageId: string): Promise<boolean> {
    return steerNow(this.host, messageId);
  }

  private ended(live: Live): Promise<void> {
    return ended(this.host, live);
  }

  private notifyBudget(
    agent: AgentRow,
    kind: "warning" | "exhausted",
    spent: number,
    budget: number,
  ): Promise<void> {
    return notifyBudget(this.host, agent, kind, spent, budget);
  }

  private channelBudgetCheck(channelId: string, requesterId: string | null, rejected = false): Promise<void> {
    return channelBudgetCheck(this.host, channelId, requesterId, rejected);
  }

  private seesUsage(workspaceId: string, userId: string): Promise<boolean> {
    return seesUsage(this.host, workspaceId, userId);
  }

  private startRun(input: Parameters<typeof startRun>[1]): Promise<string> {
    return startRun(this.host, input);
  }

  private current(rows: readonly MessageRow[]): Promise<MessageRow[]> {
    return currentRows(this.host.deps, rows);
  }

  private ack(
    channelId: string,
    agentId: string,
    messageId: string,
    on: boolean,
    opts?: { throwOnDeleteError?: boolean },
  ): Promise<void> {
    return ack(this.host, channelId, agentId, messageId, on, opts);
  }

  private triage(agent: AgentRow, row: MessageRow, channel: ChannelRow): Promise<"reply" | "skip" | "drop"> {
    return triageMessage(this.host, agent, row, channel);
  }

  private classify(agent: AgentRow, row: MessageRow, channel: ChannelRow): Promise<boolean> {
    return classify(this.host, agent, row, channel);
  }

  private agentActive(agentId: string): Promise<boolean> {
    return agentActive(this.host, agentId);
  }

  private budgetCheck(
    agent: AgentRow,
    rejected = false,
    priceBook?: Parameters<typeof budgetCheck>[3],
  ): ReturnType<typeof budgetCheck> {
    return budgetCheck(this.host, agent, rejected, priceBook);
  }

  private reserveCall(req: Parameters<typeof reserveCall>[1]): ReturnType<typeof reserveCall> {
    return reserveCall(this.host, req);
  }

  tick(): Promise<number> {
    return this.sweeper.tick();
  }
}
