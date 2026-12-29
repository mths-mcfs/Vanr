import type { Usage } from "@vanr/core/usage";
import {
  addUsage,
  billedUsage,
  emptyUsage,
  IMAGE_MEDIA_TYPES,
  type ModelContent,
  ModelError,
  type ModelMessage,
  type ModelProvider,
  type ModelRequest,
} from "@vanr/engine/models/types";
import { advance, type FunnelEvent, stageGuidance } from "./funnel";
import { type CompiledPrefix, neutralize } from "./prompt-cache";
import type { DeskCall, DeskToolset } from "./tools";
import {
  type DeskHistoryEntry,
  type DeskInbound,
  type DeskInboundAttachment,
  type DeskTurnOutcome,
  type DeskTurnResult,
  type FunnelStage,
  MAX_DESK_ATTACHMENT_TEXT_CHARS,
  MAX_DESK_TURN_IMAGES,
  type RuntimeHandoffReason,
} from "./types";

export const DEFAULT_STEPS = 4;
export const MAX_STEPS = 6;
const DEFAULT_MAX_TOKENS = 1000;

export interface StepHold {
  settle(usage: Usage): Promise<void>;
  release(): Promise<void>;
}

export type ReserveStep = (req: ModelRequest, step: number) => Promise<StepHold | null>;

export interface DeskTurnInput {
  provider: ModelProvider;
  model: string;
  prefix: CompiledPrefix;
  tools: DeskToolset;
  history: readonly DeskHistoryEntry[];
  batch: readonly DeskInbound[];
  stage: FunnelStage;
  known?: Readonly<Record<string, string>>;
  reserve: ReserveStep;
  signal: AbortSignal;
  maxSteps?: number;
  maxTokens?: number;
  supportsVision?: boolean;
}

const label = (text: string) =>
  neutralize(text).replaceAll('"', "'").replaceAll("[", "⟦").replaceAll("]", "⟧").replace(/\s+/g, " ").trim();

function renderAttachment({ kind, name, status, extractedText, error }: DeskInboundAttachment): string[] {
  const title = [kind, name ?? ""].map(label).filter(Boolean).join(" ");
  if (status === "pending") return [`[attachment processing: ${title}]`];
  const reason = error ? label(error) : "";
  if (status === "failed" || status === "unsupported")
    return [`[attachment unavailable: ${title}${reason ? ` (${reason})` : ""}]`];
  const text = extractedText?.trim();
  if (status !== "ready" || !text) return [];
  const tag = kind === "audio" || kind === "voice" ? "audio_transcript" : "document_text";
  const safeName = name ? label(name) : "";
  const attribute = safeName ? ` name="${safeName}"` : "";
  const body = neutralize(text.slice(0, MAX_DESK_ATTACHMENT_TEXT_CHARS).replace(/[\uD800-\uDBFF]$/, ""));
  return [`<${tag}${attribute}>\n${body}\n</${tag}>`];
}

const renderInbound = (m: DeskInbound) =>
  [neutralize(m.text), ...(m.attachments ?? []).flatMap(renderAttachment)].join("\n");

function transcript(input: DeskTurnInput, imageNote: string): string {
  const history = input.history.map(
    (h) => `${h.from === "customer" ? "Customer" : "Support"}: ${neutralize(h.text)}`,
  );
  const known = Object.entries(input.known ?? {}).map(([k, v]) => `${k}: ${neutralize(v)}`);
  return [
    `<conversation>\n${history.join("\n") || "(no earlier messages)"}\n</conversation>`,
    `<customer_messages>\n${input.batch.map(renderInbound).join("\n")}\n</customer_messages>`,
    imageNote,
    known.length ? `<known_lead_fields>\n${known.join("\n")}\n</known_lead_fields>` : "",
    `Funnel stage: ${input.stage}. ${stageGuidance(input.stage)}`,
    "Reply to the new customer messages.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function openingMessage(input: DeskTurnInput, vision: boolean): ModelMessage {
  const images = input.batch
    .flatMap((m) => m.images ?? [])
    .filter((i) => IMAGE_MEDIA_TYPES.includes(i.mediaType) && i.data.trim().length > 0);
  const attached = vision ? images.slice(0, MAX_DESK_TURN_IMAGES) : [];
  const omitted = images.length - attached.length;
  let note = "";
  if (omitted)
    note = attached.length
      ? `[${omitted} more image(s) from the customer were omitted: only the first ${MAX_DESK_TURN_IMAGES} are attached]`
      : `[The customer attached ${omitted} image(s), but the active model does not support vision and cannot see them]`;
  return {
    role: "user",
    content: [
      { type: "text", text: transcript(input, note) },
      ...attached.map(({ mediaType, data }) => ({ type: "image" as const, mediaType, data })),
    ],
  };
}

const VISION_REJECTION_PATTERNS = [
  /(?:does\s+not|doesn't|cannot|can't)\s+(?:support|accept|handle|process|take)\s+(?:the\s+|an?\s+|any\s+)?(?:[\w-]+\s+){0,2}(?<![a-z0-9_-])(?:vision|images?|image_url|multi-?modal)(?![a-z0-9_-])/i,
  /(?<![a-z0-9_-])(?:vision|images?|image_url|multi-?modal)(?:[\s_-]+(?:input|content|support|modality|blocks?|parts?|uploads?))?(?:,\s*which\s+(?:is|are)\s+|[\s_-]+(?:(?:is|are)[\s_-]+)?)(?:not[\s_-]+(?:supported|allowed|accepted|valid)|unsupported|disabled|disallowed|rejected|only\s+supported\s+by)(?![a-z0-9_-])/i,
  /(?<![a-z0-9_-])(?:invalid|unsupported|corrupt(?:ed)?|malformed|unreadable|unprocessable|rejected|unknown\s+variant)(?:[\s_-]+(?:input|base64|content\s+type|modality(?:\s*:)?))?[\s_-]+(?:images?|image_url|vision|multi-?modal)(?![a-z0-9_-])/i,
  /(?<![a-z0-9_-])(?:could\s+not|unable\s+to|failed\s+to)\s+(?:process|decode|read|parse|load)\s+(?:the\s+|an?\s+)?images?(?![a-z0-9_-])/i,
  /(?<![a-z0-9_-])(?:not\s+a\s+(?:vision|multi-?modal)(?:\s+model)?|no\s+(?:vision|images?|multi-?modal)\s+(?:support|input|capabilit(?:y|ies))|without\s+vision(?:\s+support)?)(?![a-z0-9_-])/i,
];

function rejectsImages(err: unknown): boolean {
  if (!(err instanceof Error) || err.name === "AbortError") return false;
  if (err instanceof ModelError && ["auth", "rate_limit", "overloaded"].includes(err.code)) return false;
  const message = err.message.replace(/[`'"](vision|images?|image_url|multi-?modal)[`'"]/gi, "$1");
  return VISION_REJECTION_PATTERNS.some((pattern) => pattern.test(message));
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
  let maxSteps = Math.min(Math.max(1, input.maxSteps ?? DEFAULT_STEPS), MAX_STEPS);
  const messages: ModelMessage[] = [openingMessage(input, input.supportsVision !== false)];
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
    if (input.signal.aborted) {
      await hold.release();
      input.signal.throwIfAborted();
    }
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
      const sentImages = messages[0]?.content.some((c) => c.type === "image");
      if (steps > 1 || !sentImages || !rejectsImages(err)) throw err;
      messages[0] = openingMessage(input, false);
      maxSteps = Math.min(maxSteps + 1, MAX_STEPS);
      continue;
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
