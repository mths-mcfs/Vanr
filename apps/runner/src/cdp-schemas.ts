import { z } from "zod";

const modifiers = z.number().int().min(0).max(15).optional();

export const inputEvent = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("mouse"),
    action: z.enum(["move", "down", "up"]),
    x: z.number(),
    y: z.number(),
    button: z.enum(["left", "right", "middle"]).optional(),
    buttons: z.number().int().min(0).max(7).optional(),
    clickCount: z.number().int().min(1).max(3).optional(),
    modifiers,
  }),
  z.object({
    type: z.literal("wheel"),
    x: z.number(),
    y: z.number(),
    dx: z.number().default(0),
    dy: z.number(),
    modifiers,
  }),
  z.object({
    type: z.literal("key"),
    action: z.enum(["down", "up"]),
    key: z.string().max(40),
    code: z.string().max(40).optional(),
    text: z.string().max(4).optional(),
    modifiers,
  }),
  z.object({
    type: z.literal("touch"),
    action: z.enum(["start", "move", "end", "cancel"]),
    points: z
      .array(z.object({ x: z.number(), y: z.number(), id: z.number().int().min(0).max(31).optional() }))
      .max(5)
      .default([]),
    modifiers,
  }),
  z.object({
    type: z.literal("dialog"),
    id: z.string().min(1).max(64),
    accept: z.boolean(),
    promptText: z.string().max(2000).optional(),
  }),
  z.object({ type: z.literal("text"), text: z.string().max(2000) }),
  z.object({ type: z.literal("navigate"), url: z.string().max(4000) }),
]);

const targetInfo = z.object({ targetId: z.string(), type: z.string(), url: z.string(), title: z.string() });
const maybeString = z.string().optional().catch(undefined);

export const CDP_EVENTS = {
  "Fetch.requestPaused": z.object({
    requestId: z.string(),
    request: z.object({ url: z.string() }),
    frameId: z.string().optional(),
  }),
  "Page.javascriptDialogOpening": z.object({
    type: maybeString,
    url: maybeString,
    message: maybeString,
    defaultPrompt: maybeString,
  }),
  "Target.attachedToTarget": z.object({
    sessionId: z.string(),
    targetInfo,
    waitingForDebugger: z.boolean().optional().catch(undefined),
  }),
  "Target.detachedFromTarget": z.object({ sessionId: z.string() }),
  "Target.targetDestroyed": z.object({ targetId: z.string() }),
  "Target.targetInfoChanged": z.object({ targetInfo: targetInfo.omit({ type: true }) }),
  "Page.frameNavigated": z.object({ frame: z.object({ id: z.string(), parentId: z.string().optional() }) }),
  "Page.screencastFrame": z.object({
    sessionId: z.number(),
    data: z.string(),
    metadata: z.object({ deviceWidth: z.number(), deviceHeight: z.number() }),
  }),
} as const;
