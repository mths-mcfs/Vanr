import { type DeskTurnRepeatedQuestionInfo, neutralize } from "@vanr/desk-runtime";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

const { deskFacts, domainEvents } = schema;

export type DeskFactRow = typeof deskFacts.$inferSelect;
type DeskFactKind = DeskFactRow["kind"];
type DeskFactStatus = DeskFactRow["status"];
type AttemptMeta = (typeof schema.deskTurnAttempts.$inferSelect)["metaJson"];

export interface DeskConversationFacts {
  leadFields: Record<string, string>;
  preferences: Array<{
    key: string;
    value: string;
    sourceMessageId: string | null;
    sourceTurnId: string | null;
  }>;
  constraints: Array<{
    key: string;
    value: string;
    sourceMessageId: string | null;
    sourceTurnId: string | null;
  }>;
  askedQuestions: Array<{
    key: string;
    question: string;
    status: "active" | "answered";
    askedCount: number;
    sourceMessageId: string | null;
    sourceTurnId: string | null;
    updatedAt: Date;
  }>;
}

export interface ExtractedQuestion {
  factKey: string;
  valueText: string;
}

export interface RepeatedQuestionCheck {
  repeated: boolean;
  matchedKeys: string[];
  reasons: string[];
  guidance: string | null;
}

const MAX_FACT_KEY_LENGTH = 120;
const MAX_Q_STEM_LENGTH = MAX_FACT_KEY_LENGTH - 2;

const FACT_KEY_ALIASES: Readonly<Record<string, string>> = {
  name: "name",
  full_name: "name",
  customer_name: "name",
  client_name: "name",
  nome: "name",
  nome_completo: "name",
  nome_do_cliente: "name",
  seu_nome: "name",
  email: "email",
  e_mail: "email",
  mail: "email",
  correo: "email",
  email_address: "email",
  email_do_cliente: "email",
  endereco_email: "email",
  endereco_de_email: "email",
  seu_email: "email",
  seu_e_mail: "email",
  phone: "phone",
  phone_number: "phone",
  telephone: "phone",
  tel: "phone",
  cell: "phone",
  cellphone: "phone",
  mobile: "phone",
  whatsapp: "phone",
  whatsapp_number: "phone",
  zap: "phone",
  telefone: "phone",
  telefone_do_cliente: "phone",
  celular: "phone",
  fone: "phone",
  contato: "phone",
  numero: "phone",
  numero_telefone: "phone",
  numero_de_telefone: "phone",
  seu_telefone: "phone",
  seu_whatsapp: "phone",
  seu_celular: "phone",
  company: "company",
  company_name: "company",
  business: "company",
  organization: "company",
  org: "company",
  empresa: "company",
  nome_da_empresa: "company",
  organizacao: "company",
  sua_empresa: "company",
  negocio: "company",
  interest: "interest",
  interested_in: "interest",
  interesse: "interest",
  produto: "interest",
  servico: "interest",
  product: "interest",
  service: "interest",
  topic: "interest",
  assunto: "interest",
  objetivo: "interest",
  preferred_time: "preferred_time",
  preferred_date: "preferred_time",
  best_time: "preferred_time",
  schedule: "preferred_time",
  appointment_time: "preferred_time",
  meeting_time: "preferred_time",
  time_preference: "preferred_time",
  date_time: "preferred_time",
  horario: "preferred_time",
  melhor_horario: "preferred_time",
  horario_preferido: "preferred_time",
  horario_de_preferencia: "preferred_time",
  data_preferida: "preferred_time",
  data_horario: "preferred_time",
  data_e_horario: "preferred_time",
  dia_horario: "preferred_time",
  dia_e_horario: "preferred_time",
  disponibilidade: "preferred_time",
  turno: "preferred_time",
  quando: "preferred_time",
  budget: "budget",
  price_range: "budget",
  max_price: "budget",
  orcamento: "budget",
  valor: "budget",
  valor_maximo: "budget",
  faixa_preco: "budget",
  faixa_de_preco: "budget",
  investimento: "budget",
  verba: "budget",
  quanto_pretende_investir: "budget",
  neighborhood: "neighborhood",
  neighbourhood: "neighborhood",
  district: "neighborhood",
  area: "neighborhood",
  bairro: "neighborhood",
  bairros: "neighborhood",
  regiao: "neighborhood",
  zona: "neighborhood",
  localizacao: "neighborhood",
  city: "city",
  town: "city",
  cidade: "city",
  municipio: "city",
  bedrooms: "bedrooms",
  bedroom: "bedrooms",
  beds: "bedrooms",
  quarto: "bedrooms",
  quartos: "bedrooms",
  dormitorio: "bedrooms",
  dormitorios: "bedrooms",
  dorms: "bedrooms",
};

const STOP_TOKENS = new Set([
  "a",
  "as",
  "at",
  "da",
  "das",
  "de",
  "do",
  "dos",
  "e",
  "em",
  "for",
  "in",
  "is",
  "o",
  "of",
  "on",
  "os",
  "the",
  "to",
]);

function stripDiacriticsLower(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function normalizeQuestionStem(raw: string): string {
  return stripDiacriticsLower(raw)
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, MAX_Q_STEM_LENGTH)
    .replace(/_+$/g, "");
}

export function normalizeDeskFactKey(raw: string): string {
  const cleaned = stripDiacriticsLower(raw)
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned) return "";
  const mapped = FACT_KEY_ALIASES[cleaned] ?? cleaned;
  return mapped.slice(0, MAX_FACT_KEY_LENGTH).replace(/_+$/g, "");
}

function normalizeFactStorageKey(raw: string): string {
  const trimmed = raw.trim();
  if (/^q:/i.test(trimmed)) {
    const stem = normalizeQuestionStem(trimmed.slice(2));
    return stem ? `q:${stem}` : "";
  }
  return normalizeDeskFactKey(trimmed);
}

const REQUEST_TRIGGER_RE = new RegExp(
  [
    "(?:me|nos)\\s+(?:informe|informa|passe|passa|envie|envia|mande|manda|diga|diz|fale|fala|confirme|confirma|compartilhe|compartilha)\\b",
    "(?:pode|poderia|consegue|favor|por\\s+favor)\\s+(?:me\\s+|nos\\s+)?(?:informar|passar|enviar|mandar|dizer|falar|confirmar|compartilhar)\\b",
    "(?:preciso|precisamos|gostaria|queremos)\\s+(?:de\\s+)?(?:saber|confirmar|receber|coletar|anotar)\\b",
    "(?:preciso|precisamos)\\s+(?:do|da|dos|das)\\s+(?:seu|sua|seus|suas)\\b",
    "(?:informe|passe|envie|mande|compartilhe|confirme|deixe)\\s+(?:aqui\\s+)?(?:por\\s+favor\\s+)?(?:o\\s+|a\\s+|os\\s+|as\\s+)?(?:seu|sua|seus|suas)\\b",
    "qual\\s+(?:e\\s+)?(?:o\\s+|a\\s+|os\\s+|as\\s+)?(?:seu|sua|seus|suas)\\b",
    "em\\s+qual\\s+(?:bairro|cidade|regiao|zona|horario|data|dia)\\b",
    "quantos?\\s+(?:quartos?|dormitorios?)\\b",
    "(?:could|can|would)\\s+you\\s+(?:please\\s+)?(?:share|send|provide|tell\\s+(?:me|us)|give\\s+(?:me|us)|confirm|let\\s+(?:me|us)\\s+know)\\b",
    "(?:please\\s+)?(?:share|send|provide|confirm|tell\\s+(?:me|us)|give\\s+(?:me|us))\\s+(?:your|the)\\b",
    "(?:i|we)\\s+(?:need|would\\s+like|'d\\s+like)\\s+(?:to\\s+know|to\\s+confirm|your)\\b",
    "what(?:'s|\\s+is|\\s+are)\\s+your\\b",
    "which\\s+(?:neighborhood|neighbourhood|city|area|time|date|day)\\b",
    "how\\s+many\\s+bedrooms\\b",
    "let\\s+(?:me|us)\\s+know\\s+your\\b",
  ].join("|"),
  "i",
);

const COURTESY_RE = new RegExp(
  [
    "^posso\\s+(?:te\\s+|lhe\\s+)?ajudar(?:\\s+(?:em|com)\\s+(?:algo(?:\\s+mais)?|mais\\s+alguma|alguma\\s+outra)(?:\\s+(?:coisa|duvida|questao))?)?$",
    "^(?:alguma|tem\\s+alguma|ficou\\s+alguma|restou\\s+alguma)\\s+(?:outra\\s+)?(?:duvida|pergunta)$",
    "^(?:mais\\s+)?alguma\\s+coisa$",
    "^algo\\s+mais$",
    "^tudo\\s+(?:bem|certo|bom|joia)$",
    "^como\\s+(?:vai|voce\\s+esta|esta)$",
    "^(?:certo|combinado|beleza|ok|okay|perfeito|entendido|faz\\s+sentido|esta\\s+bem|pode\\s+ser|fechou|show)$",
    "^(?:quer|deseja|precisa)\\s+(?:de\\s+)?mais\\s+alguma\\s+coisa$",
    "^(?:em\\s+que|como)\\s+posso\\s+(?:te\\s+|lhe\\s+)?ajudar$",
    "^(?:is\\s+there\\s+)?anything\\s+else(?:\\s+i\\s+can\\s+help(?:\\s+you)?\\s+with)?$",
    "^(?:do\\s+you\\s+have\\s+)?any(?:\\s+other)?\\s+questions$",
    "^how\\s+(?:are\\s+you|can\\s+i\\s+help(?:\\s+you)?)$",
    "^what\\s+can\\s+i\\s+(?:do\\s+for|help)\\s+you(?:\\s+with)?$",
    "^(?:sounds\\s+good|make\\s+sense|does\\s+that\\s+make\\s+sense|all\\s+good|got\\s+it|alright|great|fair\\s+enough)$",
    "^(?:can|may)\\s+i\\s+help(?:\\s+you)?\\s+with\\s+anything\\s+else$",
    "^would\\s+you\\s+like\\s+anything\\s+else$",
  ].join("|"),
  "i",
);

const TOPIC_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["company", /\b(?:empresa|company|organizacao|organization|negocio|business)\b/],
  ["name", /\b(?:nome|name|who\s+am\s+i\s+(?:speaking|talking)\s+(?:to|with)|com\s+quem\s+(?:eu\s+)?falo)\b/],
  ["email", /\b(?:e[\s-]?mail|email|correo)\b/],
  ["phone", /\b(?:telefone|phone|celular|whatsapp|zap|fone|mobile|cellphone)\b/],
  [
    "interest",
    /\b(?:interesse|interest|interested\s+in|qual\s+produto|qual\s+servico|which\s+product|which\s+service|what\s+product|what\s+service)\b/,
  ],
  [
    "preferred_time",
    /\b(?:horario|melhor\s+horario|data\s+(?:e\s+horario|preferida)|preferred\s+(?:time|date)|best\s+time|qual\s+dia|que\s+dia|que\s+horas|when\s+(?:would|can|do|are)|what\s+time|which\s+day|disponibilidade|agendar\s+(?:para|em)|schedule\s+(?:for|a))\b/,
  ],
  [
    "budget",
    /\b(?:orcamento|budget|valor\s+(?:maximo|aproximado|disponivel|pretendido)|faixa\s+de\s+preco|price\s+range|investimento|verba|quanto\s+(?:pretende|pode|quer)\s+(?:investir|pagar|gastar)|how\s+much\s+(?:would|can|do)\s+you\s+(?:want|plan|expect)\s+to\s+(?:spend|invest|pay))\b/,
  ],
  ["neighborhood", /\b(?:bairro|bairros|neighborhood|neighbourhood|regiao|zona|district)\b/],
  ["city", /\b(?:cidade|city|municipio)\b/],
  ["bedrooms", /\b(?:quartos?|dormitorios?|dorms?|bedrooms?)\b/],
];

function stripCourtesyAffixes(normalized: string): string {
  return normalized
    .replace(
      /^(?:(?:oi|ola|hi|hello|hey|obrigado|obrigada|thanks|thank\s+you|otimo|perfeito|certo|beleza|great|sure|ok|entendi|entendido)[,!\s]+)+/i,
      "",
    )
    .replace(/(?:[,;\s]+(?:por\s+favor|please|hoje|today|aqui|here|desde\s+ja))+$/i, "")
    .replace(/[?!.,;:\s]+$/g, "")
    .trim();
}

const INTRO_PREFIX_RE = /^(?:oi|ola|hi|hello|hey|meu\s+nome\s+e|my\s+name\s+is|sou\s+(?:o|a)|aqui\s+e)\b/i;

function isCourtesyQuestion(normalizedClause: string): boolean {
  const core = stripCourtesyAffixes(normalizedClause);
  if (!core) return true;
  if (COURTESY_RE.test(core)) return true;
  const lastComma = normalizedClause.lastIndexOf(",");
  if (lastComma >= 0) {
    const head = normalizedClause.slice(0, lastComma).trim();
    const tail = stripCourtesyAffixes(normalizedClause.slice(lastComma + 1));
    if (tail && COURTESY_RE.test(tail) && INTRO_PREFIX_RE.test(head)) return true;
  }
  return false;
}

function sanitizeForFieldMatch(normalized: string): string {
  return normalized
    .replace(/\b(?:meu|nosso|my|our)\s+(?:nome|name)\b/g, " ")
    .replace(/\b(?:meu|nosso|my|our)\s+(?:e[\s-]?mail|email|telefone|phone|celular|whatsapp)\b/g, " ")
    .replace(/\b(?:nossa|my|our)\s+(?:empresa|company|organizacao|organization)\b/g, " ")
    .replace(
      /\b(?:horario\s+de\s+(?:funcionamento|atendimento)|nossos?\s+horarios?|business\s+hours|office\s+hours)\b/g,
      " ",
    )
    .replace(/\bnome\s+da\s+empresa\b|\bcompany\s+name\b|\bbusiness\s+name\b/g, " empresa ");
}

function matchesExtraKey(sanitized: string, key: string): boolean {
  const tokens = key.split("_").filter((t) => t.length >= 2 && !STOP_TOKENS.has(t));
  if (tokens.length === 0) return false;
  return tokens.every((token) => new RegExp(`\\b${token}\\b`).test(sanitized));
}

function splitCandidateClauses(body: string): string[] {
  const out: string[] = [];
  for (const line of body.split(/\r?\n+/)) {
    const stripped = line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").trim();
    if (!stripped) continue;
    for (const sentence of stripped.split(/(?<=[.!?])\s+/)) {
      const trimmed = sentence.trim();
      if (!trimmed) continue;
      for (const piece of trimmed.split(/\s*;\s*|\s*,\s+(?=(?:mas|porem|entretanto|but|however)\b)/i)) {
        const clean = piece.trim();
        if (clean) out.push(clean);
      }
    }
  }
  return out;
}

export function extractAskedQuestions(body: string, extraKeys?: readonly string[]): ExtractedQuestion[] {
  if (!body.trim()) return [];
  const canonicalKeys = new Set(TOPIC_PATTERNS.map(([key]) => key));
  const extras = [...new Set((extraKeys ?? []).map(normalizeDeskFactKey))].filter(
    (k) => k.length > 0 && k !== "process_intents" && !canonicalKeys.has(k),
  );
  const seen = new Set<string>();
  const out: ExtractedQuestion[] = [];
  const push = (factKey: string, valueText: string) => {
    if (!factKey || seen.has(factKey)) return;
    seen.add(factKey);
    out.push({ factKey, valueText });
  };

  for (const clause of splitCandidateClauses(body)) {
    const isInterrogative = clause.includes("?");
    const normalized = stripDiacriticsLower(clause);
    const trigger = REQUEST_TRIGGER_RE.exec(normalized);
    if (!isInterrogative && !trigger) continue;

    const focus = trigger ? normalized.slice(trigger.index) : normalized;
    const sanitized = sanitizeForFieldMatch(focus);
    const matchedFields: string[] = [];
    for (const [key, pattern] of TOPIC_PATTERNS) {
      if (pattern.test(sanitized)) matchedFields.push(key);
    }
    for (const extraKey of extras) {
      if (matchesExtraKey(sanitized, extraKey)) matchedFields.push(extraKey);
    }
    if (matchedFields.length > 0) {
      for (const field of matchedFields) push(field, clause);
      continue;
    }
    if (!isInterrogative) continue;
    if (isCourtesyQuestion(normalized)) continue;
    const stem = normalizeQuestionStem(clause);
    if (stem) push(`q:${stem}`, clause);
  }
  return out;
}

export async function upsertDeskFactInTx(
  tx: Db,
  input: {
    workspaceId: string;
    bridgeId: string;
    conversationId: string;
    destinationEpoch: number;
    kind: DeskFactKind;
    factKey: string;
    valueText: string;
    status?: DeskFactStatus;
    sourceMessageId?: string | null;
    sourceTurnId?: string | null;
    askedCount?: number;
  },
): Promise<DeskFactRow> {
  const factKey = normalizeFactStorageKey(input.factKey);
  if (!factKey) throw new Error("Desk fact key cannot be empty");
  const status = input.status ?? "active";
  const askedCount = Math.max(0, Math.trunc(input.askedCount ?? (input.kind === "asked_question" ? 1 : 0)));
  const values = {
    id: newId("dfx"),
    workspaceId: input.workspaceId,
    bridgeId: input.bridgeId,
    conversationId: input.conversationId,
    destinationEpoch: input.destinationEpoch,
    kind: input.kind,
    factKey,
    valueText: input.valueText,
    status,
    sourceMessageId: input.sourceMessageId ?? null,
    sourceTurnId: input.sourceTurnId ?? null,
    askedCount,
    createdAt: sql`clock_timestamp()`,
    updatedAt: sql`clock_timestamp()`,
  };
  const [row] =
    status === "active"
      ? await tx
          .insert(deskFacts)
          .values(values)
          .onConflictDoUpdate({
            target: [deskFacts.workspaceId, deskFacts.conversationId, deskFacts.kind, deskFacts.factKey],
            targetWhere: sql`${deskFacts.status} = 'active'`,
            set: {
              valueText: sql`EXCLUDED.value_text`,
              sourceMessageId: sql`COALESCE(EXCLUDED.source_message_id, ${deskFacts.sourceMessageId})`,
              sourceTurnId: sql`COALESCE(EXCLUDED.source_turn_id, ${deskFacts.sourceTurnId})`,
              askedCount: sql`CASE WHEN ${deskFacts.kind} = 'asked_question' THEN ${deskFacts.askedCount} + GREATEST(1, EXCLUDED.asked_count) ELSE ${deskFacts.askedCount} END`,
              updatedAt: sql`clock_timestamp()`,
            },
          })
          .returning()
      : await tx.insert(deskFacts).values(values).returning();
  if (!row)
    throw new Error(status === "active" ? "Failed to upsert desk fact" : "Failed to insert desk fact");
  return row;
}

export async function recordLeadFieldsAsFactsInTx(
  tx: Db,
  input: {
    workspaceId: string;
    bridgeId: string;
    conversationId: string;
    destinationEpoch: number;
    fields: Readonly<Record<string, string>>;
    sourceMessageId?: string | null;
    sourceTurnId?: string | null;
  },
): Promise<DeskFactRow[]> {
  const saved: DeskFactRow[] = [];
  const answeredKeys: string[] = [];
  for (const [rawKey, rawValue] of Object.entries(input.fields)) {
    const key = normalizeDeskFactKey(rawKey);
    const value = rawValue.trim();
    if (!key || !value) continue;
    const row = await upsertDeskFactInTx(tx, {
      workspaceId: input.workspaceId,
      bridgeId: input.bridgeId,
      conversationId: input.conversationId,
      destinationEpoch: input.destinationEpoch,
      kind: "lead_field",
      factKey: key,
      valueText: value,
      status: "active",
      askedCount: 0,
      sourceMessageId: input.sourceMessageId ?? null,
      sourceTurnId: input.sourceTurnId ?? null,
    });
    saved.push(row);
    answeredKeys.push(row.factKey);
  }
  if (answeredKeys.length > 0) {
    await tx
      .update(deskFacts)
      .set({ status: "answered", updatedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(deskFacts.workspaceId, input.workspaceId),
          eq(deskFacts.conversationId, input.conversationId),
          eq(deskFacts.kind, "asked_question"),
          eq(deskFacts.status, "active"),
          inArray(deskFacts.factKey, answeredKeys),
        ),
      );
  }
  return saved;
}

export async function recordOutboundAskedQuestionsInTx(
  tx: Db,
  input: {
    workspaceId: string;
    bridgeId: string;
    conversationId: string;
    destinationEpoch: number;
    body: string;
    sourceMessageId?: string | null;
    sourceTurnId?: string | null;
    extraKeys?: readonly string[];
  },
): Promise<DeskFactRow[]> {
  const questions = extractAskedQuestions(input.body, input.extraKeys);
  const out: DeskFactRow[] = [];
  for (const q of questions) {
    out.push(
      await upsertDeskFactInTx(tx, {
        workspaceId: input.workspaceId,
        bridgeId: input.bridgeId,
        conversationId: input.conversationId,
        destinationEpoch: input.destinationEpoch,
        kind: "asked_question",
        factKey: q.factKey,
        valueText: q.valueText,
        status: "active",
        askedCount: 1,
        sourceMessageId: input.sourceMessageId ?? null,
        sourceTurnId: input.sourceTurnId ?? null,
      }),
    );
  }
  return out;
}

export async function loadConversationDeskFacts(
  db: Db,
  workspaceId: string,
  conversationId: string,
): Promise<DeskConversationFacts> {
  const [factRows, legacyRows] = await Promise.all([
    db
      .select()
      .from(deskFacts)
      .where(
        and(
          eq(deskFacts.workspaceId, workspaceId),
          eq(deskFacts.conversationId, conversationId),
          inArray(deskFacts.status, ["active", "answered"]),
        ),
      )
      .orderBy(asc(deskFacts.updatedAt), asc(deskFacts.id)),
    db
      .select({ payload: domainEvents.payload })
      .from(domainEvents)
      .where(
        and(
          eq(domainEvents.workspaceId, workspaceId),
          eq(domainEvents.type, "desk.lead_captured"),
          eq(domainEvents.subjectKind, "desk_conversation"),
          eq(domainEvents.subjectId, conversationId),
        ),
      )
      .orderBy(asc(domainEvents.occurredAt), asc(domainEvents.id)),
  ]);

  const legacyLeadFields: Record<string, string> = {};
  for (const row of legacyRows) {
    const fields = row.payload.fields;
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) continue;
    for (const [rawKey, rawValue] of Object.entries(fields)) {
      if (typeof rawValue !== "string") continue;
      const key = normalizeDeskFactKey(rawKey);
      const value = rawValue.trim();
      if (key && value) legacyLeadFields[key] = value;
    }
  }

  const factLeadFields: Record<string, string> = {};
  const preferences: DeskConversationFacts["preferences"] = [];
  const constraints: DeskConversationFacts["constraints"] = [];
  const askedQuestions: DeskConversationFacts["askedQuestions"] = [];

  for (const row of factRows) {
    if (row.kind === "lead_field" && row.status === "active") {
      const key = normalizeDeskFactKey(row.factKey);
      if (key) factLeadFields[key] = row.valueText;
    } else if (row.kind === "preference" && row.status === "active") {
      preferences.push({
        key: row.factKey,
        value: row.valueText,
        sourceMessageId: row.sourceMessageId,
        sourceTurnId: row.sourceTurnId,
      });
    } else if (row.kind === "constraint" && row.status === "active") {
      constraints.push({
        key: row.factKey,
        value: row.valueText,
        sourceMessageId: row.sourceMessageId,
        sourceTurnId: row.sourceTurnId,
      });
    } else if (row.kind === "asked_question") {
      askedQuestions.push({
        key: row.factKey,
        question: row.valueText,
        status: row.status === "answered" ? "answered" : "active",
        askedCount: row.askedCount,
        sourceMessageId: row.sourceMessageId,
        sourceTurnId: row.sourceTurnId,
        updatedAt: row.updatedAt,
      });
    }
  }

  return {
    leadFields: { ...legacyLeadFields, ...factLeadFields },
    preferences,
    constraints,
    askedQuestions,
  };
}

export async function loadDeskKnownLeadFields(
  db: Db,
  input: { workspaceId: string; conversationId: string },
): Promise<Record<string, string>> {
  return (await loadConversationDeskFacts(db, input.workspaceId, input.conversationId)).leadFields;
}

export function formatDeskFactsContext(facts: DeskConversationFacts): string {
  const sections: string[] = [];
  if (facts.preferences.length > 0) {
    sections.push(`Preferences:\n${facts.preferences.map((p) => `- ${p.key}: ${p.value}`).join("\n")}`);
  }
  if (facts.constraints.length > 0) {
    sections.push(`Constraints:\n${facts.constraints.map((c) => `- ${c.key}: ${c.value}`).join("\n")}`);
  }
  const activeAsked = facts.askedQuestions.filter(
    (q) => q.status === "active" && !(q.key in facts.leadFields),
  );
  if (activeAsked.length > 0) {
    sections.push(
      `Questions already asked (do not repeat):\n${activeAsked
        .map((q) => `- ${q.key}: ${q.question}${q.askedCount > 1 ? ` (asked ${q.askedCount}x)` : ""}`)
        .join("\n")}`,
    );
  }
  const answeredAsked = facts.askedQuestions.filter((q) => q.status === "answered");
  if (answeredAsked.length > 0) {
    sections.push(
      `Questions already answered (do not ask again):\n${answeredAsked
        .map((q) => `- ${q.key}: ${q.question}`)
        .join("\n")}`,
    );
  }
  if (sections.length === 0) return "";
  return [
    ...sections,
    "Do not ask again for facts already confirmed above or repeat questions already asked unless the customer explicitly asks to update them.",
  ].join("\n\n");
}

export function detectRepeatedQuestion(input: {
  replyText: string;
  facts: DeskConversationFacts;
  newlySavedLeadFields?: Readonly<Record<string, string>>;
  lastOutboundText?: string | null;
}): RepeatedQuestionCheck {
  const knownMap = new Map<string, string>();
  const addKnown = (rawKey: string, rawVal: string) => {
    const key = normalizeFactStorageKey(rawKey);
    const val = rawVal.trim();
    if (!key || !val || key === "process_intents") return;
    knownMap.set(key, val);
  };
  for (const [k, v] of Object.entries(input.facts.leadFields)) addKnown(k, v);
  for (const p of input.facts.preferences) addKnown(p.key, p.value);
  for (const c of input.facts.constraints) addKnown(c.key, c.value);
  for (const [k, v] of Object.entries(input.newlySavedLeadFields ?? {})) addKnown(k, v);

  const extraKeys = [...knownMap.keys()];
  const replyQuestions = extractAskedQuestions(input.replyText, extraKeys);
  if (replyQuestions.length === 0) {
    return { repeated: false, matchedKeys: [], reasons: [], guidance: null };
  }

  const prevAskedByKey = new Map<string, string>();
  const prevAskedStems = new Set<string>();
  for (const q of input.facts.askedQuestions) {
    if (q.status !== "active") continue;
    const normKey = normalizeFactStorageKey(q.key);
    if (normKey && !prevAskedByKey.has(normKey)) prevAskedByKey.set(normKey, q.question);
    const stem = normalizeQuestionStem(q.question);
    if (stem) prevAskedStems.add(stem);
  }
  if (input.lastOutboundText?.trim()) {
    for (const q of extractAskedQuestions(input.lastOutboundText, extraKeys)) {
      if (!prevAskedByKey.has(q.factKey)) prevAskedByKey.set(q.factKey, q.valueText);
      const stem = normalizeQuestionStem(q.valueText);
      if (stem) prevAskedStems.add(stem);
    }
  }

  const matchedKeys: string[] = [];
  const seenKeys = new Set<string>();
  const reasons: string[] = [];
  const seenReasons = new Set<string>();
  const knownNotes: string[] = [];
  const askedNotes: string[] = [];

  for (const rq of replyQuestions) {
    const knownVal = knownMap.get(rq.factKey);
    if (knownVal !== undefined) {
      if (!seenKeys.has(rq.factKey)) {
        seenKeys.add(rq.factKey);
        matchedKeys.push(rq.factKey);
      }
      const reason = `known_fact:${rq.factKey}`;
      if (!seenReasons.has(reason)) {
        seenReasons.add(reason);
        reasons.push(reason);
        knownNotes.push(`${rq.factKey}=${neutralize(knownVal)}`);
      }
      continue;
    }
    const stem = normalizeQuestionStem(rq.valueText);
    const prevQuestion = prevAskedByKey.get(rq.factKey);
    if (prevQuestion !== undefined || (stem && prevAskedStems.has(stem))) {
      if (!seenKeys.has(rq.factKey)) {
        seenKeys.add(rq.factKey);
        matchedKeys.push(rq.factKey);
      }
      const reason = `repeated_previous_question:${rq.factKey}`;
      if (!seenReasons.has(reason)) {
        seenReasons.add(reason);
        reasons.push(reason);
        askedNotes.push(`${rq.factKey}: "${neutralize(prevQuestion ?? rq.valueText)}"`);
      }
    }
  }

  if (matchedKeys.length === 0) {
    return { repeated: false, matchedKeys: [], reasons: [], guidance: null };
  }

  const parts: string[] = [];
  if (knownNotes.length > 0) parts.push(`Already known facts: ${knownNotes.join("; ")}.`);
  if (askedNotes.length > 0) parts.push(`Already asked question(s): ${askedNotes.join("; ")}.`);
  const guidance = `Your previous draft repeated something already known or already asked (${matchedKeys.join(", ")}). ${parts.join(" ")} Rewrite your reply directly without asking again for confirmed facts or repeating the prior question.`;

  return { repeated: true, matchedKeys, reasons, guidance };
}

export function sanitizeAttemptMeta(meta?: AttemptMeta | null): AttemptMeta {
  if (!meta) return {};
  const out: AttemptMeta = {};
  if (meta.signals?.length) {
    out.signals = [...new Set(meta.signals.map((s) => String(s).slice(0, 80)).filter(Boolean))].slice(0, 16);
  }
  if (meta.repeatedQuestion?.detected) {
    out.repeatedQuestion = {
      detected: true,
      retried: Boolean(meta.repeatedQuestion.retried),
      resolved: Boolean(meta.repeatedQuestion.resolved),
      matchedKeys: meta.repeatedQuestion.matchedKeys.slice(0, 16).map((k) => String(k).slice(0, 120)),
      reasons: meta.repeatedQuestion.reasons.slice(0, 16).map((r) => String(r).slice(0, 160)),
    };
  }
  return out;
}

export function buildRepeatedQuestionAttemptMeta(
  info: DeskTurnRepeatedQuestionInfo | null | undefined,
): AttemptMeta | undefined {
  if (!info?.detected) return undefined;
  return {
    signals: [info.resolved ? "repeated_question_retried_resolved" : "repeated_question_detected"],
    repeatedQuestion: {
      detected: true,
      retried: info.retried,
      resolved: info.resolved,
      matchedKeys: [...info.matchedKeys],
      reasons: [...info.reasons],
    },
  };
}
