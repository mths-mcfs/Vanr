import { z } from "zod";
import {
  BindingResolutionError,
  type BindingScope,
  nonEmptyText,
  resolveTextBinding,
  textOrBinding,
  type ValueBinding,
  valueBindingSchema,
} from "./process-bindings.ts";

export const BROWSER_TASK_ACTIONS = [
  "read",
  "click",
  "fill",
  "select",
  "check",
  "press",
  "scroll",
  "wait",
  "screenshot",
  "upload",
  "navigate",
] as const;

export type BrowserTaskAction = (typeof BROWSER_TASK_ACTIONS)[number];

export const BROWSER_URL_MAX = 4000;
export const BROWSER_SELECTOR_MAX = 2000;
export const BROWSER_TEXT_MAX = 20_000;
export const BROWSER_KEY_MAX = 40;
export const BROWSER_INSTRUCTIONS_MAX = 4000;
export const BROWSER_TASK_MAX_TIMEOUT_MS = 600_000;

const SELECTOR_REQUIRED_ACTIONS = new Set<BrowserTaskAction>(["click", "fill", "select", "check", "upload"]);
const TEXT_REQUIRED_ACTIONS = new Set<BrowserTaskAction>(["fill", "select", "upload"]);

const refId = z.string().min(1).max(64);
const browserTimeoutMs = z.number().int().min(1).max(BROWSER_TASK_MAX_TIMEOUT_MS);

export function isHttpUrl(raw: string): boolean {
  if (raw.includes("\0") || raw.trim() !== raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

const httpUrlText = z.string().min(1).max(BROWSER_URL_MAX).refine(isHttpUrl, "Expected an http or https URL");

const httpUrlOrBinding = z.union([
  httpUrlText,
  valueBindingSchema.superRefine((binding, ctx) => {
    if (!Object.hasOwn(binding, "default") || binding.default === undefined) return;
    if (
      typeof binding.default !== "string" ||
      binding.default.length > BROWSER_URL_MAX ||
      !isHttpUrl(binding.default)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Expected an http or https URL default",
        path: ["default"],
      });
    }
  }),
]);

const browserTaskBase = {
  profileId: refId,
  action: z.enum(BROWSER_TASK_ACTIONS),
  headed: z.boolean().optional(),
  timeoutMs: browserTimeoutMs.optional(),
  submits: z.boolean().optional(),
  irreversible: z.boolean().optional(),
};

function refineBrowserActionFields(
  config: { action: BrowserTaskAction; selector?: unknown; text?: unknown; key?: unknown },
  ctx: z.RefinementCtx,
) {
  if (SELECTOR_REQUIRED_ACTIONS.has(config.action) && config.selector === undefined) {
    ctx.addIssue({
      code: "custom",
      message: `Browser action "${config.action}" requires selector`,
      path: ["selector"],
    });
  }
  if (TEXT_REQUIRED_ACTIONS.has(config.action) && config.text === undefined) {
    ctx.addIssue({
      code: "custom",
      message:
        config.action === "upload"
          ? 'Browser action "upload" requires a file path in text'
          : `Browser action "${config.action}" requires text`,
      path: ["text"],
    });
  }
  if (config.action === "press" && config.key === undefined) {
    ctx.addIssue({
      code: "custom",
      message: 'Browser action "press" requires key',
      path: ["key"],
    });
  }
}

export const browserTaskConfigV2Schema = z
  .strictObject({
    ...browserTaskBase,
    url: httpUrlOrBinding,
    selector: textOrBinding(BROWSER_SELECTOR_MAX).optional(),
    text: textOrBinding(BROWSER_TEXT_MAX).optional(),
    key: textOrBinding(BROWSER_KEY_MAX).optional(),
    instructions: textOrBinding(BROWSER_INSTRUCTIONS_MAX).optional(),
  })
  .superRefine(refineBrowserActionFields);

export type BrowserTaskConfig = z.infer<typeof browserTaskConfigV2Schema>;

export const browserTaskConfigV1Schema: z.ZodType<BrowserTaskConfig> = z
  .strictObject({
    ...browserTaskBase,
    url: httpUrlText,
    selector: nonEmptyText(BROWSER_SELECTOR_MAX).optional(),
    text: nonEmptyText(BROWSER_TEXT_MAX).optional(),
    key: nonEmptyText(BROWSER_KEY_MAX).optional(),
    instructions: nonEmptyText(BROWSER_INSTRUCTIONS_MAX).optional(),
  })
  .superRefine(refineBrowserActionFields);

export interface ResolvedBrowserTaskConfig {
  profileId: string;
  action: BrowserTaskAction;
  url: string;
  headed?: boolean;
  selector?: string;
  text?: string;
  key?: string;
  timeoutMs?: number;
  instructions?: string;
  submits?: boolean;
  irreversible?: boolean;
}

export function resolveBrowserTaskConfig(
  config: BrowserTaskConfig,
  scope: BindingScope,
  allowBindings: boolean,
): ResolvedBrowserTaskConfig {
  const resolveField = (
    field: "url" | "selector" | "text" | "key" | "instructions",
    value: string | ValueBinding,
    max: number,
  ): string => {
    const path: (string | number)[] = ["config", field];
    const resolved = allowBindings
      ? resolveTextBinding(value, scope, path, max)
      : typeof value === "string"
        ? value
        : (() => {
            throw new BindingResolutionError(
              "invalid_binding",
              `browser_task.${field} bindings require process spec version 2`,
              path,
            );
          })();
    if (resolved.includes("\0")) {
      throw new BindingResolutionError(
        "invalid_binding",
        `browser_task.${field} resolved to text containing a NUL byte`,
        path,
      );
    }
    return resolved;
  };

  const url = resolveField("url", config.url, BROWSER_URL_MAX);
  if (!isHttpUrl(url)) {
    throw new BindingResolutionError(
      "invalid_binding",
      "browser_task.url must resolve to an http or https URL",
      ["config", "url"],
    );
  }
  const selector =
    config.selector === undefined
      ? undefined
      : resolveField("selector", config.selector, BROWSER_SELECTOR_MAX);
  const text = config.text === undefined ? undefined : resolveField("text", config.text, BROWSER_TEXT_MAX);
  const key = config.key === undefined ? undefined : resolveField("key", config.key, BROWSER_KEY_MAX);
  const instructions =
    config.instructions === undefined
      ? undefined
      : resolveField("instructions", config.instructions, BROWSER_INSTRUCTIONS_MAX);

  return {
    profileId: config.profileId,
    action: config.action,
    url,
    ...(config.headed !== undefined ? { headed: config.headed } : {}),
    ...(selector !== undefined ? { selector } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(key !== undefined ? { key } : {}),
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
    ...(instructions !== undefined ? { instructions } : {}),
    ...(config.submits !== undefined ? { submits: config.submits } : {}),
    ...(config.irreversible !== undefined ? { irreversible: config.irreversible } : {}),
  };
}
