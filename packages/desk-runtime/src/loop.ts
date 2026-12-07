// One desk turn: the model answers a batch of customer messages, calling at most a few lookups on the
// way, and the turn ends in a structured outcome. Each model call is reserved against the caller's
// budget before it is sent and settled with what it cost.
import {
  addUsage,
  billedUsage,
  emptyUsage,
  type ModelContent,
  type ModelMessage,
  type ModelProvider,
  type ModelRequest,
  type Usage,
} from "@vanr/engine/models/types";
import { advance, type FunnelEvent, stageGuidance } from "./funnel";
import { type CompiledPrefix, neutralize } from "./prompt-cache";
import type { DeskCall, DeskToolset } from "./tools";
import type {
  DeskHistoryEntry,
  DeskInbound,
  DeskTurnOutcome,
  DeskTurnResult,
  FunnelStage,
  RuntimeHandoffReason,
} from "./types";

export const DEFAULT_STEPS = 4;
export const MAX_STEPS = 6;
const DEFAULT_MAX_TOKENS = 1000;

/** A reservation for one model call: settled with its usage, or released when nothing was billed. */
export interface StepHold {
  settle(usage: Usage): Promise<void>;
  release(): Promise<void>;
}

/** Reserves the next call; null when the budget refuses it. */
export type ReserveStep = (req: ModelRequest, step: number) => Promise<StepHold | null>;

export interface DeskTurnInput {
  provider: ModelProvider;
  model: string;
  prefix: CompiledPrefix;
  tools: DeskToolset;
  history: readonly DeskHistoryEntry[];
  batch: readonly DeskInbound[];
  stage: FunnelStage;
  /** Lead fields saved in earlier turns. */
  known?: Readonly<Record<string, string>>;
  reserve: ReserveStep;
  signal: AbortSignal;
  /** Model calls allowed in this turn, at most `MAX_STEPS`. */
  maxSteps?: number;
  maxTokens?: number;
}

function transcript(input: DeskTurnInput): string {
  const history = input.history.map(
    (h) => `${h.from === "customer" ? "Customer" : "Support"}: ${neutralize(h.text)}`,
  );
  const known = Object.entries(input.known ?? {}).map(([k, v]) => `${k}: ${neutralize(v)}`);
  return [
    `<conversation>\n${history.join("\n") || "(no earlier messages)"}\n</conversation>`,
    `<customer_messages>\n${input.batch.map((m) => neutralize(m.text)).join("\n")}\n</customer_messages>`,
    known.length ? `<known_lead_fields>\n${known.join("\n")}\n</known_lead_fields>` : "",
    `Funnel stage: ${input.stage}. ${stageGuidance(input.stage)}`,
    "Reply to the new customer messages.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

async function complete(provider: ModelProvider, req: ModelRequest) {
  for await (const event of provider.stream(req)) if (event.type === "turn") return event;
  throw new Error("The model stream ended without a turn");
}

const textOf = (content: readonly ModelContent[]) =>
  content
    .flatMap((c) => (c.type === "text" ? [c.text] : []))
    .join("")
    .trim();

const runtimeHandoff = (
  reason: RuntimeHandoffReason,
  summary: string,
  text: string | null,
): DeskTurnOutcome => ({
  kind: "handoff",
  reason,
  summary,
  text,
});

type Terminal = Extract<DeskCall, { tool: "handoff_human" | "trigger_sector_process" }>;

function outcomeOf(call: Terminal, text: string | null): DeskTurnOutcome {
  if (call.tool === "trigger_sector_process")
    return {
      kind: "triggered_process",
      process: call.process,
      summary: call.summary,
      fields: call.fields,
      text,
    };
  if (call.reason === "knowledge_gap")
    return { kind: "gap", question: call.question ?? call.summary, summary: call.summary, text };
  return { kind: "handoff", reason: call.reason, summary: call.summary, text };
}

const EVENT_OF: Record<DeskTurnOutcome["kind"], FunnelEvent> = {
  replied: "reply",
  handoff: "handoff",
  gap: "handoff",
  triggered_process: "process",
};

export async function runDeskTurn(input: DeskTurnInput): Promise<DeskTurnResult> {
  const maxSteps = Math.min(Math.max(1, input.maxSteps ?? DEFAULT_STEPS), MAX_STEPS);
  const messages: ModelMessage[] = [{ role: "user", content: [{ type: "text", text: transcript(input) }] }];
  const leadFields: Record<string, string> = {};
  let stage = input.stage;
  let usage = emptyUsage();
  let steps = 0;
  const finish = (outcome: DeskTurnOutcome): DeskTurnResult => ({
    outcome,
    leadFields,
    stage: advance(stage, EVENT_OF[outcome.kind]),
    steps,
    usage,
  });

  while (steps < maxSteps) {
    input.signal.throwIfAborted();
    const req: ModelRequest = {
      model: input.model,
      system: input.prefix.system,
      messages: [...messages],
      tools: input.tools.specs,
      maxTokens: input.maxTokens ?? DEFAULT_MAX_TOKENS,
      signal: input.signal,
      cacheTtl: input.prefix.cacheTtl,
    };
    const hold = await input.reserve(req, steps);
    if (!hold)
      return finish(runtimeHandoff("budget", "The channel's budget refused the next model call.", null));
    steps++;
    let turn: Awaited<ReturnType<typeof complete>>;
    try {
      turn = await complete(input.provider, req);
    } catch (err) {
      const billed = billedUsage(err);
      if (billed) {
        usage = addUsage(usage, billed);
        await hold.settle(billed);
      } else await hold.release();
      throw err;
    }
    await hold.settle(turn.usage);
    usage = addUsage(usage, turn.usage);
    messages.push({ role: "assistant", content: turn.content, raw: turn.raw });

    const text = textOf(turn.content) || null;
    if (turn.stop === "refusal")
      return finish(runtimeHandoff("refusal", "The model declined to answer.", text));
    const calls = turn.content.flatMap((c) =>
      c.type === "tool_use" ? [{ id: c.id, call: input.tools.parse(c.name, c.input) }] : [],
    );
    if (!calls.length)
      return finish(
        text
          ? { kind: "replied", text }
          : runtimeHandoff("empty_reply", "The model ended without a reply.", null),
      );

    for (const { call } of calls)
      if (call.tool === "save_lead_field") {
        leadFields[call.field] = call.value;
        stage = advance(stage, "lead_field");
      }
    // A request for a person wins over a process started in the same turn, whatever the call order.
    const parsed = calls.map((c) => c.call);
    const terminal =
      parsed.find((c): c is Terminal => c.tool === "handoff_human") ??
      parsed.find((c): c is Terminal => c.tool === "trigger_sector_process");
    if (terminal) return finish(outcomeOf(terminal, text));

    const results: ModelContent[] = [];
    for (const { id, call } of calls) {
      if (call.tool === null) {
        results.push({ type: "tool_result", toolUseId: id, content: call.error, isError: true });
      } else if (call.tool === "save_lead_field") {
        results.push({ type: "tool_result", toolUseId: id, content: "Saved.", isError: false });
      } else if (call.tool === "catalog_search" || call.tool === "calendar_check") {
        const result = await input.tools.lookup(call, input.signal);
        if (!result.isError) stage = advance(stage, call.tool === "catalog_search" ? "catalog" : "calendar");
        results.push({ type: "tool_result", toolUseId: id, ...result });
      }
    }
    messages.push({ role: "user", content: results });
  }
  return finish(
    runtimeHandoff("max_steps", `The turn used all ${maxSteps} model calls without a reply.`, null),
  );
}
