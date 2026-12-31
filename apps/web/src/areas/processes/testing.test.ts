import type {
  Process,
  ProcessRun,
  ProcessRunStep,
  ProcessVersion,
  Sector,
  SectorMember,
} from "@vanr/contract";
import { validateProcessSpec } from "@vanr/core/process-spec";
import type { FakeServer } from "../../../dev/fake-server.ts";
import type { ProcessSpec } from "./spec.ts";

export const WORKSPACE = "workspace_birchwood";
const AT = "2026-11-10T09:00:00.000Z";

export const sector = (id: string, name: string, extra: Partial<Sector> = {}): Sector => ({
  id,
  archivedAt: null,
  budgetPerMonthUsd: null,
  createdAt: AT,
  description: "",
  executionProfile: {},
  name,
  pausedAt: null,
  pausedReason: null,
  policy: {},
  slug: id,
  status: "active",
  updatedAt: AT,
  ...extra,
});

export const invoiceSpec = (): ProcessSpec => ({
  version: 1,
  name: "Pay supplier invoices",
  triggers: [{ kind: "manual" }],
  entry: "check",
  steps: [
    {
      id: "check",
      kind: "agent_task",
      title: "Check the invoice",
      config: { instructions: "Match the invoice to the order." },
      model: { effort: "medium" },
      ui: { x: 0, y: 0 },
    },
    {
      id: "approve",
      kind: "wait_decision",
      title: "Finance signs off",
      config: { question: "Pay this invoice?", timeoutMs: 86_400_000 },
      context: { steps: ["check"] },
      ui: { x: 320, y: 0 },
    },
    {
      id: "pay",
      kind: "mutate_workspace",
      title: "Mark it paid",
      config: { target: "base_row", operation: "update", input: { paid: true } },
      ui: { x: 640, y: 0 },
    },
  ],
  edges: [
    { from: "check", to: "approve" },
    { from: "approve", to: "pay", when: "approve" },
  ],
});

export const process = (id: string, name: string, extra: Partial<Process> = {}): Process => ({
  id,
  createdAt: AT,
  createdBy: "usr_ana",
  description: "",
  draftSpec: null,
  name,
  pausedReason: null,
  sectorId: "sec_finance",
  status: "active",
  updatedAt: AT,
  version: 1,
  ...extra,
});

export const run = (id: string, extra: Partial<ProcessRun> = {}): ProcessRun => ({
  id,
  costUsd: 0.0123,
  createdAt: AT,
  error: null,
  errorCode: null,
  finishedAt: null,
  input: { invoice: "INV-7" },
  mode: "live",
  output: null,
  processId: "prc_invoices",
  routineId: null,
  sectorId: "sec_finance",
  startedAt: AT,
  startedBy: { type: "person", id: "usr_ana" },
  status: "running",
  trigger: "manual",
  version: 2,
  wait: null,
  wouldDo: null,
  ...extra,
});

export const runStep = (id: string, stepId: string, extra: Partial<ProcessRunStep> = {}): ProcessRunStep => ({
  id,
  agentRunId: null,
  attempt: 1,
  costUsd: 0,
  decisionItemId: null,
  error: null,
  finishedAt: null,
  input: null,
  kind: "agent_task",
  output: null,
  runId: "run_1",
  startedAt: null,
  status: "pending",
  stepId,
  ...extra,
});

type Call = { method: string; body: Record<string, unknown>; query: Record<string, string> };
type Answer = { status: number; body: unknown };

export class FakeProcesses {
  sectors: Sector[] = [sector("sec_finance", "Finance"), sector("sec_ops", "Operations")];
  members: SectorMember[] = [
    { createdAt: AT, role: "lead", sectorId: "sec_finance", userId: "usr_tomas" },
    { createdAt: AT, role: "member", sectorId: "sec_finance", userId: "usr_iris" },
  ];
  processes: Process[] = [
    process("prc_invoices", "Pay supplier invoices", {
      version: 2,
      description: "Every invoice, checked and paid.",
    }),
    process("prc_onboard", "Onboard a client", {
      sectorId: "sec_ops",
      status: "draft",
      version: null,
      draftSpec: {
        version: 1,
        name: "Onboard a client",
        triggers: [{ kind: "manual" }],
        steps: [],
        edges: [],
      },
    }),
    process("prc_old", "Old payroll", { status: "archived" }),
  ];
  versions: ProcessVersion[] = [
    this.version(
      "prc_invoices",
      1,
      { ...invoiceSpec(), steps: invoiceSpec().steps.slice(0, 1), edges: [] },
      "First cut",
    ),
    this.version("prc_invoices", 2, invoiceSpec(), "Finance signs off"),
  ];
  runs: ProcessRun[] = [];
  steps: ProcessRunStep[] = [];
  calls: Call[] = [];
  failing = new Set<string>();
  draft: (body: Record<string, unknown>) => unknown = (body) => ({
    spec: { ...invoiceSpec(), name: typeof body.name === "string" ? body.name : "Pay supplier invoices" },
    issues: [],
    summary: "Checks each invoice, asks finance, then marks it paid.",
    source: "rules",
  });
  simulation: (body: Record<string, unknown>) => unknown = (body) => {
    const answers = (body.answers ?? {}) as Record<string, string>;
    const answer = answers.approve ?? "approve";
    const paid = answer === "approve";
    return {
      mode: "dry_run",
      status: paid ? "succeeded" : "failed",
      steps: [
        { stepId: "check", kind: "agent_task", status: "succeeded", outcome: null, output: {}, error: null },
        {
          stepId: "approve",
          kind: "wait_decision",
          status: paid ? "succeeded" : "failed",
          outcome: answer,
          output: { outcome: answer },
          error: paid ? null : `Not approved: ${answer}`,
        },
        ...(paid
          ? [
              {
                stepId: "pay",
                kind: "mutate_workspace",
                status: "succeeded",
                outcome: "done",
                output: {},
                error: null,
              },
            ]
          : []),
      ],
      wouldDo: paid
        ? [{ tool: "base_row.update", title: "Mark it paid", effect: "K1", decision: "ask" }]
        : [],
      output: { check: {} },
    };
  };

  private version(processId: string, n: number, spec: ProcessSpec, note: string | null): ProcessVersion {
    return {
      author: { type: "person", id: "usr_ana" },
      createdAt: `2026-11-0${n}T10:00:00.000Z`,
      n,
      note,
      processId,
      restoredFrom: null,
      spec,
      specHash: `hash${n}`,
    };
  }

  callsOf(method: string) {
    return this.calls.filter((call) => call.method === method);
  }

  respond(url: string, init: RequestInit): Answer | undefined {
    const before = this.calls.length;
    const answer = this.answer(url, init);
    const method = this.calls.length > before ? this.calls.at(-1)?.method : undefined;
    return method !== undefined && this.failing.has(method)
      ? { status: 500, body: { error: { code: "internal", message: "Something went wrong" } } }
      : answer;
  }

  private answer(url: string, init: RequestInit): Answer | undefined {
    const target = new URL(url, "http://vanr.test");
    const verb = (init.method ?? "GET").toUpperCase();
    const path = target.pathname.replace(/^\/api\/v1\/workspaces\/[^/]+/, "");
    if (path === target.pathname) return undefined;
    const body =
      typeof init.body === "string" && init.body !== ""
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {};
    const query = Object.fromEntries(target.searchParams);
    const route = (method: string) => this.calls.push({ method, body, query });
    const ok = (value: unknown, status = 200): Answer => ({ status, body: value });
    const fail = (status: number, code: string, message: string): Answer => ({
      status,
      body: { error: { code, message } },
    });
    const now = "2026-11-14T12:00:00.000Z";

    if (verb === "GET" && path === "/sectors") {
      route("listSectors");
      return ok({
        sectors: this.sectors.filter((each) => query.archived === "1" || each.archivedAt === null),
      });
    }
    const membersMatch = /^\/sectors\/([^/]+)\/members$/.exec(path);
    if (verb === "GET" && membersMatch !== null) {
      route("listSectorMembers");
      return ok({ members: this.members.filter((each) => each.sectorId === membersMatch[1]) });
    }
    if (verb === "GET" && path === "/processes") {
      route("listProcesses");
      const since7d = Date.parse(now) - 7 * 86_400_000;
      const processes = this.processes
        .filter(
          (each) =>
            (query.sectorId === undefined || each.sectorId === query.sectorId) &&
            (query.archived === "1" || each.status !== "archived"),
        )
        .map((each) => {
          const published =
            each.version === null
              ? undefined
              : this.versions.find((v) => v.processId === each.id && v.n === each.version);
          const publishedTriggers =
            published !== undefined && Array.isArray(published.spec.triggers)
              ? published.spec.triggers
              : null;
          const liveRuns = this.runs
            .filter((r) => r.processId === each.id && r.mode === "live")
            .sort(
              (a, b) =>
                Date.parse(b.createdAt) - Date.parse(a.createdAt) || (b.id > a.id ? 1 : b.id < a.id ? -1 : 0),
            );
          const latest = liveRuns[0];
          return {
            ...each,
            publishedTriggers,
            lastRunSummary: {
              lastRun:
                latest === undefined
                  ? null
                  : {
                      id: latest.id,
                      status: latest.status,
                      createdAt: latest.createdAt,
                      finishedAt: latest.finishedAt,
                    },
              failedCount7d: liveRuns.filter(
                (r) => r.status === "failed" && Date.parse(r.finishedAt ?? r.createdAt) >= since7d,
              ).length,
              waitingCount: liveRuns.filter((r) => r.status === "waiting").length,
              waitingDecisionCount: liveRuns.filter(
                (r) => r.status === "waiting" && r.wait?.kind === "decision",
              ).length,
            },
          };
        });
      return ok({ processes });
    }
    if (verb === "POST" && path === "/processes") {
      route("createProcess");
      const made = process(`prc_new${this.processes.length}`, String(body.name), {
        sectorId: String(body.sectorId),
        description: String(body.description ?? ""),
        status: "draft",
        version: null,
        draftSpec: (body.spec ?? null) as Process["draftSpec"],
      });
      this.processes.push(made);
      return ok({ process: made, issues: [] }, 201);
    }
    if (verb === "POST" && path === "/processes/draft") {
      route("createProcessDraft");
      return ok(this.draft(body));
    }
    const match = /^\/processes\/([^/]+)(\/.*)?$/.exec(path);
    if (match === null) return undefined;
    const id = decodeURIComponent(match[1] ?? "");
    const rest = match[2] ?? "";
    const at = this.processes.findIndex((each) => each.id === id);
    const found = this.processes[at];
    if (found === undefined) return fail(404, "process.not_found", "Process not found");
    const save = (next: Process) => {
      this.processes[at] = next;
      return next;
    };
    const versionsOf = () => this.versions.filter((each) => each.processId === id);
    const publish = (spec: unknown, note: unknown, restoredFrom: number | null) => {
      const n = (found.version ?? 0) + 1;
      const version: ProcessVersion = {
        ...this.version(id, n, spec as ProcessSpec, typeof note === "string" ? note : null),
        restoredFrom,
      };
      this.versions.push(version);
      return ok({
        process: save({ ...found, version: n, draftSpec: null, status: "active", updatedAt: now }),
        version,
      });
    };

    if (rest === "" && verb === "GET") {
      route("getProcess");
      return ok({ process: found });
    }
    if (rest === "" && verb === "PATCH") {
      route("updateProcess");
      const checked = validateProcessSpec(body.draftSpec);
      const draftSpec = (checked.ok ? checked.spec : body.draftSpec) as Process["draftSpec"];
      const next = save({
        ...found,
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        draftSpec,
        updatedAt: now,
      });
      return ok({ process: next, issues: checked.ok ? [] : checked.issues });
    }
    if (rest === "" && verb === "DELETE") {
      route("deleteProcess");
      this.processes.splice(at, 1);
      return ok(null, 204);
    }
    if (rest === "/publish" && verb === "POST") {
      route("publishProcess");
      if (found.draftSpec === null) return fail(409, "process.no_draft", "There is no draft to publish");
      return publish(found.draftSpec, body.note, null);
    }
    if (rest === "/versions" && verb === "GET") {
      route("listProcessVersions");
      return ok({ versions: versionsOf() });
    }
    const versionMatch = /^\/versions\/(\d+)(\/restore)?$/.exec(rest);
    if (versionMatch !== null) {
      const version = versionsOf().find((each) => each.n === Number(versionMatch[1]));
      if (version === undefined) return fail(404, "process.version_not_found", "Version not found");
      if (versionMatch[2] === undefined && verb === "GET") {
        route("getProcessVersion");
        return ok({ version });
      }
      route("restoreProcessVersion");
      return publish(version.spec, body.note, version.n);
    }
    if (rest === "/pause" && verb === "POST") {
      route("pauseProcess");
      return ok({ process: save({ ...found, status: "paused", pausedReason: "Paused by hand" }) });
    }
    if (rest === "/resume" && verb === "POST") {
      route("resumeProcess");
      return ok({ process: save({ ...found, status: "active", pausedReason: null }) });
    }
    if (rest === "/archive" && verb === "POST") {
      route("archiveProcess");
      return ok({ process: save({ ...found, status: "archived" }) });
    }
    if (rest === "/simulate" && verb === "POST") {
      route("simulateProcess");
      return ok({ simulation: this.simulation(body) });
    }
    if (rest === "/runs" && verb === "POST") {
      route("startProcessRun");
      const key = body.dedupeKey;
      const known = this.runs.find((each) => key !== undefined && each.id === `run_${String(key)}`);
      if (known !== undefined) return ok({ run: known, duplicate: true });
      const made = run(key === undefined ? `run_${this.runs.length + 1}` : `run_${String(key)}`, {
        processId: id,
        status: "queued",
        mode: body.mode === "dry_run" ? "dry_run" : "live",
        input: (body.input ?? {}) as Record<string, unknown>,
        version: found.version ?? 0,
      });
      this.runs.unshift(made);
      return ok({ run: made, duplicate: false }, 201);
    }
    if (rest === "/runs" && verb === "GET") {
      route("listProcessRuns");
      const all = this.runs.filter(
        (each) => each.processId === id && (query.status === undefined || each.status === query.status),
      );
      const limit = Number(query.limit ?? 50);
      const from = query.cursor === undefined ? 0 : Number(query.cursor);
      const page = all.slice(from, from + limit);
      return ok({ runs: page, nextCursor: from + limit < all.length ? String(from + limit) : null });
    }
    const runMatch = /^\/runs\/([^/]+)(\/steps|\/cancel|\/resume)?$/.exec(rest);
    if (runMatch !== null) {
      const runAt = this.runs.findIndex((each) => each.id === runMatch[1]);
      const one = this.runs[runAt];
      if (one === undefined) return fail(404, "process.run_not_found", "Run not found");
      const tail = runMatch[2];
      if (tail === undefined) {
        route("getProcessRun");
        return ok({ run: one });
      }
      if (tail === "/steps") {
        route("listProcessRunSteps");
        return ok({ steps: this.steps.filter((each) => each.runId === one.id) });
      }
      if (tail === "/cancel") {
        route("cancelProcessRun");
        const canceled = { ...one, status: "canceled" as const, finishedAt: now };
        this.runs[runAt] = canceled;
        this.steps = this.steps.map((each) =>
          each.runId === one.id && (each.status === "pending" || each.status === "waiting")
            ? { ...each, status: "canceled" }
            : each,
        );
        return ok({ run: canceled });
      }
      route("resumeProcessRun");
      if (one.status !== "paused") return fail(409, "process.run_not_paused", "The run is not paused");
      const resumed = { ...one, status: "running" as const };
      this.runs[runAt] = resumed;
      return ok({ run: resumed });
    }
    return undefined;
  }
}

export function withProcesses(server: FakeServer): FakeProcesses {
  const fake = new FakeProcesses();
  const fetchOf = server.fetch.bind(server);
  server.fetch = (jar) => {
    const inner = fetchOf(jar);
    return async (url, init) => {
      const answer = fake.respond(url, init);
      if (answer === undefined) return inner(url, init);
      return answer.status === 204
        ? new Response(null, { status: 204 })
        : new Response(JSON.stringify(answer.body), {
            status: answer.status,
            headers: { "content-type": "application/json" },
          });
    };
  };
  return fake;
}
