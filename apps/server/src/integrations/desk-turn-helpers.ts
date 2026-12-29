import type * as T from "@vanr/contract";
import { costUsd, type PriceBook, utf8Bytes } from "@vanr/core/usage";
import type { DebounceClock } from "@vanr/desk-runtime";
import { PRICES } from "@vanr/engine/models/prices";
import type { ModelRequest } from "@vanr/engine/models/types";

export const DESK_ESTIMATE_BYTES_PER_TOKEN = 3;
export const DESK_CACHE_WRITE_FACTOR = 1.5;
export const IMAGE_PROMPT_BYTES = 5000;

export type DeskFenceReason =
  | "bridge_deleted"
  | "bridge_paused"
  | "bridge_config_changed"
  | "sector_paused"
  | "conversation_deleted"
  | "auto_reply_disabled"
  | "turn_canceled"
  | "superseded";

export type DeskSaved =
  | { kind: "saved"; messageId: string | null; eventIds: string[] }
  | { kind: "fenced"; reason: DeskFenceReason }
  | { kind: "duplicate" };

export interface DeskOutboundTarget {
  sectorName: string;
  target: string;
  isGroup: boolean;
}

export const unrefClock: DebounceClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    (t as { unref?: () => void }).unref?.();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export function withSignature(text: string, persona: T.DeskOutboundPersona | null): string {
  const sig = persona?.signature?.trim();
  return sig ? `${text}\n\n${sig}` : text;
}

export function faqEntries(text: string): { question: string; answer: string }[] {
  const out: { question: string; answer: string }[] = [];
  for (const part of text.split(/^## /m)) {
    const nl = part.indexOf("\n");
    const question = (nl < 0 ? part : part.slice(0, nl)).trim();
    const answer = nl < 0 ? "" : part.slice(nl + 1).trim();
    if (question && answer) out.push({ question, answer });
  }
  return out;
}

export function personaText(p: T.DeskOutboundPersona | null): string {
  if (!p) return "";
  return [`Reply as ${p.name}.`, p.tone ? `Tone: ${p.tone}.` : ""].filter(Boolean).join(" ");
}

export function deskStepEstimateUsd(
  req: {
    model: string;
    promptBytes: number;
    maxTokens: number;
    at: Date;
  },
  book: PriceBook = PRICES,
): number {
  const baseTokens = Math.max(0, Math.ceil(req.promptBytes / DESK_ESTIMATE_BYTES_PER_TOKEN));
  const promptOnly = costUsd(book, {
    model: req.model,
    at: req.at,
    usage: {
      inputTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: baseTokens,
      cacheWrite1hTokens: baseTokens,
      outputTokens: 0,
      inferenceGeo: "us",
    },
  });
  const totalBase = costUsd(book, {
    model: req.model,
    at: req.at,
    usage: {
      inputTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: baseTokens,
      cacheWrite1hTokens: baseTokens,
      outputTokens: req.maxTokens,
      inferenceGeo: "us",
    },
  });
  return promptOnly * DESK_CACHE_WRITE_FACTOR + (totalBase - promptOnly);
}

export function requestBytes(req: Pick<ModelRequest, "system" | "messages" | "tools">): number {
  let imageCount = 0;
  const messages = req.messages.map((msg) => ({
    ...msg,
    content: msg.content.map((block) => {
      if (block.type === "image") {
        imageCount++;
        const { data: _, ...rest } = block;
        return rest;
      }
      if (block.type === "tool_result" && block.images?.length) {
        imageCount += block.images.length;
        const { images: _, ...rest } = block;
        return rest;
      }
      return block;
    }),
  }));
  return (
    utf8Bytes(req.system) +
    utf8Bytes(JSON.stringify(messages)) +
    imageCount * IMAGE_PROMPT_BYTES +
    utf8Bytes(JSON.stringify(req.tools))
  );
}

export interface DeskCancelStamp {
  cancelGen: number;
  bridgeCancelGen: number;
}

export class DeskCancelTracker {
  private readonly convGen = new Map<string, number>();
  private readonly bridgeGen = new Map<string, number>();

  stamp(bridgeId: string, convKey: string): DeskCancelStamp {
    return {
      cancelGen: this.convGen.get(convKey) ?? 0,
      bridgeCancelGen: this.bridgeGen.get(bridgeId) ?? 0,
    };
  }

  cancelConversation(convKey: string): void {
    this.convGen.set(convKey, (this.convGen.get(convKey) ?? 0) + 1);
  }

  cancelBridge(bridgeId: string): void {
    this.bridgeGen.set(bridgeId, (this.bridgeGen.get(bridgeId) ?? 0) + 1);
  }

  isFresh(bridgeId: string, convKey: string, stamp: DeskCancelStamp): boolean {
    const minConv = this.convGen.get(convKey) ?? 0;
    const minBridge = this.bridgeGen.get(bridgeId) ?? 0;
    return stamp.cancelGen >= minConv && stamp.bridgeCancelGen >= minBridge;
  }

  filterFresh<T extends DeskCancelStamp>(bridgeId: string, convKey: string, items: readonly T[]): T[] {
    return items.filter((item) => this.isFresh(bridgeId, convKey, item));
  }
}
