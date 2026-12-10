// Process spec: the canonical, versioned description of a process (how the work is done), shared by the
// server's durable motor and the web editor. A process is a directed acyclic graph of steps with a single
// entry. Each step declares what it reads (its context slice), which model profile runs it, its budget and
// timeout caps, and optionally where it sits on the canvas (`ui`).
//
// The editor shows the same spec three ways: a document outline, a flow graph and a code stub. Each view
// carries the whole step, so going spec -> view -> spec gives back the same spec, positions included.
//
// Pure: depends only on zod, so the server and the browser import it.
import { z } from "zod";

export const PROCESS_SPEC_VERSION = 1;

export const STEP_KINDS = [
  "deterministic_code",
  "query_base",
  "agent_task",
  "fan_out",
  "business_ci",
  "debate_check",
  "wait_duration",
  "wait_event",
  "wait_decision",
  "connector_action",
  "mutate_workspace",
] as const;
export type StepKind = (typeof STEP_KINDS)[number];

/** Read-only sector lookup tools an ephemeral worker (`agent_task` or `fan_out`) may opt into. */
export const SECTOR_WORKER_TOOLS = [
  "search_wiki",
  "read_wiki_page",
  "query_base",
  "search_precedents",
  "use_skill",
  "connector_read",
] as const;
export type SectorWorkerTool = (typeof SECTOR_WORKER_TOOLS)[number];

const MAX_STEPS = 200;
const MAX_EDGES = 1000;
const DAY_MS = 24 * 3600_000;
const MAX_WAIT_MS = 90 * DAY_MS;

const stepId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const refId = z.string().min(1).max(64);
const eventName = z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
const MAX_JSON_DEPTH = 32;
const MAX_PAYLOAD_JSON_CHARS = 256 * 1024;

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type Copied = { copy: JsonValue; height: number; size: number; lines: number };
type MatchFieldValue = string | number | boolean;

const hasEnumerableSymbol = (value: object) =>
  Object.getOwnPropertySymbols(value).some((sym) => Object.prototype.propertyIsEnumerable.call(value, sym));

function defineOwn<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

const matchFields = z.unknown().transform((value, ctx): Record<string, MatchFieldValue> => {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const proto = Object.getPrototypeOf(value);
    if ((proto === Object.prototype || proto === null) && !hasEnumerableSymbol(value)) {
      const keys = Object.keys(value);
      if (keys.every((key) => key.length >= 1 && key.length <= 64)) {
        const fields: Record<string, MatchFieldValue> = {};
        let ok = true;
        for (const key of keys) {
          const entry = (value as Record<string, unknown>)[key];
          if (
            typeof entry === "boolean" ||
            (typeof entry === "number" && Number.isFinite(entry)) ||
            (typeof entry === "string" && entry.length <= 500)
          ) {
            defineOwn(fields, key, entry);
          } else {
            ok = false;
            break;
          }
        }
        if (ok) return fields;
      }
    }
  }
  ctx.addIssue({
    code: "custom",
    message:
      "Expected a plain filter object with keys of 1 to 64 characters and string, number or boolean values",
  });
  return z.NEVER;
});

/**
 * A fresh copy of plain JSON data: finite numbers, dense arrays and plain objects, no cycle, no enumerable
 * symbol keys, each object at most `MAX_JSON_DEPTH` levels below `depth`, and expanded 2-space JSON within
 * `MAX_PAYLOAD_JSON_CHARS`. Anything else gives `undefined`. An object reached twice is copied once and the
 * copy is shared, with its height and expanded JSON size checked in O(1) where each reference sits. Fields
 * are copied as own data properties, so a `"__proto__"` key stays a field.
 */
function copyJson(
  value: unknown,
  depth: number,
  active: Set<object>,
  done: Map<object, Copied>,
): Copied | undefined {
  if (value === null) return { copy: null, height: 0, size: 4, lines: 1 };
  if (typeof value === "boolean") return { copy: value, height: 0, size: value ? 4 : 5, lines: 1 };
  if (typeof value === "string") {
    const size = JSON.stringify(value).length;
    return size <= MAX_PAYLOAD_JSON_CHARS ? { copy: value, height: 0, size, lines: 1 } : undefined;
  }
  if (typeof value === "number")
    return Number.isFinite(value)
      ? { copy: value, height: 0, size: String(value).length, lines: 1 }
      : undefined;
  if (typeof value !== "object" || active.has(value)) return undefined;
  const known = done.get(value);
  if (known) return depth + known.height <= MAX_JSON_DEPTH ? known : undefined;
  const proto = Object.getPrototypeOf(value);
  if (
    depth >= MAX_JSON_DEPTH ||
    (!Array.isArray(value) && proto !== Object.prototype && proto !== null) ||
    hasEnumerableSymbol(value)
  )
    return undefined;
  active.add(value);
  let height = 0;
  let size = 2;
  let lines = 1;
  let copy: JsonValue;
  if (Array.isArray(value)) {
    const items: JsonValue[] = [];
    if (value.length > 0) {
      size = 3;
      lines = 2;
    }
    for (let i = 0; i < value.length; i++) {
      const child = Object.hasOwn(value, i) ? copyJson(value[i], depth + 1, active, done) : undefined;
      if (child === undefined) return undefined;
      items.push(child.copy);
      height = Math.max(height, child.height);
      lines += child.lines;
      size += 2 * child.lines + child.size + 1 + (i > 0 ? 1 : 0);
      if (size > MAX_PAYLOAD_JSON_CHARS) return undefined;
    }
    copy = items;
  } else {
    const keys = Object.keys(value);
    if (depth === -1 && keys.some((key) => key.length < 1 || key.length > 64)) return undefined;
    const fields: { [key: string]: JsonValue } = {};
    if (keys.length > 0) {
      size = 3;
      lines = 2;
    }
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i] as string;
      const child = copyJson((value as Record<string, unknown>)[key], depth + 1, active, done);
      if (child === undefined) return undefined;
      defineOwn(fields, key, child.copy);
      height = Math.max(height, child.height);
      lines += child.lines;
      size += 2 * child.lines + JSON.stringify(key).length + 2 + child.size + 1 + (i > 0 ? 1 : 0);
      if (size > MAX_PAYLOAD_JSON_CHARS) return undefined;
    }
    copy = fields;
  }
  active.delete(value);
  const result = { copy, height: height + 1, size, lines };
  done.set(value, result);
  return result;
}
/** A JSON object whose keys have 1 to 64 characters. The object itself sits above its fields' `MAX_JSON_DEPTH` levels. */
const payload = z.unknown().transform((value, ctx): { [key: string]: JsonValue } => {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const copy = copyJson(value, -1, new Set(), new Map())?.copy;
    if (typeof copy === "object" && copy !== null && !Array.isArray(copy)) return copy;
  }
  ctx.addIssue({
    code: "custom",
    message: `Expected a plain JSON object with keys of 1 to 64 characters, no cycle, no hole, at most ${MAX_JSON_DEPTH} levels and ${MAX_PAYLOAD_JSON_CHARS} serialized bytes`,
  });
  return z.NEVER;
});
const timeoutMs = z.number().int().positive().max(MAX_WAIT_MS);

const caps = z.strictObject({
  maxCostCents: z.number().int().nonnegative().optional(),
  timeoutMs: timeoutMs.optional(),
  maxAttempts: z.number().int().min(1).max(10).optional(),
});

const contextSlice = z.strictObject({
  /** Earlier steps whose output this step reads. Each one must be upstream of it. */
  steps: z.array(stepId).max(50).optional(),
  wikiPages: z.array(refId).max(50).optional(),
  bases: z.array(refId).max(20).optional(),
  memory: z.array(z.string().min(1).max(200)).max(50).optional(),
});

const modelProfile = z.strictObject({
  model: z.string().min(1).max(100).optional(),
  effort: z.enum(["low", "medium", "high"]).optional(),
  maxTokens: z.number().int().positive().max(200_000).optional(),
});

/** `validate.run`'s most seconds (runner-protocol's `VALIDATE_RUN_MAX_SECONDS`; this module imports only zod). */
const CHECK_MAX_SECONDS = 600;
export const MAX_BUSINESS_CI_CHECKS = 10;
/** `validate.run`'s variable names (the runner's `ENV_NAME`), and how many one check sets. */
const CHECK_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
export const MAX_CHECK_ENV = 32;

/**
 * A `business_ci` check: one `validate.run` on a runner folder granted to the run's sector (`runner_folder`
 * grant `<runnerId>:<folder>`), run by the sector itself with no agent. Its fields and bounds are `validate.run`'s:
 * `folder` is its `path`. A failed check blocks; one that can't run (no grant, runner offline, sandbox missing,
 * past its time) is a `gap_evidence`.
 */
export const businessCiCheckSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  runnerId: refId,
  folder: z.string().min(1).max(1024),
  argv: z.array(z.string().min(1).max(4000)).min(1).max(100),
  env: z
    .record(z.string().regex(CHECK_ENV_NAME, "A variable name: letters, digits and _"), z.string().max(4000))
    .refine((env) => Object.keys(env).length <= MAX_CHECK_ENV, `At most ${MAX_CHECK_ENV} variables`)
    .optional(),
  assertions: z
    .array(
      z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("exit_code"), equals: z.number().int() }),
        z.strictObject({ kind: z.literal("stdout_includes"), text: z.string().min(1).max(2000) }),
        z.strictObject({ kind: z.literal("stderr_includes"), text: z.string().min(1).max(2000) }),
      ]),
    )
    .max(20)
    .optional(),
  timeoutSeconds: z.number().int().min(1).max(CHECK_MAX_SECONDS).optional(),
});
export type BusinessCiCheck = z.infer<typeof businessCiCheckSchema>;

/** The one action of a `runner:<runnerId>` service: a reversible write of files in one folder granted to the sector. */
export const RUNNER_WRITE_ACTION = "write_files";
const RUNNER_SERVICE = /^runner:([A-Za-z0-9_-]{1,57})$/;
export const MAX_RUNNER_WRITE_FILES = 50;

/** The runner a `connector_action` service names (`runner:<runnerId>`); null for any other service. */
export function runnerOfService(service: string): string | null {
  return RUNNER_SERVICE.exec(service)?.[1] ?? null;
}

/**
 * The input of a `runner:<runnerId>` `write_files` step: the folder (a `runner_folder` grant of the sector on that
 * runner, as the person allowed it) and each file's new text, by its path inside the folder (`content: null`
 * deletes it). The motor stages it, shows a person the runner's diff, and promotes it only on their yes.
 */
/**
 * A path inside the folder written the one way the runner keeps it (its `cleanRel` leaves it as is): relative, no
 * empty, `.` or `..` part. So two names never mean one file, and the staged manifest names each path as written.
 */
const plainPath = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (p) => !p.includes("\0") && p.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
    "A plain path inside the folder: no leading /, and no empty, . or .. part",
  );

export const runnerWriteInputSchema = z.strictObject({
  folder: z.string().min(1).max(1024),
  files: z
    .array(z.strictObject({ path: plainPath, content: z.string().max(200_000).nullable() }))
    .min(1)
    .max(MAX_RUNNER_WRITE_FILES)
    .refine((files) => new Set(files.map((f) => f.path)).size === files.length, "A file is named twice"),
});
export type RunnerWriteInput = z.infer<typeof runnerWriteInputSchema>;

const stepBase = {
  id: stepId,
  title: z.string().trim().min(1).max(200),
  context: contextSlice.optional(),
  model: modelProfile.optional(),
  caps: caps.optional(),
  ui: z.strictObject({ x: z.number(), y: z.number() }).optional(),
};

export const processStepSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...stepBase,
    kind: z.literal("deterministic_code"),
    config: z.strictObject({ source: z.string().min(1).max(20_000) }),
  }),
  z.strictObject({
    ...stepBase,
    kind: z.literal("query_base"),
    config: z.strictObject({
      baseId: refId,
      viewId: refId.optional(),
      limit: z.number().int().min(1).max(1000).optional(),
    }),
  }),
  z.strictObject({
    ...stepBase,
    kind: z.literal("agent_task"),
    config: z.strictObject({
      instructions: z.string().min(1).max(8000),
      agentId: refId.optional(),
      tools: z.array(z.enum(SECTOR_WORKER_TOOLS)).max(SECTOR_WORKER_TOOLS.length).optional(),
      skills: z.array(z.string().trim().min(1).max(120)).max(10).optional(),
      maxTurns: z.number().int().min(1).max(8).optional(),
    }),
  }),
  z
    .strictObject({
      ...stepBase,
      kind: z.literal("fan_out"),
      config: z.strictObject({
        mode: z.enum(["map", "orchestrate"]).default("map"),
        itemsPath: z.string().trim().min(1).max(200).optional(),
        instructions: z.string().min(1).max(8000),
        tools: z.array(z.enum(SECTOR_WORKER_TOOLS)).max(SECTOR_WORKER_TOOLS.length).optional(),
        skills: z.array(z.string().trim().min(1).max(120)).max(10).optional(),
        maxTurns: z.number().int().min(1).max(8).optional(),
        maxConcurrency: z.number().int().min(1).max(50).optional(),
        maxItems: z.number().int().min(1).max(100).optional(),
        onItemError: z.enum(["fail_fast", "continue"]).optional(),
        reduceInstructions: z.string().trim().min(1).max(4000).optional(),
      }),
    })
    .superRefine((step, ctx) => {
      if (step.config.mode === "map" && !step.config.itemsPath) {
        ctx.addIssue({
          code: "custom",
          message: 'A "map" fan_out step requires itemsPath',
          path: ["config", "itemsPath"],
        });
      }
    }),
  z.strictObject({
    ...stepBase,
    kind: z.literal("business_ci"),
    config: z.strictObject({
      action: z.string().min(1).max(2000),
      policyPageIds: z.array(refId).min(1).max(50),
      checks: z.array(businessCiCheckSchema).max(MAX_BUSINESS_CI_CHECKS).optional(),
    }),
  }),
  z.strictObject({
    ...stepBase,
    kind: z.literal("debate_check"),
    config: z.strictObject({
      question: z.string().min(1).max(2000),
      sectorIds: z.array(refId).max(20).optional(),
    }),
  }),
  z.strictObject({
    ...stepBase,
    kind: z.literal("wait_duration"),
    config: z.strictObject({ durationMs: timeoutMs }),
  }),
  z.strictObject({
    ...stepBase,
    kind: z.literal("wait_event"),
    config: z.strictObject({ event: eventName, match: matchFields.optional(), timeoutMs }),
  }),
  z.strictObject({
    ...stepBase,
    kind: z.literal("wait_decision"),
    config: z.strictObject({ question: z.string().min(1).max(2000), timeoutMs }),
  }),
  z
    .strictObject({
      ...stepBase,
      kind: z.literal("connector_action"),
      config: z.strictObject({
        service: refId,
        action: z.string().min(1).max(100),
        effect: z.enum(["K0", "K1", "K2", "K3"]),
        input: payload.optional(),
      }),
    })
    .superRefine((step, ctx) => {
      if (runnerOfService(step.config.service) === null) return;
      if (step.config.action !== RUNNER_WRITE_ACTION)
        ctx.addIssue({
          code: "custom",
          message: `A runner step only takes the action "${RUNNER_WRITE_ACTION}"`,
          path: ["config", "action"],
        });
      const input = runnerWriteInputSchema.safeParse(step.config.input ?? {});
      for (const i of input.error?.issues ?? [])
        ctx.addIssue({ code: "custom", message: i.message, path: ["config", "input", ...i.path] });
    }),
  z.strictObject({
    ...stepBase,
    kind: z.literal("mutate_workspace"),
    config: z.strictObject({
      target: z.enum(["base_row", "wiki_page", "issue", "calendar_event", "memory"]),
      operation: z.enum(["create", "update", "delete"]),
      input: payload.optional(),
    }),
  }),
]);
export type ProcessStep = z.infer<typeof processStepSchema>;

const processEdgeSchema = z.strictObject({
  from: stepId,
  to: stepId,
  /** Branch label: the outcome of `from` that takes this edge (a verdict, `timeout`). */
  when: z.string().min(1).max(64).optional(),
});
export type ProcessEdge = z.infer<typeof processEdgeSchema>;

export const processTriggerSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("manual") }),
  z.strictObject({ kind: z.literal("routine") }),
  z.strictObject({ kind: z.literal("event"), event: eventName, match: matchFields.optional() }),
]);
export type ProcessTrigger = z.infer<typeof processTriggerSchema>;

/** Shape only. A spec that parses may still be a draft: `validateProcessSpec` checks the graph. */
export const processSpecSchema = z.strictObject({
  version: z.literal(PROCESS_SPEC_VERSION),
  name: z.string().trim().min(1).max(200),
  description: z.string().max(4000).optional(),
  triggers: z.array(processTriggerSchema).min(1).max(20),
  /** First step. Absent only in a draft with no steps yet. */
  entry: stepId.optional(),
  steps: z.array(processStepSchema).max(MAX_STEPS),
  edges: z.array(processEdgeSchema).max(MAX_EDGES),
  caps: caps.optional(),
});
export type ProcessSpec = z.infer<typeof processSpecSchema>;

export type ProcessSpecIssueCode =
  | "schema"
  | "empty"
  | "duplicate_step_id"
  | "unknown_step"
  | "duplicate_edge"
  | "self_loop"
  | "entry_missing"
  | "entry_has_incoming"
  | "cycle"
  | "unreachable"
  | "context_not_upstream"
  | "cap_exceeds_process";

export interface ProcessSpecIssue {
  code: ProcessSpecIssueCode;
  message: string;
  stepIds: string[];
  path?: (string | number)[];
}

export type ProcessSpecResult = { ok: true; spec: ProcessSpec } | { ok: false; issues: ProcessSpecIssue[] };

const issue = (code: ProcessSpecIssueCode, message: string, stepIds: string[] = []): ProcessSpecIssue => ({
  code,
  message,
  stepIds,
});

/**
 * Parses and checks a spec: unique step ids, edges between known steps with no self-loop or repeat, an entry
 * with no incoming edge, no cycle, every step reachable from the entry, context read only from upstream steps
 * and step caps within the process caps. A valid spec comes back with its edges ordered by source, then target
 * step, so every view of it rebuilds the same spec.
 */
export function validateProcessSpec(input: unknown): ProcessSpecResult {
  const parsed = processSpecSchema.safeParse(input);
  if (!parsed.success) return { ok: false, issues: schemaIssues(parsed.error) };
  const spec = parsed.data;
  const issues = graphIssues(spec);
  if (issues.length > 0) return { ok: false, issues };
  const order = new Map(spec.steps.map((s, i) => [s.id, i]));
  const at = (id: string) => order.get(id) ?? 0;
  const when = (e: ProcessEdge) => e.when ?? "";
  const edges = [...spec.edges].sort(
    (a, b) => at(a.from) - at(b.from) || at(a.to) - at(b.to) || +(when(a) > when(b)) - +(when(a) < when(b)),
  );
  return { ok: true, spec: { ...spec, edges } };
}

function schemaIssues(error: z.ZodError): ProcessSpecIssue[] {
  return error.issues.map((i) => ({
    code: "schema",
    message: i.message,
    stepIds: [],
    path: i.path.map((p) => (typeof p === "symbol" ? String(p) : p)),
  }));
}

function graphIssues(spec: ProcessSpec): ProcessSpecIssue[] {
  if (spec.steps.length === 0) return [issue("empty", "A process needs at least one step")];
  const issues: ProcessSpecIssue[] = [];
  const ids = new Set<string>();
  for (const s of spec.steps) {
    if (ids.has(s.id)) issues.push(issue("duplicate_step_id", `Step id "${s.id}" is used twice`, [s.id]));
    ids.add(s.id);
  }
  const next = new Map<string, string[]>([...ids].map((id) => [id, []]));
  const prev = new Map<string, string[]>([...ids].map((id) => [id, []]));
  const seen = new Set<string>();
  for (const e of spec.edges) {
    const unknown = [e.from, e.to].filter((id) => !ids.has(id));
    if (unknown.length > 0) {
      issues.push(issue("unknown_step", `Edge ${e.from} -> ${e.to} points to a missing step`, unknown));
      continue;
    }
    if (e.from === e.to) {
      issues.push(issue("self_loop", `Step "${e.from}" points to itself`, [e.from]));
      continue;
    }
    const key = `${e.from}\n${e.to}\n${e.when ?? ""}`;
    if (seen.has(key)) {
      issues.push(
        issue("duplicate_edge", `Edge ${flowEdgeId(e.from, e.to, e.when)} appears twice`, [e.from, e.to]),
      );
      continue;
    }
    seen.add(key);
    next.get(e.from)?.push(e.to);
    prev.get(e.to)?.push(e.from);
  }
  if (issues.length > 0) return issues;

  const entry = spec.entry;
  if (entry === undefined || !ids.has(entry))
    return [issue("entry_missing", "The entry step is missing", entry ? [entry] : [])];
  if ((prev.get(entry) ?? []).length > 0)
    issues.push(issue("entry_has_incoming", `Entry step "${entry}" has an incoming edge`, [entry]));

  const cycle = findCycle(spec.steps, next);
  if (cycle) issues.push(issue("cycle", `Steps form a cycle: ${cycle.join(" -> ")}`, cycle));

  const reached = new Set([entry]);
  const queue = [entry];
  for (let id = queue.shift(); id !== undefined; id = queue.shift())
    for (const to of next.get(id) ?? [])
      if (!reached.has(to)) {
        reached.add(to);
        queue.push(to);
      }
  const unreachable = spec.steps.map((s) => s.id).filter((id) => !reached.has(id));
  if (unreachable.length > 0)
    issues.push(
      issue("unreachable", `Steps not reachable from the entry: ${unreachable.join(", ")}`, unreachable),
    );
  if (issues.length > 0) return issues;

  const upstream = ancestors(spec.steps, prev);
  for (const s of spec.steps)
    for (const read of s.context?.steps ?? [])
      if (!upstream.get(s.id)?.has(read))
        issues.push(
          issue("context_not_upstream", `Step "${s.id}" reads "${read}", which does not run before it`, [
            s.id,
          ]),
        );

  const limit = spec.caps;
  for (const s of spec.steps) {
    const over =
      (limit?.maxCostCents !== undefined && (s.caps?.maxCostCents ?? 0) > limit.maxCostCents) ||
      (limit?.timeoutMs !== undefined && (s.caps?.timeoutMs ?? 0) > limit.timeoutMs) ||
      (limit?.maxAttempts !== undefined && (s.caps?.maxAttempts ?? 0) > limit.maxAttempts);
    if (over)
      issues.push(issue("cap_exceeds_process", `Step "${s.id}" caps exceed the process caps`, [s.id]));
  }
  return issues;
}

function findCycle(steps: readonly ProcessStep[], next: Map<string, string[]>): string[] | null {
  const state = new Map<string, "open" | "done">();
  const stack: string[] = [];
  const visit = (id: string): string[] | null => {
    state.set(id, "open");
    stack.push(id);
    for (const to of next.get(id) ?? []) {
      const s = state.get(to);
      if (s === "open") return [...stack.slice(stack.indexOf(to)), to];
      if (s === undefined) {
        const found = visit(to);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(id, "done");
    return null;
  };
  for (const s of steps)
    if (!state.has(s.id)) {
      const found = visit(s.id);
      if (found) return found;
    }
  return null;
}

/** Every step's upstream set. Requires an acyclic graph. */
function ancestors(steps: readonly ProcessStep[], prev: Map<string, string[]>): Map<string, Set<string>> {
  const memo = new Map<string, Set<string>>();
  const of = (id: string): Set<string> => {
    const known = memo.get(id);
    if (known) return known;
    const set = new Set<string>();
    for (const p of prev.get(id) ?? []) {
      set.add(p);
      for (const a of of(p)) set.add(a);
    }
    memo.set(id, set);
    return set;
  };
  for (const s of steps) of(s.id);
  return memo;
}

/** Rebuilds a spec from edited steps and edges, keeping the base's name, triggers and caps. */
function rebuild(
  base: ProcessSpec,
  steps: ProcessStep[],
  edges: ProcessEdge[],
): { spec: ProcessSpec; issues: ProcessSpecIssue[] } {
  const ids = new Set(steps.map((s) => s.id));
  const targets = new Set(edges.map((e) => e.to));
  const roots = steps.filter((s) => !targets.has(s.id));
  const entry =
    base.entry !== undefined && ids.has(base.entry)
      ? base.entry
      : roots.length === 1
        ? roots[0]?.id
        : undefined;
  const { entry: _drop, ...rest } = base;
  return check({ ...rest, ...(entry === undefined ? {} : { entry }), steps, edges });
}

/** A draft with its graph issues: the validated spec when there are none. */
function check(draft: ProcessSpec): { spec: ProcessSpec; issues: ProcessSpecIssue[] } {
  const result = validateProcessSpec(draft);
  return result.ok ? { spec: result.spec, issues: [] } : { spec: draft, issues: result.issues };
}

// ---- Flow view ----

export interface FlowNode {
  id: string;
  /** Canvas position: the step's `ui`. Absent until the step is placed. */
  position?: { x: number; y: number };
  entry: boolean;
  step: ProcessStep;
}

export interface FlowEdge {
  id: string;
  source: string;
  target: string;
  label?: string;
}

export interface FlowGraph {
  nodes: FlowNode[];
  edges: FlowEdge[];
}

export const flowEdgeId = (source: string, target: string, label?: string) =>
  `${source}->${target}${label === undefined ? "" : `:${label}`}`;

export function specToFlowGraph(spec: ProcessSpec): FlowGraph {
  return {
    nodes: spec.steps.map((step) => ({
      id: step.id,
      ...(step.ui ? { position: { ...step.ui } } : {}),
      entry: step.id === spec.entry,
      step,
    })),
    edges: spec.edges.map((e) => ({
      id: flowEdgeId(e.from, e.to, e.when),
      source: e.from,
      target: e.to,
      ...(e.when === undefined ? {} : { label: e.when }),
    })),
  };
}

/**
 * Applies a flow edit to the spec. Node positions become the steps' `ui`; every other step field comes from
 * the node's step, so nothing the canvas does not show is lost. The entry stays the base's while that step
 * exists, else it is the only step with no incoming edge. The spec is runnable only when `issues` is empty;
 * otherwise it is the draft the editor keeps showing.
 */
export function applyFlowEditToSpec(
  base: ProcessSpec,
  graph: FlowGraph,
): { spec: ProcessSpec; issues: ProcessSpecIssue[] } {
  const flagged = graph.nodes.filter((n) => n.entry).map((n) => n.id);
  const steps = graph.nodes.map((n): ProcessStep => {
    const { ui: _ui, ...step } = n.step;
    return { ...step, id: n.id, ...(n.position ? { ui: { x: n.position.x, y: n.position.y } } : {}) };
  });
  const edges = graph.edges.map(
    (e): ProcessEdge => ({
      from: e.source,
      to: e.target,
      ...(e.label === undefined ? {} : { when: e.label }),
    }),
  );
  const entryBase = flagged.length === 1 ? { ...base, entry: flagged[0] } : base;
  return rebuild(entryBase, steps, edges);
}

// ---- Document view ----

export interface DocSection {
  step: ProcessStep;
  /** Depth from the entry along the longest path: steps on the same level can run side by side. */
  level: number;
  after: string[];
  next: { to: string; when?: string }[];
}

export interface DocOutline {
  name: string;
  description?: string;
  sections: DocSection[];
}

/** The spec as a document: one section per step, in the spec's order. Expects a valid spec. */
export function specToDocOutline(spec: ProcessSpec): DocOutline {
  const level = new Map<string, number>();
  const depth = (id: string, seen: Set<string>): number => {
    const known = level.get(id);
    if (known !== undefined) return known;
    if (seen.has(id)) return 0;
    seen.add(id);
    const parents = spec.edges.filter((e) => e.to === id).map((e) => depth(e.from, seen) + 1);
    const d = Math.max(0, ...parents);
    level.set(id, d);
    return d;
  };
  return {
    name: spec.name,
    ...(spec.description === undefined ? {} : { description: spec.description }),
    sections: spec.steps.map((step) => ({
      step,
      level: depth(step.id, new Set()),
      after: [...new Set(spec.edges.filter((e) => e.to === step.id).map((e) => e.from))],
      next: spec.edges
        .filter((e) => e.from === step.id)
        .map((e) => ({ to: e.to, ...(e.when === undefined ? {} : { when: e.when }) })),
    })),
  };
}

/** Applies a document edit: name, description, steps and their `next` links. `level` and `after` are derived. */
export function applyDocEditToSpec(
  base: ProcessSpec,
  doc: DocOutline,
): { spec: ProcessSpec; issues: ProcessSpecIssue[] } {
  const { description: _description, ...rest } = base;
  const meta: ProcessSpec = {
    ...rest,
    name: doc.name,
    ...(doc.description === undefined ? {} : { description: doc.description }),
  };
  const edges = doc.sections.flatMap((s) =>
    s.next.map(
      (n): ProcessEdge => ({ from: s.step.id, to: n.to, ...(n.when === undefined ? {} : { when: n.when }) }),
    ),
  );
  return rebuild(
    meta,
    doc.sections.map((s) => s.step),
    edges,
  );
}

// ---- Code view ----

const CODE_HEAD = 'import type { ProcessSpec } from "@vanr/engine/process-spec";\n\nexport default ';
const CODE_TAIL = " satisfies ProcessSpec;\n";

/** The spec as a typed module. The body is plain JSON, so reading it back never runs code. */
export function specToCodeStub(spec: ProcessSpec): string {
  return `${CODE_HEAD}${JSON.stringify(spec, null, 2)}${CODE_TAIL}`;
}

/**
 * Applies a code edit, like the other views: the edited draft with its graph issues. Code that is not the stub's
 * exact frame around one JSON value, or whose value does not have a spec's shape, keeps the base spec and
 * reports why. The body is parsed, never run.
 */
export function applyCodeEditToSpec(
  base: ProcessSpec,
  code: string,
): { spec: ProcessSpec; issues: ProcessSpecIssue[] } {
  const text = `${code.trim()}\n`;
  if (!text.startsWith(CODE_HEAD) || !text.endsWith(CODE_TAIL))
    return { spec: base, issues: [issue("schema", "The code must keep the generated header and footer")] };
  let value: unknown;
  try {
    value = JSON.parse(text.slice(CODE_HEAD.length, text.length - CODE_TAIL.length));
  } catch {
    return { spec: base, issues: [issue("schema", "The process body is not valid JSON")] };
  }
  const parsed = processSpecSchema.safeParse(value);
  return parsed.success ? check(parsed.data) : { spec: base, issues: schemaIssues(parsed.error) };
}
