import {
  BROWSER_TASK_ACTIONS,
  type BrowserTaskAction,
  collectBindings,
  type ProcessSpecIssue as EngineIssue,
  isBindingCandidate,
  PROCESS_ARTIFACT_KINDS,
  PROCESS_CUSTOMER_RETURN_KINDS,
  PROCESS_SPEC_V2_VERSION,
  PROCESS_SPEC_VERSION,
  type ProcessArtifactKind,
  type ProcessCustomerReturn,
  type ProcessCustomerReturnKind,
  type ProcessDeliverableDecl,
  type ProcessEdge,
  type ProcessSpec,
  type ProcessStep,
  type ProcessTrigger,
  processSpecSchema,
  type ResolvedCustomerReturn,
  runnerOfService,
  STEP_KINDS,
  type StepKind,
  specUsesBindings,
  type ValueBinding,
  validateProcessSpec,
} from "@vanr/core/process-spec";

export type {
  BrowserTaskAction,
  ProcessArtifactKind,
  ProcessCustomerReturn,
  ProcessCustomerReturnKind,
  ProcessDeliverableDecl,
  ProcessEdge,
  ProcessSpec,
  ProcessStep,
  ProcessTrigger,
  ResolvedCustomerReturn,
  StepKind,
  ValueBinding,
};

export type ProcessSpecIssue = Omit<EngineIssue, "code"> & { code: string };
export {
  BROWSER_TASK_ACTIONS,
  collectBindings,
  isBindingCandidate,
  PROCESS_ARTIFACT_KINDS,
  PROCESS_CUSTOMER_RETURN_KINDS,
  PROCESS_SPEC_V2_VERSION,
  runnerOfService,
  STEP_KINDS,
  specUsesBindings,
};

export const TRIGGER_KINDS = [
  "manual",
  "routine",
  "desk",
  "event",
] as const satisfies readonly ProcessTrigger["kind"][];
export const EFFECT_CLASSES = ["K0", "K1", "K2", "K3"] as const;
export const MUTATE_TARGETS = ["base_row", "wiki_page", "issue", "calendar_event", "memory"] as const;
export const MUTATE_OPERATIONS = ["create", "update", "delete"] as const;
export const EFFORTS = ["low", "medium", "high"] as const;

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;

export function readSpec(document: unknown): ProcessSpec | null {
  const parsed = processSpecSchema.safeParse(document);
  return parsed.success ? parsed.data : null;
}

export function blankSpec(name: string): ProcessSpec {
  return { version: PROCESS_SPEC_VERSION, name, triggers: [{ kind: "manual" }], steps: [], edges: [] };
}

export function issuesOf(spec: unknown): ProcessSpecIssue[] {
  const result = validateProcessSpec(spec);
  return result.ok ? [] : result.issues;
}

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
    case "browser_task":
      return { ...base, kind, config: { profileId: "", action: "read", url: "" } };
  }
}

const mapStep = (spec: ProcessSpec, id: string, change: (step: ProcessStep) => ProcessStep): ProcessSpec => ({
  ...spec,
  steps: spec.steps.map((step) => (step.id === id ? change(step) : step)),
});

export function legacyBindingLiteralSteps(spec: ProcessSpec): string[] {
  if (specUsesBindings(spec)) return [];
  return spec.steps
    .filter(
      (step) =>
        (step.kind === "mutate_workspace" || step.kind === "connector_action") &&
        collectBindings(step.config.input).length > 0,
    )
    .map((step) => step.id);
}

export function promoteSpecVersion(spec: ProcessSpec): ProcessSpec {
  if (specUsesBindings(spec) || legacyBindingLiteralSteps(spec).length > 0) return spec;
  return { ...spec, version: PROCESS_SPEC_V2_VERSION };
}

export function upstreamStepIds(spec: ProcessSpec, stepId: string): string[] {
  const prev = new Map<string, string[]>();
  for (const edge of spec.edges) {
    const list = prev.get(edge.to);
    if (list === undefined) prev.set(edge.to, [edge.from]);
    else list.push(edge.from);
  }
  const visited = new Set<string>();
  const queue = [...(prev.get(stepId) ?? [])];
  for (let current = queue.shift(); current !== undefined; current = queue.shift()) {
    if (current === stepId || visited.has(current)) continue;
    visited.add(current);
    for (const parent of prev.get(current) ?? []) {
      if (!visited.has(parent)) queue.push(parent);
    }
  }
  return spec.steps.filter((step) => visited.has(step.id)).map((step) => step.id);
}

export function freshDeliverableKey(taken: Iterable<string>): string {
  const used = new Set(taken);
  let n = 1;
  while (used.has(`deliverable-${n}`)) n++;
  return `deliverable-${n}`;
}

export function withStepBindingContext(step: ProcessStep, fromStepId: string): ProcessStep {
  if (fromStepId === "" || fromStepId === step.id) return step;
  const current = step.context?.steps ?? [];
  if (current.includes(fromStepId)) return step;
  return withReads(step, [...current, fromStepId]);
}

export function replaceStep(spec: ProcessSpec, id: string, next: ProcessStep, promote = false): ProcessSpec {
  return mapStep(promote ? promoteSpecVersion(spec) : spec, id, () => next);
}

export function addStep(spec: ProcessSpec, step: ProcessStep): ProcessSpec {
  return {
    ...spec,
    ...(spec.steps.length === 0 && spec.entry === undefined ? { entry: step.id } : {}),
    steps: [...spec.steps, step],
  };
}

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

export function withReads(step: ProcessStep, steps: string[]): ProcessStep {
  const { steps: _steps, ...context } = step.context ?? {};
  const next = steps.length === 0 ? context : { ...context, steps };
  const { context: _context, ...rest } = step;
  return Object.keys(next).length === 0 ? rest : { ...step, context: next };
}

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

export function addEdge(spec: ProcessSpec, edge: ProcessEdge): ProcessSpec {
  if (spec.edges.some((each) => sameEdge(each, edge))) return spec;
  return { ...spec, edges: [...spec.edges, edge] };
}

export function removeEdge(spec: ProcessSpec, index: number): ProcessSpec {
  return { ...spec, edges: spec.edges.filter((_, at) => at !== index) };
}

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
  const hadDesk = spec.triggers.some((trigger) => trigger.kind === "desk");
  const hasDesk = triggers.some((trigger) => trigger.kind === "desk");
  const withReturn =
    hasDesk && !hadDesk && spec.customerReturn === undefined
      ? { ...spec, triggers, customerReturn: { kind: "none" as const } }
      : { ...spec, triggers };
  return hasDesk ? promoteSpecVersion(withReturn) : withReturn;
}

export function setDeliverables(
  spec: ProcessSpec,
  deliverables: ProcessDeliverableDecl[] | "none" | undefined,
): ProcessSpec {
  const { deliverables: _old, ...rest } = spec;
  if (deliverables === undefined) return rest;
  return promoteSpecVersion({ ...rest, deliverables });
}

export function setCustomerReturn(
  spec: ProcessSpec,
  customerReturn: ProcessCustomerReturn | undefined,
): ProcessSpec {
  const { customerReturn: _old, ...rest } = spec;
  if (customerReturn === undefined) return rest;
  return promoteSpecVersion({ ...rest, customerReturn });
}

export function newTrigger(kind: ProcessTrigger["kind"]): ProcessTrigger {
  return kind === "event" ? { kind, event: "" } : { kind };
}

export const decisionSteps = (spec: ProcessSpec) =>
  spec.steps.filter((step) => step.kind === "wait_decision");

export const sameSpec = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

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
