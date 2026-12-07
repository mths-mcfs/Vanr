// Drafts a process spec from a description in Portuguese or English. With a model (`BuilderCompleter`) the model
// writes the spec; without one, or when its answer doesn't parse, a deterministic reader splits the description into
// clauses and maps each to a step kind by its words. Either way the draft goes through `validateProcessSpec` and
// comes back with its issues: the builder only drafts, a person reviews and publishes.
import {
  PROCESS_SPEC_VERSION,
  type ProcessEdge,
  type ProcessSpec,
  type ProcessSpecIssue,
  type ProcessStep,
  type ProcessTrigger,
  processSpecSchema,
  validateProcessSpec,
} from "@vanr/engine/process-spec";

/** What the sector offers a draft: its Bases, its policy pages and its connected services. */
export interface BuilderContext {
  bases?: { id: string; name: string }[];
  policies?: { id: string; title: string }[];
  /** Service keys (`gmail`, `slack`, `github`). */
  connectors?: string[];
}

export type BuilderLanguage = "en" | "pt";

/** Answers with a spec as JSON (alone or in one ```json fence). */
export type BuilderCompleter = (input: {
  description: string;
  language: BuilderLanguage;
  context: BuilderContext;
  instructions: string;
}) => Promise<string>;

export interface BuilderResult {
  spec: ProcessSpec;
  issues: ProcessSpecIssue[];
  summary: string;
  /** `model` when the completer's spec was used, `rules` for the deterministic reader. */
  source: "model" | "rules";
}

const PT_HINTS =
  /\b(quando|depois|então|entao|enviar|esperar|aguardar|aprovação|aprovacao|verificar|política|politica|cliente|pedido|dias|horas|para|uma|um|criar|registrar|consultar)\b|[ãõçáéíóúâê]/i;

export function detectLanguage(text: string): BuilderLanguage {
  return PT_HINTS.test(text) ? "pt" : "en";
}

const INSTRUCTIONS = `Write a Vanr process spec as one JSON object: {"version":1,"name","description","triggers":[{"kind":"manual"}],"entry","steps":[...],"edges":[{"from","to","when"?}]}. Step kinds: deterministic_code {source}, query_base {baseId}, agent_task {instructions}, business_ci {action, policyPageIds}, debate_check {question}, wait_duration {durationMs}, wait_event {event, timeoutMs}, wait_decision {question, timeoutMs}, connector_action {service, action, effect: K0|K1|K2|K3}, mutate_workspace {target, operation}. Step ids are lowercase. Only use the Bases, policies and connectors listed in the context. Answer with the JSON only.`;

/** Drafts a spec. A completer that fails or answers off format falls back to the deterministic reader. */
export async function draftProcess(input: {
  description: string;
  name?: string;
  context?: BuilderContext;
  language?: BuilderLanguage;
  completer?: BuilderCompleter | null;
}): Promise<BuilderResult> {
  const description = input.description.trim();
  const language = input.language ?? detectLanguage(description);
  const context = input.context ?? {};
  if (input.completer) {
    try {
      const text = await input.completer({ description, language, context, instructions: INSTRUCTIONS });
      const fromModel = readModelSpec(text);
      if (fromModel) {
        const result = validateProcessSpec(fromModel);
        const spec = result.ok ? result.spec : fromModel;
        return {
          spec,
          issues: result.ok ? [] : result.issues,
          summary: summarize(spec, language),
          source: "model",
        };
      }
    } catch {
      // The rules below still draft something reviewable.
    }
  }
  const spec = ruleDraft(description, language, context, input.name);
  const result = validateProcessSpec(spec);
  const final = result.ok ? result.spec : spec;
  return {
    spec: final,
    issues: [...(result.ok ? [] : result.issues), ...contextIssues(final, language)],
    summary: summarize(final, language),
    source: "rules",
  };
}

const FENCE = /^```(?:json)?\n([\s\S]*)\n```$/;

function readModelSpec(text: string): ProcessSpec | null {
  const trimmed = text.trim();
  try {
    const parsed = processSpecSchema.safeParse(JSON.parse((FENCE.exec(trimmed)?.[1] ?? trimmed).trim()));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// ---- The deterministic reader ----

const strip = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

/** Splits the description into clauses at sentence ends, semicolons and sequence words. */
export function clausesOf(description: string): string[] {
  return description
    .split(
      /(?:[.;\n]+\s*|,\s*(?:e\s+)?(?:depois|entao|então|em seguida|then|and then|after that|next)\s+|\s+(?:depois|em seguida|and then|then|after that)\s+|,\s+|\s+(?:e|and)\s+(?=(?:enviar|envie|mandar|mande|notificar|notifique|avisar|avise|responder|criar|crie|atualizar|atualize|registrar|registre|esperar|aguardar|pedir|consultar|verificar|send|notify|reply|create|update|record|wait|ask|check|look)\b))/i,
    )
    .map((c) => c.trim().replace(/^(?:e|and|depois|então|entao|then)\s+/i, ""))
    .filter((c) => c.length > 1);
}

const UNIT_MS: Record<string, number> = {
  minuto: 60_000,
  minute: 60_000,
  min: 60_000,
  hora: 3_600_000,
  hour: 3_600_000,
  h: 3_600_000,
  dia: 86_400_000,
  day: 86_400_000,
  semana: 604_800_000,
  week: 604_800_000,
};
const NUMBER_WORDS: Record<string, number> = {
  um: 1,
  uma: 1,
  dois: 2,
  duas: 2,
  tres: 3,
  quatro: 4,
  cinco: 5,
  sete: 7,
  dez: 10,
  one: 1,
  a: 1,
  an: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  seven: 7,
  ten: 10,
};
const DURATION =
  /(\d+|um|uma|dois|duas|tres|quatro|cinco|sete|dez|one|an?|two|three|four|five|seven|ten)\s*(minutos?|minutes?|min|horas?|hours?|h|dias?|days?|semanas?|weeks?)\b/;

function durationMs(text: string): number | null {
  const m = DURATION.exec(strip(text));
  if (!m) return null;
  const n = /^\d+$/.test(m[1] as string) ? Number(m[1]) : (NUMBER_WORDS[m[1] as string] ?? 1);
  const unit = (m[2] as string).replace(/s$/, "");
  const ms = UNIT_MS[unit] ?? UNIT_MS[unit.replace(/s$/, "")];
  return ms ? Math.min(n * ms, 90 * 86_400_000) : null;
}

const has = (text: string, re: RegExp) => re.test(strip(text));

const WAIT = /\b(esperar|aguardar|espere|aguarde|wait|pause)\b/;
const ASK =
  /\b(aprovacao|aprovar|aprove|autoriza|perguntar|pergunte|decidir|decisao|confirmar|approval|approve|ask|decide|confirm|sign.?off)\b/;
const POLICY = /\b(politica|politicas|regra|regras|conformidade|compliance|policy|policies|rule|rules)\b/;
const QUERY =
  /\b(consultar|consulte|buscar|busque|procurar|ler|base|planilha|tabela|query|look up|lookup|fetch|read|search)\b/;
const SEND =
  /\b(enviar|envie|mandar|mande|notificar|notifique|avisar|avise|responder|e-?mail|mensagem|whatsapp|send|notify|reply|email|message|post)\b/;
const WRITE =
  /\b(criar|crie|atualizar|atualize|registrar|registre|cadastrar|anotar|apagar|excluir|create|update|record|log|add|delete|remove)\b/;
const DEBATE = /\b(debater|debate|discutir|discuss)\b/;
const EVENT = /\b(resposta|retorno|chegar|chegue|receber|reply|response|arrives?|receive)\b/;
const DAILY =
  /\b(todo dia|todos os dias|diariamente|toda semana|semanal|mensal|todo mes|every day|daily|weekly|monthly|every week|every month)\b/;
const WHEN = /^(quando|sempre que|assim que|when|whenever|once)\b/;

const EVENTS: [RegExp, string][] = [
  [/\b(issue|tarefa|chamado|ticket)\b/, "issue.created"],
  [/\b(linha|registro|row|record)\b/, "base.row_created"],
  [/\b(evento|reuniao|agenda|calendar|meeting)\b/, "calendar.event_created"],
];

const TARGETS: [RegExp, "base_row" | "calendar_event" | "issue" | "memory" | "wiki_page"][] = [
  [/\b(issue|tarefa|chamado|ticket|task)\b/, "issue"],
  [/\b(pagina|wiki|documento|page|doc)\b/, "wiki_page"],
  [/\b(evento|reuniao|agenda|calendar|meeting|event)\b/, "calendar_event"],
  [/\b(memoria|precedente|memory|precedent)\b/, "memory"],
];

function pick<T>(items: T[] | undefined, text: string, nameOf: (t: T) => string): T | undefined {
  if (!items || items.length === 0) return undefined;
  const t = strip(text);
  return items.find((i) => t.includes(strip(nameOf(i)))) ?? (items.length === 1 ? items[0] : undefined);
}

function serviceFor(text: string, connectors: string[] | undefined): string {
  const t = strip(text);
  const named = connectors?.find((c) => t.includes(strip(c)));
  if (named) return named;
  if (/whatsapp/.test(t)) return "whatsapp";
  if (/e-?mail/.test(t)) return connectors?.find((c) => /mail/.test(c)) ?? "email";
  return connectors?.[0] ?? "email";
}

function stepFor(clause: string, id: string, context: BuilderContext): ProcessStep {
  const title = clause.charAt(0).toUpperCase() + clause.slice(1, 200);
  const ms = durationMs(clause);
  if (has(clause, WAIT) && ms !== null && !has(clause, ASK) && !has(clause, EVENT))
    return { id, title, kind: "wait_duration", config: { durationMs: ms } };
  if (has(clause, ASK))
    return {
      id,
      title,
      kind: "wait_decision",
      config: { question: title, timeoutMs: ms ?? 3 * 86_400_000 },
    };
  if (has(clause, WAIT) && has(clause, EVENT)) {
    const event = EVENTS.find(([re]) => has(clause, re))?.[1] ?? "issue.created";
    return { id, title, kind: "wait_event", config: { event, timeoutMs: ms ?? 7 * 86_400_000 } };
  }
  if (has(clause, POLICY)) {
    const ids = context.policies?.length
      ? [pick(context.policies, clause, (p) => p.title)?.id ?? (context.policies[0]?.id as string)]
      : ["policy"];
    return { id, title, kind: "business_ci", config: { action: title, policyPageIds: ids } };
  }
  if (has(clause, DEBATE)) return { id, title, kind: "debate_check", config: { question: title } };
  if (has(clause, SEND))
    return {
      id,
      title,
      kind: "connector_action",
      config: { service: serviceFor(clause, context.connectors), action: "send", effect: "K2" },
    };
  if (has(clause, WRITE)) {
    const target = TARGETS.find(([re]) => has(clause, re))?.[1] ?? "base_row";
    const operation = has(clause, /\b(apagar|excluir|delete|remove)\b/)
      ? "delete"
      : has(clause, /\b(atualizar|atualize|update)\b/)
        ? "update"
        : "create";
    return { id, title, kind: "mutate_workspace", config: { target, operation } };
  }
  if (has(clause, QUERY) && context.bases?.length) {
    const base = pick(context.bases, clause, (b) => b.name) ?? context.bases[0];
    if (base) return { id, title, kind: "query_base", config: { baseId: base.id } };
  }
  return { id, title, kind: "agent_task", config: { instructions: clause } };
}

/** The trigger the first clause names, and what is left of that clause as a step (null: it was only the trigger). */
function triggerFor(first: string): { trigger: ProcessTrigger; rest: string | null } {
  if (has(first, DAILY)) {
    // "Todo dia, consultar a Base": the schedule goes to the trigger, the action stays a step.
    const rest = first
      .replace(
        /\b(todo dia|todos os dias|diariamente|toda semana|semanalmente|semanal|mensalmente|mensal|todo m[eê]s|every day|daily|weekly|monthly|every week|every month)\b[,:]?\s*/i,
        "",
      )
      .trim();
    return { trigger: { kind: "routine" }, rest: rest.length > 1 ? rest : null };
  }
  if (has(first, WHEN)) {
    const event = EVENTS.find(([re]) => has(first, re))?.[1];
    return { trigger: event ? { kind: "event", event } : { kind: "manual" }, rest: null };
  }
  return { trigger: { kind: "manual" }, rest: first };
}

const slug = (s: string, used: Set<string>) => {
  const base =
    strip(s)
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 40) || "step";
  let id = /^[a-z0-9]/.test(base) ? base : `s_${base}`;
  for (let i = 2; used.has(id); i++) id = `${base.slice(0, 36)}_${i}`;
  used.add(id);
  return id;
};

/** The deterministic draft: one step per clause, in order, joined into a line. */
export function ruleDraft(
  description: string,
  language: BuilderLanguage,
  context: BuilderContext,
  name?: string,
): ProcessSpec {
  const clauses = clausesOf(description).slice(0, 50);
  const first = clauses[0] ?? "";
  const { trigger, rest } = triggerFor(first);
  // "Quando um pedido chegar, …": the first clause is the trigger, not a step.
  const body =
    rest === null ? (clauses.length > 1 ? clauses.slice(1) : clauses) : [rest, ...clauses.slice(1)];
  const used = new Set<string>();
  const steps = body.map((c) => stepFor(c, slug(c, used), context));
  const edges: ProcessEdge[] = steps
    .slice(1)
    .map((s, i) => ({ from: (steps[i] as ProcessStep).id, to: s.id }));
  const fallback = language === "pt" ? "Novo processo" : "New process";
  return {
    version: PROCESS_SPEC_VERSION,
    name: (name ?? first ?? fallback).trim().slice(0, 200) || fallback,
    description: description.slice(0, 4000),
    triggers: [trigger],
    ...(steps[0] ? { entry: steps[0].id } : {}),
    steps,
    edges,
  };
}

/** What the draft needs from the sector before it can run: a policy page or a Base it doesn't have yet. */
function contextIssues(spec: ProcessSpec, language: BuilderLanguage): ProcessSpecIssue[] {
  const issues: ProcessSpecIssue[] = [];
  for (const s of spec.steps)
    if (s.kind === "business_ci" && s.config.policyPageIds.includes("policy"))
      issues.push({
        code: "schema",
        message:
          language === "pt"
            ? `O passo "${s.id}" precisa de uma página de política do setor`
            : `Step "${s.id}" needs one of the sector's policy pages`,
        stepIds: [s.id],
      });
  return issues;
}

const KIND_PT: Record<ProcessStep["kind"], string> = {
  deterministic_code: "código",
  query_base: "consulta à Base",
  agent_task: "tarefa de agente",
  business_ci: "checagem de política",
  debate_check: "debate",
  wait_duration: "espera",
  wait_event: "espera por evento",
  wait_decision: "decisão de uma pessoa",
  connector_action: "ação externa",
  mutate_workspace: "alteração no workspace",
};
const KIND_EN: Record<ProcessStep["kind"], string> = {
  deterministic_code: "code",
  query_base: "Base query",
  agent_task: "agent task",
  business_ci: "policy check",
  debate_check: "debate",
  wait_duration: "wait",
  wait_event: "event wait",
  wait_decision: "person's decision",
  connector_action: "outside action",
  mutate_workspace: "workspace change",
};

export function summarize(spec: ProcessSpec, language: BuilderLanguage): string {
  const kinds = language === "pt" ? KIND_PT : KIND_EN;
  const list = spec.steps.map((s, i) => `${i + 1}. ${s.title} (${kinds[s.kind]})`).join("; ");
  return language === "pt"
    ? `Rascunho "${spec.name}" com ${spec.steps.length} passo(s): ${list}`
    : `Draft "${spec.name}" with ${spec.steps.length} step(s): ${list}`;
}
