// The editor's working copy of a process spec and the edits the document view makes to it. Every edit returns a
// new spec and leaves the old one untouched, so each view can tell its own change from someone else's by
// reference. A working copy keeps the spec's shape (`processSpecSchema`) but may still break the graph rules:
// `issuesOf` says what `validateProcessSpec` would refuse.
import {
  type ProcessSpecIssue as EngineIssue,
  PROCESS_SPEC_VERSION,
  type ProcessEdge,
  type ProcessSpec,
  type ProcessStep,
  type ProcessTrigger,
  processSpecSchema,
  STEP_KINDS,
  type StepKind,
  validateProcessSpec,
} from "@vanr/engine/process-spec";

export type { ProcessEdge, ProcessSpec, ProcessStep, ProcessTrigger, StepKind };

/** An issue as the engine or the server reports it; the server sends the code as a plain string. */
export type ProcessSpecIssue = Omit<EngineIssue, "code"> & { code: string };
export { STEP_KINDS };

export const TRIGGER_KINDS = [
  "manual",
  "routine",
  "event",
] as const satisfies readonly ProcessTrigger["kind"][];
export const EFFECT_CLASSES = ["K0", "K1", "K2", "K3"] as const;
export const MUTATE_TARGETS = ["base_row", "wiki_page", "issue", "calendar_event", "memory"] as const;
export const MUTATE_OPERATIONS = ["create", "update", "delete"] as const;
export const EFFORTS = ["low", "medium", "high"] as const;

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;

/** A stored spec as the editor's working copy, or null when it does not have a spec's shape. */
export function readSpec(document: unknown): ProcessSpec | null {
  const parsed = processSpecSchema.safeParse(document);
  return parsed.success ? parsed.data : null;
}

/** What a process with no steps yet looks like: started by hand. */
export function blankSpec(name: string): ProcessSpec {
  return { version: PROCESS_SPEC_VERSION, name, triggers: [{ kind: "manual" }], steps: [], edges: [] };
}

/** What `validateProcessSpec` refuses in the spec; empty when it could be published. */
export function issuesOf(spec: unknown): ProcessSpecIssue[] {
  const result = validateProcessSpec(spec);
  return result.ok ? [] : result.issues;
}

/** The first `<kind>-<n>` not taken, the same ids the flow canvas gives the steps it adds. */
export function freshStepId(kind: StepKind, taken: Iterable<string>): string {
  const used = new Set(taken);
  let n = 1;
  while (used.has(`${kind}-${n}`)) n++;
  return `${kind}-${n}`;
}

/**
 * A new step of a kind with the config it starts from. `prompt` fills the text a person must still write
 * (instructions, a question, an action) so the step keeps the spec's shape; ids of things in the workspace
 * start empty and are reported until filled.
 */
export function newStep(
  kind: StepKind,
  id: string,
  title: string,
  prompt: string,
  keep: Partial<Pick<ProcessStep, "context" | "model" | "caps" | "ui">> = {},
): ProcessStep {
  const base = { id, title, ...keep };
  switch (kind) {
    case "deterministic_code":
      return { ...base, kind, config: { source: "{}" } };
    case "query_base":
      return { ...base, kind, config: { baseId: "" } };
    case "agent_task":
      return { ...base, kind, config: { instructions: prompt } };
    case "fan_out":
      return { ...base, kind, config: { mode: "map", itemsPath: "$.input.items", instructions: prompt } };
    case "business_ci":
      return { ...base, kind, config: { action: prompt, policyPageIds: [] } };
    case "debate_check":
      return { ...base, kind, config: { question: prompt } };
    case "wait_duration":
      return { ...base, kind, config: { durationMs: HOUR_MS } };
    case "wait_event":
      return { ...base, kind, config: { event: "", timeoutMs: 3 * DAY_MS } };
    case "wait_decision":
      return { ...base, kind, config: { question: prompt, timeoutMs: 3 * DAY_MS } };
    case "connector_action":
      return { ...base, kind, config: { service: "", action: "", effect: "K1" } };
    case "mutate_workspace":
      return { ...base, kind, config: { target: "base_row", operation: "create" } };
  }
}

const mapStep = (spec: ProcessSpec, id: string, change: (step: ProcessStep) => ProcessStep): ProcessSpec => ({
  ...spec,
  steps: spec.steps.map((step) => (step.id === id ? change(step) : step)),
});

/** Replaces one step, keeping its place. */
export function replaceStep(spec: ProcessSpec, id: string, next: ProcessStep): ProcessSpec {
  return mapStep(spec, id, () => next);
}

/** Adds a step at the end. The first step of an empty spec becomes its entry. */
export function addStep(spec: ProcessSpec, step: ProcessStep): ProcessSpec {
  return {
    ...spec,
    ...(spec.steps.length === 0 && spec.entry === undefined ? { entry: step.id } : {}),
    steps: [...spec.steps, step],
  };
}

/**
 * Removes a step with its edges and every mention of it in other steps' context. When it was the entry, the
 * entry goes to the only step left with nothing before it, if there is exactly one.
 */
export function removeStep(spec: ProcessSpec, id: string): ProcessSpec {
  const steps = spec.steps
    .filter((step) => step.id !== id)
    .map((step) => {
      const reads = step.context?.steps;
      if (reads === undefined || !reads.includes(id)) return step;
      return withReads(
        step,
        reads.filter((read) => read !== id),
      );
    });
  const edges = spec.edges.filter((edge) => edge.from !== id && edge.to !== id);
  const { entry: _entry, ...rest } = spec;
  if (spec.entry !== id) return { ...spec, steps, edges };
  const targets = new Set(edges.map((edge) => edge.to));
  const roots = steps.filter((step) => !targets.has(step.id));
  const only = roots.length === 1 ? roots[0]?.id : undefined;
  return { ...rest, ...(only === undefined ? {} : { entry: only }), steps, edges };
}

/** The step reading these steps' output; an empty list or context is left out rather than kept empty. */
export function withReads(step: ProcessStep, steps: string[]): ProcessStep {
  const { steps: _steps, ...context } = step.context ?? {};
  const next = steps.length === 0 ? context : { ...context, steps };
  const { context: _context, ...rest } = step;
  return Object.keys(next).length === 0 ? rest : { ...step, context: next };
}

/** Moves a step one place up (-1) or down (1) in the spec's order, which is the document's order. */
export function moveStep(spec: ProcessSpec, id: string, by: -1 | 1): ProcessSpec {
  const from = spec.steps.findIndex((step) => step.id === id);
  const to = from + by;
  if (from < 0 || to < 0 || to >= spec.steps.length) return spec;
  const steps = [...spec.steps];
  const [moved] = steps.splice(from, 1);
  if (moved !== undefined) steps.splice(to, 0, moved);
  return { ...spec, steps };
}

export function setEntry(spec: ProcessSpec, id: string): ProcessSpec {
  return { ...spec, entry: id };
}

const sameEdge = (a: ProcessEdge, b: ProcessEdge) => a.from === b.from && a.to === b.to && a.when === b.when;

/** Adds an edge; an edge already there is not added twice. */
export function addEdge(spec: ProcessSpec, edge: ProcessEdge): ProcessSpec {
  if (spec.edges.some((each) => sameEdge(each, edge))) return spec;
  return { ...spec, edges: [...spec.edges, edge] };
}

export function removeEdge(spec: ProcessSpec, index: number): ProcessSpec {
  return { ...spec, edges: spec.edges.filter((_, at) => at !== index) };
}

/** Sets or clears the branch label of an edge. */
export function labelEdge(spec: ProcessSpec, index: number, when: string): ProcessSpec {
  return {
    ...spec,
    edges: spec.edges.map((edge, at) => {
      if (at !== index) return edge;
      const { when: _when, ...rest } = edge;
      return when.trim() === "" ? rest : { ...rest, when: when.trim() };
    }),
  };
}

export function setTriggers(spec: ProcessSpec, triggers: ProcessTrigger[]): ProcessSpec {
  return { ...spec, triggers };
}

/** A trigger of a kind; an event trigger starts with no event name, which is reported until filled. */
export function newTrigger(kind: ProcessTrigger["kind"]): ProcessTrigger {
  return kind === "event" ? { kind, event: "" } : { kind };
}

/** The `wait_decision` steps a dry run may be given answers for. */
export const decisionSteps = (spec: ProcessSpec) =>
  spec.steps.filter((step) => step.kind === "wait_decision");

/** Whether two specs are the same document, field by field. */
export const sameSpec = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The step ids an issue names, for showing it next to them. */
export function issuesByStep(
  issues: readonly ProcessSpecIssue[],
  spec: ProcessSpec,
): Map<string, ProcessSpecIssue[]> {
  const byStep = new Map<string, ProcessSpecIssue[]>();
  const push = (id: string, issue: ProcessSpecIssue) => byStep.set(id, [...(byStep.get(id) ?? []), issue]);
  for (const issue of issues) {
    for (const id of issue.stepIds) push(id, issue);
    // A shape issue points at a step by its place in `steps`.
    const [root, index] = issue.path ?? [];
    if (issue.stepIds.length === 0 && root === "steps" && typeof index === "number") {
      const step = spec.steps[index];
      if (step !== undefined) push(step.id, issue);
    }
  }
  return byStep;
}
