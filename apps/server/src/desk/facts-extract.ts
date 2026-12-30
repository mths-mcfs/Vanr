import { type DeskTurnRepeatedQuestionInfo, neutralize } from "@vanr/desk-runtime";
import type { schema } from "@vanr/engine/db";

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

const FACT_KEY_ALIASES = new Map<string, string>([
  ["name", "name"],
  ["full_name", "name"],
  ["customer_name", "name"],
  ["client_name", "name"],
  ["nome", "name"],
  ["nome_completo", "name"],
  ["nome_do_cliente", "name"],
  ["seu_nome", "name"],
  ["email", "email"],
  ["e_mail", "email"],
  ["mail", "email"],
  ["correo", "email"],
  ["email_address", "email"],
  ["email_do_cliente", "email"],
  ["endereco_email", "email"],
  ["endereco_de_email", "email"],
  ["seu_email", "email"],
  ["seu_e_mail", "email"],
  ["phone", "phone"],
  ["phone_number", "phone"],
  ["telephone", "phone"],
  ["tel", "phone"],
  ["cell", "phone"],
  ["cellphone", "phone"],
  ["mobile", "phone"],
  ["whatsapp", "phone"],
  ["whatsapp_number", "phone"],
  ["zap", "phone"],
  ["telefone", "phone"],
  ["telefone_do_cliente", "phone"],
  ["celular", "phone"],
  ["fone", "phone"],
  ["contato", "phone"],
  ["numero", "phone"],
  ["numero_telefone", "phone"],
  ["numero_de_telefone", "phone"],
  ["seu_telefone", "phone"],
  ["seu_whatsapp", "phone"],
  ["seu_celular", "phone"],
  ["company", "company"],
  ["company_name", "company"],
  ["business", "company"],
  ["organization", "company"],
  ["org", "company"],
  ["empresa", "company"],
  ["nome_da_empresa", "company"],
  ["organizacao", "company"],
  ["sua_empresa", "company"],
  ["negocio", "company"],
  ["interest", "interest"],
  ["interested_in", "interest"],
  ["interesse", "interest"],
  ["produto", "interest"],
  ["servico", "interest"],
  ["product", "interest"],
  ["service", "interest"],
  ["topic", "interest"],
  ["assunto", "interest"],
  ["objetivo", "interest"],
  ["preferred_time", "preferred_time"],
  ["preferred_date", "preferred_time"],
  ["best_time", "preferred_time"],
  ["schedule", "preferred_time"],
  ["appointment_time", "preferred_time"],
  ["meeting_time", "preferred_time"],
  ["time_preference", "preferred_time"],
  ["date_time", "preferred_time"],
  ["horario", "preferred_time"],
  ["melhor_horario", "preferred_time"],
  ["horario_preferido", "preferred_time"],
  ["horario_de_preferencia", "preferred_time"],
  ["data_preferida", "preferred_time"],
  ["data_horario", "preferred_time"],
  ["data_e_horario", "preferred_time"],
  ["dia_horario", "preferred_time"],
  ["dia_e_horario", "preferred_time"],
  ["disponibilidade", "preferred_time"],
  ["turno", "preferred_time"],
  ["quando", "preferred_time"],
  ["budget", "budget"],
  ["price_range", "budget"],
  ["max_price", "budget"],
  ["orcamento", "budget"],
  ["valor", "budget"],
  ["valor_maximo", "budget"],
  ["faixa_preco", "budget"],
  ["faixa_de_preco", "budget"],
  ["investimento", "budget"],
  ["verba", "budget"],
  ["quanto_pretende_investir", "budget"],
  ["neighborhood", "neighborhood"],
  ["neighbourhood", "neighborhood"],
  ["district", "neighborhood"],
  ["area", "neighborhood"],
  ["bairro", "neighborhood"],
  ["bairros", "neighborhood"],
  ["regiao", "neighborhood"],
  ["zona", "neighborhood"],
  ["localizacao", "neighborhood"],
  ["city", "city"],
  ["town", "city"],
  ["cidade", "city"],
  ["municipio", "city"],
  ["bedrooms", "bedrooms"],
  ["bedroom", "bedrooms"],
  ["beds", "bedrooms"],
  ["quarto", "bedrooms"],
  ["quartos", "bedrooms"],
  ["dormitorio", "bedrooms"],
  ["dormitorios", "bedrooms"],
  ["dorms", "bedrooms"],
]);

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

export function normalizeQuestionStem(raw: string): string {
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
  const mapped = FACT_KEY_ALIASES.get(cleaned) ?? cleaned;
  return mapped.slice(0, MAX_FACT_KEY_LENGTH).replace(/_+$/g, "");
}

export function normalizeFactStorageKey(raw: string): string {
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
    "(?:(?:^|[,;:])\\s*|please\\s+)(?:share|provide|confirm|tell\\s+(?:me|us)|give\\s+(?:me|us))\\s+(?:your|the)\\b",
    "(?:(?:^|[,;:])\\s*|please\\s+)send\\s+(?:(?:me|us)\\s+)?your\\b",
    "(?:i|we)\\s+(?:need|would\\s+like|'d\\s+like)\\s+(?:to\\s+know|to\\s+confirm|your)\\b",
    "what(?:'s|\\s+is|\\s+are)\\s+your\\b",
    "which\\s+(?:neighborhood|neighbourhood|city|area|time|date|day)\\b",
    "how\\s+many\\s+bedrooms\\b",
    "let\\s+(?:me|us)\\s+know\\s+your\\b",
  ].join("|"),
  "i",
);

const DELIVERY_OFFER_RE =
  /\b(?:posso|podemos|quer\s+que\s+eu|deseja\s+que\s+eu|can\s+i|could\s+i|may\s+i|should\s+i|would\s+you\s+like\s+me\s+to|want\s+me\s+to)\s+(?:te\s+|lhe\s+|you\s+)?(?:enviar|mandar|encaminhar|passar|fazer|preparar|send|forward|share)\b/i;

const DELIVERY_CHANNEL_ATOM =
  "(?:(?:o|a)\\s+)?(?:(?:seu|sua|your)\\s+)?(?:e[\\s-]?mail|email|whatsapp|zap|telefone|phone|celular)(?:\\s+(?:number|numero))?";

const TRANSPORT_CHANNEL_PHRASE_RE = new RegExp(
  `\\b(?:por|pelo|pela|via|by|over|through)\\s+${DELIVERY_CHANNEL_ATOM}(?:\\s+(?:ou|or)\\s+${DELIVERY_CHANNEL_ATOM})*\\b`,
  "gi",
);

const DESTINATION_CHANNEL_PHRASE_RE = new RegExp(
  `\\b(?:no|na|pro|pra|para\\s+(?:o|a)|to|on|at)\\s+${DELIVERY_CHANNEL_ATOM}(?:\\s+(?:ou|or)\\s+${DELIVERY_CHANNEL_ATOM})*\\b`,
  "gi",
);

const SEND_VERB_RE = /\b(?:enviar|envie|envia|mandar|mande|manda|encaminhar|encaminhe|send|forward)\b/i;

const NON_PHONE_NUMBER_PREFIX_RE =
  /\b(?:numero|number)\s+(?:de|do|da|dos|das|of)\b(?=\s+(?!(?:telefone|celular|whatsapp|zap|contato|fone|phone|cell|mobile)\b)[a-z0-9_]+\b)/g;

const NON_PHONE_NOUN_NUMBER_RE =
  /(?<=\b(?:order|tracking|invoice|protocol|reference|account|apartment|house|street|room|ticket|case|serial|id|card|document|cpf|cnpj|rg|cep|pedido|protocolo|nota|contrato|matricula|apartamento|casa|quarto))\s+(?:numero|number)\b/g;

const QUOTE_SENDING_PHRASE_RE =
  /\b(?:enviar|mandar|encaminhar|passar|preparar|fazer|receber|envie|mande)\s+(?:(?:te|lhe)\s+)?(?:o\s+|um\s+|esse\s+|este\s+|seu\s+|sua\s+)?orcamento\b/gi;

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

const PHONE_TOPIC_RE = new RegExp(
  [
    "\\b(?:telefone|phone|celular|whatsapp|zap|fone|mobile|cellphone)\\b",
    "\\bqual\\s+(?:e\\s+)?(?:o\\s+)?seu\\s+numero\\b",
    "\\b(?:me|nos)\\s+(?:informe|informa|passe|passa|envie|envia|mande|manda|diga|diz)\\s+(?:o\\s+)?(?:seu\\s+)?numero\\b",
    "\\b(?:informe|passe|envie|mande|confirme|deixe)\\s+(?:o\\s+)?seu\\s+numero\\b",
    "\\bseu\\s+numero\\b",
    "\\bnumero\\s+(?:de|para)\\s+(?:contato|telefone|whatsapp|zap|celular)\\b",
    "\\bwhat(?:'s|\\s+is)\\s+your\\s+(?:phone\\s+)?number\\b",
    "\\byour\\s+(?:phone|cell|mobile|whatsapp)\\s*(?:number)?\\b",
    "\\byour\\s+number\\b",
  ].join("|"),
);

const NAME_TOPIC_RE = new RegExp(
  [
    "\\b(?:nome|name)\\b",
    "\\bcomo\\s+(?:voce|vc)\\s+se\\s+chama\\b",
    "\\bcomo\\s+te\\s+chamas\\b",
    "\\bcomo\\s+(?:posso|devo)\\s+(?:te|lhe)\\s+chamar\\b",
    "\\bquem\\s+esta\\s+falando\\b",
    "\\bcom\\s+quem\\s+(?:eu\\s+)?falo\\b",
    "\\bwho\\s+am\\s+i\\s+(?:speaking|talking)\\s+(?:to|with)\\b",
    "\\bmay\\s+i\\s+(?:have|get|know)\\s+your\\s+name\\b",
  ].join("|"),
);

const TOPIC_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["company", /\b(?:empresa|company|organizacao|organization|negocio|business)\b/],
  ["name", NAME_TOPIC_RE],
  ["email", /\b(?:e[\s-]?mail|email|correo)\b/],
  ["phone", PHONE_TOPIC_RE],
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

function sanitizeForFieldMatch(normalized: string, stripDestinationChannels: boolean): string {
  const base = normalized
    .replace(QUOTE_SENDING_PHRASE_RE, " ")
    .replace(/\b(?:meu|nosso|my|our)\s+(?:nome|name)\b/g, " ")
    .replace(/\b(?:meu|nosso|my|our)\s+(?:e[\s-]?mail|email|telefone|phone|celular|whatsapp)\b/g, " ")
    .replace(/\b(?:nossa|my|our)\s+(?:empresa|company|organizacao|organization)\b/g, " ")
    .replace(
      /\b(?:horario\s+de\s+(?:funcionamento|atendimento)|nossos?\s+horarios?|business\s+hours|office\s+hours)\b/g,
      " ",
    )
    .replace(/\bnome\s+da\s+empresa\b|\bcompany\s+name\b|\bbusiness\s+name\b/g, " empresa ")
    .replace(TRANSPORT_CHANNEL_PHRASE_RE, " ");
  return stripDestinationChannels ? base.replace(DESTINATION_CHANNEL_PHRASE_RE, " ") : base;
}

function sanitizeForPhoneMatch(sanitized: string): string {
  return sanitized.replace(NON_PHONE_NUMBER_PREFIX_RE, " ").replace(NON_PHONE_NOUN_NUMBER_RE, " ");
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

    const isDeliveryOffer = DELIVERY_OFFER_RE.test(normalized);
    const focus = trigger ? normalized.slice(trigger.index) : normalized;
    const sanitized = sanitizeForFieldMatch(
      focus,
      !trigger || isDeliveryOffer || SEND_VERB_RE.test(normalized),
    );
    const phoneSanitized = sanitizeForPhoneMatch(sanitized);
    const matchedFields: string[] = [];
    for (const [key, pattern] of TOPIC_PATTERNS) {
      if (pattern.test(key === "phone" ? phoneSanitized : sanitized)) matchedFields.push(key);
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
