import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type * as T from "@vanr/contract";
import { DeskToolset, MAX_STEPS, runDeskTurn } from "@vanr/desk-runtime";
import { type Db, openDb, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import type { ModelContent, ModelEvent, ModelProvider, ModelRequest, Usage } from "@vanr/engine/models/types";
import { and, asc, eq } from "drizzle-orm";
import { seedDeskSector } from "../../test/desk-kit";
import { SERVER_TEST_MS, settle, signedIn, startTestServer } from "../../test/harness";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "../../test/postgres";
import { call, ws } from "../../test/route-calls";
import { seedWorkspace } from "../../test/seed";
import { bindDeskRuntime, deskKnownLeadFields, resetDeskRuntimeForTest } from "../integrations/desk-compiler";
import type { RunningServer } from "../server";
import {
  buildRepeatedQuestionAttemptMeta,
  type DeskConversationFacts,
  detectRepeatedQuestion,
  extractAskedQuestions,
  formatDeskFactsContext,
  loadConversationDeskFacts,
  loadDeskKnownLeadFields,
  normalizeDeskFactKey,
  recordLeadFieldsAsFactsInTx,
  recordOutboundAskedQuestionsInTx,
  upsertDeskFactInTx,
} from "./facts";

const { deskFacts, deskTurnAttempts, deskTurns, domainEvents, externalConversations, externalMessages } =
  schema;

type TurnEvent = Extract<ModelEvent, { type: "turn" }>;
type TurnPlan = (req: ModelRequest, step: number) => TurnEvent;

const defaultUsage: Usage = {
  inputTokens: 80,
  cachedTokens: 0,
  cacheWriteTokens: 20,
  cacheWrite1hTokens: 20,
  outputTokens: 20,
};

const says = (text: string): TurnEvent => ({
  type: "turn",
  content: [{ type: "text", text }],
  raw: null,
  stop: "end_turn",
  usage: defaultUsage,
});

const savesLead = (id: string, field: string, value: string): TurnEvent => ({
  type: "turn",
  content: [{ type: "tool_use", id, name: "save_lead_field", input: { field, value } }],
  raw: null,
  stop: "tool_use",
  usage: defaultUsage,
});

const textOf = (content: readonly ModelContent[] | undefined) =>
  (content ?? []).flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");

const openingText = (req: ModelRequest | undefined) => textOf(req?.messages[0]?.content);

const factsOf = (over: Partial<DeskConversationFacts> = {}): DeskConversationFacts => ({
  leadFields: {},
  preferences: [],
  constraints: [],
  askedQuestions: [],
  ...over,
});

const noSource = { sourceMessageId: null, sourceTurnId: null };

interface ConversationScope {
  workspaceId: string;
  bridgeId: string;
  conversationId: string;
  destinationEpoch: number;
}

const inTx = <R>(db: Db, body: (tx: Db) => Promise<R>): Promise<R> =>
  db.transaction((tx) => body(tx as unknown as Db));

const factRows = (db: Db, conversationId: string) =>
  db
    .select()
    .from(deskFacts)
    .where(eq(deskFacts.conversationId, conversationId))
    .orderBy(asc(deskFacts.createdAt), asc(deskFacts.id));

async function expectConcurrentUpsertsKeepOneActiveRow(db: Db, scope: ConversationScope) {
  const names = Array.from({ length: 10 }, (_, i) => `Maria ${i}`);
  await Promise.all([
    ...names.map((valueText) =>
      inTx(db, (tx) => upsertDeskFactInTx(tx, { ...scope, kind: "lead_field", factKey: "name", valueText })),
    ),
    ...names.map((_, i) =>
      inTx(db, (tx) =>
        upsertDeskFactInTx(tx, {
          ...scope,
          kind: "asked_question",
          factKey: "email",
          valueText: `Qual é o seu e-mail? ${i}`,
          askedCount: 1,
        }),
      ),
    ),
  ]);
  const rows = await factRows(db, scope.conversationId);
  const leads = rows.filter((r) => r.kind === "lead_field" && r.factKey === "name");
  const asked = rows.filter((r) => r.kind === "asked_question" && r.factKey === "email");
  expect(leads.map((r) => r.status)).toEqual(["active"]);
  expect(names).toContain(leads[0]?.valueText ?? "");
  expect(asked.map((r) => ({ status: r.status, askedCount: r.askedCount }))).toEqual([
    { status: "active", askedCount: 10 },
  ]);
  expect(rows).toHaveLength(2);
}

describe("desk facts: normalization, extraction and repetition", () => {
  test("normalizeDeskFactKey maps PT-BR and EN synonyms to one canonical key", () => {
    for (const [raw, key] of [
      ["Nome completo", "name"],
      ["full name", "name"],
      ["E-mail", "email"],
      ["email address", "email"],
      ["Telefone", "phone"],
      ["WhatsApp", "phone"],
      ["Orçamento", "budget"],
      ["price range", "budget"],
      ["Bairro", "neighborhood"],
      ["neighbourhood", "neighborhood"],
    ] as const)
      expect({ raw, key: normalizeDeskFactKey(raw) }).toEqual({ raw, key });
    expect(normalizeDeskFactKey("  Vaga Coberta!  ")).toBe("vaga_coberta");
    expect(normalizeDeskFactKey(" ?! ")).toBe("");
  });

  test("extractAskedQuestions finds canonical fields and normalized open questions", () => {
    const keys = (body: string, extra?: readonly string[]) =>
      extractAskedQuestions(body, extra).map((q) => q.factKey);
    expect(extractAskedQuestions("Olá! Qual é o seu nome?")).toEqual([
      { factKey: "name", valueText: "Qual é o seu nome?" },
    ]);
    expect(keys("Qual é o seu nome completo e e-mail?").sort()).toEqual(["email", "name"]);
    expect(keys("What is your phone number?")).toEqual(["phone"]);
    expect(keys("Por favor, me informe o seu telefone.")).toEqual(["phone"]);
    expect(keys("Você aceita animais de estimação?")).toEqual(["q:voce_aceita_animais_de_estimacao"]);
    expect(keys("Você aceita ANIMAIS de estimacao ?!")).toEqual(["q:voce_aceita_animais_de_estimacao"]);
    expect(keys("Você prefere com varanda?", ["varanda"])).toEqual(["varanda"]);
  });

  test("extractAskedQuestions ignores courtesy closings and factual statements", () => {
    for (const body of [
      "",
      "Posso ajudar em algo mais?",
      "Tudo bem?",
      "Anything else I can help you with?",
      "Obrigado, João! Anotei seu e-mail.",
      "Seu telefone foi salvo. Até logo!",
    ])
      expect({ body, found: extractAskedQuestions(body) }).toEqual({ body, found: [] });
  });

  test("detectRepeatedQuestion flags known, newly saved, preference, constraint and literal repetitions", () => {
    const known = detectRepeatedQuestion({
      replyText: "Olá! Qual é o seu nome?",
      facts: factsOf({ leadFields: { name: "Maria" } }),
    });
    expect(known).toMatchObject({ repeated: true, matchedKeys: ["name"], reasons: ["known_fact:name"] });
    expect(known.guidance).toContain("Maria");

    const fresh = { replyText: "Obrigado! Qual é o seu e-mail?", facts: factsOf() };
    expect(detectRepeatedQuestion(fresh).repeated).toBe(false);
    expect(
      detectRepeatedQuestion({ ...fresh, newlySavedLeadFields: { email: "maria@example.com" } }),
    ).toMatchObject({ repeated: true, matchedKeys: ["email"] });

    expect(
      detectRepeatedQuestion({
        replyText: "Você prefere com varanda?",
        facts: factsOf({ preferences: [{ key: "varanda", value: "gourmet", ...noSource }] }),
      }),
    ).toMatchObject({ repeated: true, matchedKeys: ["varanda"] });
    expect(
      detectRepeatedQuestion({
        replyText: "Qual é o seu orçamento?",
        facts: factsOf({ constraints: [{ key: "Orçamento", value: "R$ 500 mil", ...noSource }] }),
      }),
    ).toMatchObject({ repeated: true, matchedKeys: ["budget"] });

    const literal = detectRepeatedQuestion({
      replyText: "Certo. Você aceita visitar no sábado?",
      facts: factsOf(),
      lastOutboundText: "Temos vagas. Você aceita visitar no sábado?",
    });
    expect(literal).toMatchObject({
      repeated: true,
      matchedKeys: ["q:voce_aceita_visitar_no_sabado"],
      reasons: ["repeated_previous_question:q:voce_aceita_visitar_no_sabado"],
    });
  });

  test("detectRepeatedQuestion leaves clean replies alone", () => {
    const facts = factsOf({ leadFields: { name: "Maria", email: "maria@example.com" } });
    for (const replyText of [
      "Olá, Maria! Como posso te ajudar com o apartamento?",
      "Obrigado, Maria! Anotei seu e-mail.",
      "Qual é o seu telefone?",
      "Posso ajudar em algo mais?",
    ])
      expect({
        replyText,
        check: detectRepeatedQuestion({
          replyText,
          facts,
          lastOutboundText: "Posso ajudar em algo mais?",
        }),
      }).toEqual({ replyText, check: { repeated: false, matchedKeys: [], reasons: [], guidance: null } });
  });

  test("formatDeskFactsContext and buildRepeatedQuestionAttemptMeta render only what exists", () => {
    expect(formatDeskFactsContext(factsOf())).toBe("");
    const rendered = formatDeskFactsContext(
      factsOf({
        preferences: [{ key: "floor", value: "andar alto", ...noSource }],
        constraints: [{ key: "pets", value: "tem um cachorro", ...noSource }],
        askedQuestions: [
          {
            key: "budget",
            question: "Qual é o seu orçamento?",
            status: "active",
            askedCount: 2,
            updatedAt: new Date(),
            ...noSource,
          },
        ],
      }),
    );
    for (const part of ["floor: andar alto", "pets: tem um cachorro", "budget: Qual é o seu orçamento?"])
      expect(rendered).toContain(part);

    expect(buildRepeatedQuestionAttemptMeta(undefined)).toBeUndefined();
    const info = {
      detected: true,
      retried: true,
      resolved: false,
      matchedKeys: ["email"],
      reasons: ["known_fact:email"],
    };
    expect(buildRepeatedQuestionAttemptMeta({ ...info, detected: false })).toBeUndefined();
    expect(buildRepeatedQuestionAttemptMeta(info)).toEqual({
      signals: ["repeated_question_detected"],
      repeatedQuestion: info,
    });
    expect(buildRepeatedQuestionAttemptMeta({ ...info, resolved: true })).toMatchObject({
      repeatedQuestion: { retried: true, resolved: true },
    });
  });

  const runWith = async (plan: TurnPlan, grantedCalls: number) => {
    let calls = 0;
    const result = await runDeskTurn({
      provider: {
        kind: "anthropic",
        keySource: "workspace",
        async *stream(req: ModelRequest): AsyncIterable<ModelEvent> {
          yield plan(req, calls++);
        },
      },
      model: "claude-haiku-5-5",
      prefix: { system: "Prefix", tokens: 1, cacheTtl: "1h" },
      tools: new DeskToolset({ ports: {}, leadFields: ["name"], processes: [] }),
      history: [],
      batch: [{ id: "em_1", text: "Oi", at: new Date() }],
      stage: "greeting",
      checkReply: (replyText) =>
        detectRepeatedQuestion({ replyText, facts: factsOf({ leadFields: { email: "maria@example.com" } }) }),
      reserve: async (_req, step) =>
        step < grantedCalls ? { settle: async () => {}, release: async () => {} } : null,
      signal: new AbortController().signal,
      maxSteps: MAX_STEPS,
    });
    return { calls, result };
  };

  test("a repeated reply survives when the step ceiling leaves no room to retry", async () => {
    const { calls, result } = await runWith(
      (_req, step) =>
        step < MAX_STEPS - 1 ? savesLead(`s_${step}`, "name", "Maria") : says("Qual é o seu e-mail?"),
      Number.POSITIVE_INFINITY,
    );
    expect(calls).toBe(MAX_STEPS);
    expect(result.outcome).toEqual({ kind: "replied", text: "Qual é o seu e-mail?" });
    expect(result.repeatedQuestion).toMatchObject({
      detected: true,
      retried: false,
      resolved: false,
      matchedKeys: ["email"],
    });
  });

  test("a repeated reply survives when the budget refuses the retry", async () => {
    const { calls, result } = await runWith(() => says("Qual é o seu e-mail?"), 1);
    expect(calls).toBe(1);
    expect(result.outcome).toEqual({ kind: "replied", text: "Qual é o seu e-mail?" });
    expect(result.repeatedQuestion).toMatchObject({
      detected: true,
      resolved: false,
      matchedKeys: ["email"],
    });
  });
});

describe("desk facts: real turns", () => {
  let server: RunningServer;
  let activePlan: TurnPlan = () => says("Olá! Estou por aqui.");
  let capturedRequests: ModelRequest[] = [];
  let providerSeq = 0;
  let seq = 0;

  const okFetch: typeof fetch = Object.assign(
    async () => Response.json({ ok: true, messageid: `uaz-11b-${++providerSeq}` }),
    { preconnect: () => {} },
  );

  const dynamicProvider: ModelProvider = {
    kind: "anthropic",
    keySource: "workspace",
    async *stream(req: ModelRequest): AsyncIterable<ModelEvent> {
      capturedRequests.push(req);
      yield activePlan(req, req.messages.filter((m) => m.role === "assistant").length);
    },
  };

  async function setupDesk(deskConfig?: T.DeskConfigInput) {
    const n = ++seq;
    const admin = await signedIn(server, "Ana", `f11b-ana${n}@desk.test`);
    const { workspaceId } = await seedWorkspace(server, admin, `Desk11b-${n}`);
    const sectorId = await seedDeskSector(server, workspaceId, { name: "Sales" });
    const w = ws(workspaceId);
    const created = await call(admin, "POST", `${w}/desk/bridges`, {
      platform: "whatsapp",
      provider: "uazapi",
      label: `Desk11b ${n}`,
      baseUrl: "https://uaz.example",
      apiToken: `tok-11b-${n}-secret-1234`,
      autoReplyEnabled: true,
      audienceMode: "open",
      sectorId,
      deskConfig: { debounceMs: 0, ...deskConfig },
    });
    expect(created.status).toBe(201);
    const bridgeId = created.body.bridge.id as string;
    const hook = created.body.tokenizedWebhookUrl as string;
    const phone = `55119777${String(n).padStart(5, "0")}`;
    let inboundSeq = 0;
    const inbound = async (text: string, plan: TurnPlan) => {
      activePlan = plan;
      capturedRequests = [];
      const res = await fetch(hook, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message: {
            messageid: `f11b-${n}-${++inboundSeq}`,
            chatid: `${phone}@s.whatsapp.net`,
            sender: phone,
            senderName: "Cliente",
            text,
          },
        }),
      });
      expect(res.status).toBe(202);
      const { conversationId } = (await res.json()) as { conversationId: string };
      await settle(server);
      return conversationId;
    };
    const scopeOf = async (conversationId: string): Promise<ConversationScope> => {
      const [conv] = await server.deps.db
        .select()
        .from(externalConversations)
        .where(eq(externalConversations.id, conversationId));
      if (!conv) throw new Error("missing conversation");
      return { workspaceId, bridgeId, conversationId, destinationEpoch: conv.destinationEpoch };
    };
    const msgsOf = (conversationId: string, direction: "inbound" | "outbound") =>
      server.deps.db
        .select()
        .from(externalMessages)
        .where(
          and(eq(externalMessages.conversationId, conversationId), eq(externalMessages.direction, direction)),
        )
        .orderBy(asc(externalMessages.createdAt), asc(externalMessages.id));
    const lastTurn = async (conversationId: string) => {
      const turns = await server.deps.db
        .select()
        .from(deskTurns)
        .where(eq(deskTurns.conversationId, conversationId))
        .orderBy(asc(deskTurns.createdAt), asc(deskTurns.id));
      const turn = turns.at(-1);
      if (!turn) throw new Error("missing turn");
      const attempts = await server.deps.db
        .select()
        .from(deskTurnAttempts)
        .where(eq(deskTurnAttempts.turnId, turn.id))
        .orderBy(asc(deskTurnAttempts.attemptNo));
      return { turn, attempts };
    };
    const knownFields = (scope: ConversationScope) =>
      deskKnownLeadFields(server.deps.db, {
        workspaceId,
        bridgeId,
        version: 1,
        epoch: scope.destinationEpoch,
        sectorId,
        conversationId: scope.conversationId,
      });
    return { admin, w, workspaceId, inbound, scopeOf, msgsOf, lastTurn, knownFields };
  }

  async function seedLeadEvents(scope: ConversationScope, events: readonly Record<string, string>[]) {
    const start = Date.now() - 24 * 60 * 60_000;
    await server.deps.db.insert(domainEvents).values(
      events.map((fields, i) => ({
        id: newId("evt"),
        workspaceId: scope.workspaceId,
        type: "desk.lead_captured",
        subjectKind: "desk_conversation",
        subjectId: scope.conversationId,
        payload: { fields },
        untrusted: true,
        source: `desk:${scope.bridgeId}`,
        status: "delivered" as const,
        occurredAt: new Date(start + i * 1000),
      })),
    );
  }

  beforeAll(async () => {
    server = await startTestServer({
      fetchExternal: okFetch,
      env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
    });
    bindDeskRuntime(server.deps, {
      model: { resolve: async () => ({ provider: dynamicProvider, model: "claude-haiku-5-5", test: true }) },
    });
  }, SERVER_TEST_MS);

  afterAll(async () => {
    if (!server) return;
    resetDeskRuntimeForTest(server.deps);
    await server.stop();
  }, SERVER_TEST_MS);

  test(
    "a conversation with more than 60 events never forgets a lead field and links saved facts to their origin",
    async () => {
      const t = await setupDesk({ tools: ["save_lead_field"] });
      const cid = await t.inbound("Oi", () => says("Olá! Qual é o seu nome?"));
      const scope = await t.scopeOf(cid);
      const [question] = await t.msgsOf(cid, "outbound");
      expect(await factRows(server.deps.db, cid)).toMatchObject([
        {
          kind: "asked_question",
          factKey: "name",
          status: "active",
          askedCount: 1,
          sourceMessageId: question?.id ?? "missing",
          sourceTurnId: (await t.lastTurn(cid)).turn.id,
        },
      ]);

      const history = Array.from(
        { length: 65 },
        (_, i): Record<string, string> => ({
          [`custom_${i + 1}`]: `value ${i + 1}`,
        }),
      );
      history[0] = { ...history[0], name: "Nome antigo" };
      history[64] = { ...history[64], company: "Acme" };
      await seedLeadEvents(scope, history);

      await t.inbound("Meu nome é Maria", (_req, step) =>
        step === 0 ? savesLead("lead_1", "name", "Maria") : says("Obrigado, Maria!"),
      );
      expect(openingText(capturedRequests[0])).toContain("company: Acme");

      const { turn, attempts } = await t.lastTurn(cid);
      expect(turn.status).toBe("done");
      expect(attempts[0]?.metaJson).toEqual({});
      const inbounds = await t.msgsOf(cid, "inbound");
      expect(inbounds).toHaveLength(2);
      const rows = await factRows(server.deps.db, cid);
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r.kind === "lead_field")).toMatchObject({
        factKey: "name",
        valueText: "Maria",
        status: "active",
        sourceMessageId: inbounds[1]?.id ?? "missing",
        sourceTurnId: turn.id,
      });
      expect(rows.find((r) => r.kind === "asked_question")).toMatchObject({
        factKey: "name",
        status: "answered",
        askedCount: 1,
      });

      const expected: Record<string, string> = { name: "Maria", company: "Acme" };
      for (let i = 1; i <= 65; i++) expected[`custom_${i}`] = `value ${i}`;
      expect(await t.knownFields(scope)).toEqual(expected);
      const facts = await loadConversationDeskFacts(server.deps.db, t.workspaceId, cid);
      expect(facts.leadFields).toEqual(expected);
      expect(facts.askedQuestions.map((q) => [q.key, q.status])).toEqual([["name", "answered"]]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a conversation from before desk_facts still loads its lead fields from domain events",
    async () => {
      const t = await setupDesk();
      const cid = await t.inbound("Oi", () => says("Olá! Estou por aqui."));
      const scope = await t.scopeOf(cid);
      await seedLeadEvents(scope, [{ name: "Mari", email: "maria@example.com" }, { name: "Maria" }]);
      expect(await factRows(server.deps.db, cid)).toEqual([]);
      const expected = { name: "Maria", email: "maria@example.com" };
      expect(await t.knownFields(scope)).toEqual(expected);
      expect(await loadDeskKnownLeadFields(server.deps.db, scope)).toEqual(expected);
      expect(await loadConversationDeskFacts(server.deps.db, t.workspaceId, cid)).toEqual(
        factsOf({ leadFields: expected }),
      );
      expect(await loadConversationDeskFacts(server.deps.db, newId("ws"), cid)).toEqual(factsOf());
    },
    SERVER_TEST_MS,
  );

  test(
    "parallel upserts of the same fact keep one active row and every increment",
    async () => {
      const t = await setupDesk();
      const cid = await t.inbound("Oi", () => says("Olá! Estou por aqui."));
      const scope = await t.scopeOf(cid);
      await expectConcurrentUpsertsKeepOneActiveRow(server.deps.db, scope);

      await inTx(server.deps.db, (tx) =>
        recordLeadFieldsAsFactsInTx(tx, { ...scope, fields: { "E-mail": "maria@example.com" } }),
      );
      await inTx(server.deps.db, (tx) =>
        recordOutboundAskedQuestionsInTx(tx, { ...scope, body: "Qual é o seu e-mail?" }),
      );
      const asked = (await factRows(server.deps.db, cid)).filter((r) => r.kind === "asked_question");
      expect(asked.map((r) => [r.status, r.askedCount])).toEqual([
        ["answered", 10],
        ["active", 1],
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a reply that repeats a known fact gets one guided retry, and facts stay out of the cached prefix",
    async () => {
      const t = await setupDesk();
      const cid = await t.inbound("Oi", () => says("Olá! Estou por aqui."));
      const baseline = capturedRequests[0];
      expect(openingText(baseline)).not.toContain("<conversation_facts>");
      const scope = await t.scopeOf(cid);
      await inTx(server.deps.db, async (tx) => {
        await recordLeadFieldsAsFactsInTx(tx, { ...scope, fields: { name: "Maria" } });
        await upsertDeskFactInTx(tx, {
          ...scope,
          kind: "preference",
          factKey: "floor",
          valueText: "andar alto",
        });
        await upsertDeskFactInTx(tx, {
          ...scope,
          kind: "constraint",
          factKey: "pets",
          valueText: "tem um cachorro",
        });
        await upsertDeskFactInTx(tx, {
          ...scope,
          kind: "asked_question",
          factKey: "budget",
          valueText: "Qual é o seu orçamento?",
        });
      });

      const clean = "Olá, Maria! Como posso te ajudar com o apartamento?";
      await t.inbound("Quero ver um apartamento", (_req, step) =>
        says(step === 0 ? "Olá! Qual é o seu nome?" : clean),
      );

      expect(capturedRequests).toHaveLength(2);
      const [first, retry] = capturedRequests;
      const opening = openingText(first);
      expect(opening).toContain("name: Maria");
      const block = /<conversation_facts>\n([\s\S]*?)\n<\/conversation_facts>/.exec(opening)?.[1] ?? "";
      for (const part of ["andar alto", "tem um cachorro", "Qual é o seu orçamento?"])
        expect(block).toContain(part);
      for (const req of [first, retry]) {
        expect(req?.system).toBe(baseline?.system ?? "missing");
        expect(req?.cacheTtl).toBe("1h");
        expect(JSON.stringify(req?.system)).not.toContain("conversation_facts");
        expect(JSON.stringify(req?.system)).not.toContain("andar alto");
      }
      expect(retry?.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
      expect(retry?.messages[0]).toEqual(first?.messages[0]);
      const guidance = textOf(retry?.messages.at(-1)?.content);
      expect(guidance).toContain("name");
      expect(guidance).toContain("Maria");

      const outbound = await t.msgsOf(cid, "outbound");
      expect(outbound.map((m) => m.body)).toEqual(["Olá! Estou por aqui.", clean]);
      const { turn, attempts } = await t.lastTurn(cid);
      expect(turn.outcomeKind).toBe("replied");
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.metaJson.repeatedQuestion).toMatchObject({
        detected: true,
        retried: true,
        resolved: true,
        matchedKeys: ["name"],
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "a reply that still repeats after the retry is delivered and recorded, never silenced",
    async () => {
      const t = await setupDesk();
      const cid = await t.inbound("Oi", () => says("Olá! Estou por aqui."));
      const scope = await t.scopeOf(cid);
      await inTx(server.deps.db, (tx) =>
        recordLeadFieldsAsFactsInTx(tx, { ...scope, fields: { email: "maria@example.com" } }),
      );
      await t.inbound("Quero uma proposta", () => says("Qual é o seu e-mail?"));

      expect(capturedRequests).toHaveLength(2);
      const reply = (await t.msgsOf(cid, "outbound")).at(-1);
      expect(reply?.body).toBe("Qual é o seu e-mail?");
      expect(reply?.deliveryStatus).toBe("sent");
      const { turn, attempts } = await t.lastTurn(cid);
      expect(turn.status).toBe("done");
      expect(turn.outcomeKind).toBe("replied");
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.metaJson).toEqual({
        signals: ["repeated_question_detected"],
        repeatedQuestion: {
          detected: true,
          retried: true,
          resolved: false,
          matchedKeys: ["email"],
          reasons: ["known_fact:email"],
        },
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "a person's reply records the question it asked",
    async () => {
      const t = await setupDesk();
      const cid = await t.inbound("Oi", () => says("Olá! Estou por aqui."));
      const body = "Qual é o seu telefone para contato?";
      const sent = await call(t.admin, "POST", `${t.w}/desk/conversations/${cid}/messages`, {
        direction: "outbound",
        body,
      });
      expect(sent.status).toBe(201);
      await settle(server);
      const msg = (await t.msgsOf(cid, "outbound")).find((m) => m.body === body);
      expect(await factRows(server.deps.db, cid)).toMatchObject([
        {
          kind: "asked_question",
          factKey: "phone",
          valueText: body,
          status: "active",
          askedCount: 1,
          sourceMessageId: msg?.id ?? "missing",
          sourceTurnId: null,
        },
      ]);
    },
    SERVER_TEST_MS,
  );
});

describe.skipIf(!TEST_POSTGRES_URL)(
  TEST_POSTGRES_URL ? "desk facts on Postgres" : `desk facts on Postgres (skipped: ${NO_POSTGRES})`,
  () => {
    test(
      "parallel connections keep one active row and every increment",
      async () => {
        const opened = await openDb({ kind: "postgres", url: await testDatabaseUrl("desk_facts") });
        try {
          const { db } = opened;
          const scope: ConversationScope = {
            workspaceId: newId("ws"),
            bridgeId: newId("eb"),
            conversationId: newId("ec"),
            destinationEpoch: 1,
          };
          await db.insert(schema.workspaces).values({ id: scope.workspaceId, name: "Facts" });
          await db.insert(schema.externalBridges).values({
            id: scope.bridgeId,
            workspaceId: scope.workspaceId,
            platform: "whatsapp",
            provider: "uazapi",
            label: "Facts",
            sealedSecrets: "sealed",
            webhookSecretHash: "hash",
          });
          await db.insert(externalConversations).values({
            id: scope.conversationId,
            workspaceId: scope.workspaceId,
            bridgeId: scope.bridgeId,
            platform: "whatsapp",
            destinationEpoch: 1,
            externalKey: "k1",
            contactHandle: "h1",
          });
          await expectConcurrentUpsertsKeepOneActiveRow(db, scope);
        } finally {
          await opened.close();
        }
      },
      SERVER_TEST_MS,
    );
  },
);
