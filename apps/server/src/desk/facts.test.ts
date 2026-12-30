import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type * as T from "@vanr/contract";
import { type Db, openDb, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import {
  type ModelContent,
  ModelError,
  type ModelEvent,
  type ModelProvider,
  type ModelRequest,
  type Usage,
} from "@vanr/engine/models/types";
import { and, asc, eq } from "drizzle-orm";
import { seedDeskSector } from "../../test/desk-kit";
import { SERVER_TEST_MS, settle, signedIn, startTestServer } from "../../test/harness";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "../../test/postgres";
import { call, ws } from "../../test/route-calls";
import { seedWorkspace } from "../../test/seed";
import { bindDeskRuntime, deskKnownLeadFields, resetDeskRuntimeForTest } from "../integrations/desk-compiler";
import type { RunningServer } from "../server";
import {
  type DeskConversationFacts,
  detectRepeatedQuestion,
  loadConversationDeskFacts,
  loadDeskKnownLeadFields,
  recordLeadFieldsAsFactsInTx,
  recordOutboundAskedQuestionsInTx,
  upsertDeskFactInTx,
} from "./facts";
import { configureDeskTurnLimitsForTest } from "./turns";

const {
  deskCredentialHealth,
  deskFacts,
  deskTurnAttempts,
  deskTurns,
  domainEvents,
  externalConversations,
  externalMessages,
} = schema;

type TurnEvent = Extract<ModelEvent, { type: "turn" }>;
type TurnPlan = (req: ModelRequest, step: number) => TurnEvent | Promise<TurnEvent>;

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
      yield await activePlan(req, req.messages.filter((m) => m.role === "assistant").length);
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
    configureDeskTurnLimitsForTest();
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
        (_, i): Record<string, string> => ({ [`custom_${i + 1}`]: `value ${i + 1}` }),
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
    "a person's reply records the question it asked and clears stale AI turn attribution",
    async () => {
      const t = await setupDesk();
      const cid = await t.inbound("Oi", () => says("Qual é o seu telefone?"));
      const aiMsg = (await t.msgsOf(cid, "outbound"))[0];
      const aiTurn = (await t.lastTurn(cid)).turn;
      expect(await factRows(server.deps.db, cid)).toMatchObject([
        {
          kind: "asked_question",
          factKey: "phone",
          status: "active",
          askedCount: 1,
          sourceMessageId: aiMsg?.id ?? "missing",
          sourceTurnId: aiTurn.id,
        },
      ]);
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
          askedCount: 2,
          sourceMessageId: msg?.id ?? "missing",
          sourceTurnId: null,
        },
      ]);
      const scope = await t.scopeOf(cid);
      await inTx(server.deps.db, (tx) =>
        upsertDeskFactInTx(tx, {
          ...scope,
          kind: "asked_question",
          factKey: "phone",
          valueText: body,
          sourceMessageId: null,
          sourceTurnId: null,
        }),
      );
      expect(await factRows(server.deps.db, cid)).toMatchObject([
        { sourceMessageId: msg?.id ?? "missing", sourceTurnId: null },
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "undelivered asked questions are reconstructed strictly from visible outbound messages",
    async () => {
      const t = await setupDesk();
      const cid = await t.inbound("Oi", () => says("Olá! Estou por aqui."));
      const scope = await t.scopeOf(cid);
      const insertOutbound = async (
        status: "sent" | "failed" | "revoked" | "ambiguous",
        body: string,
        createdAt: Date,
      ) => {
        const id = newId("em");
        await server.deps.db.insert(externalMessages).values({
          id,
          workspaceId: scope.workspaceId,
          conversationId: scope.conversationId,
          bridgeId: scope.bridgeId,
          destinationEpoch: scope.destinationEpoch,
          direction: "outbound",
          senderType: "agent",
          body,
          deliveryStatus: status,
          createdAt,
        });
        return id;
      };
      const base = Date.now() - 10_000;
      const [sentBudgetId, failedBudgetId, failedEmailId, revokedEmailId, ambiguousCityId] =
        await Promise.all([
          insertOutbound("sent", "Qual é o seu orçamento?", new Date(base + 1000)),
          insertOutbound("failed", "Qual é o seu orçamento atual?", new Date(base + 2000)),
          insertOutbound("failed", "Qual é o seu e-mail?", new Date(base + 3000)),
          insertOutbound("revoked", "Qual é o seu melhor e-mail?", new Date(base + 4000)),
          insertOutbound("ambiguous", "Qual é a sua cidade?", new Date(base + 5000)),
        ]);
      const aiTurn = (await t.lastTurn(cid)).turn;
      await inTx(server.deps.db, async (tx) => {
        await upsertDeskFactInTx(tx, {
          ...scope,
          kind: "asked_question",
          factKey: "budget",
          valueText: "Qual é o seu orçamento?",
          askedCount: 1,
          sourceMessageId: sentBudgetId,
          sourceTurnId: aiTurn.id,
        });
        await upsertDeskFactInTx(tx, {
          ...scope,
          kind: "asked_question",
          factKey: "budget",
          valueText: "Qual é o seu orçamento atual?",
          askedCount: 1,
          sourceMessageId: failedBudgetId,
          sourceTurnId: aiTurn.id,
        });
        await upsertDeskFactInTx(tx, {
          ...scope,
          kind: "asked_question",
          factKey: "email",
          valueText: "Qual é o seu e-mail?",
          askedCount: 1,
          sourceMessageId: failedEmailId,
        });
        await upsertDeskFactInTx(tx, {
          ...scope,
          kind: "asked_question",
          factKey: "email",
          valueText: "Qual é o seu melhor e-mail?",
          askedCount: 1,
          sourceMessageId: revokedEmailId,
        });
        await upsertDeskFactInTx(tx, {
          ...scope,
          kind: "asked_question",
          factKey: "city",
          valueText: "Qual é a sua cidade?",
          askedCount: 1,
          sourceMessageId: ambiguousCityId,
        });
        await upsertDeskFactInTx(tx, {
          ...scope,
          kind: "asked_question",
          factKey: "company",
          valueText: "Qual é a sua empresa?",
          askedCount: 1,
          sourceMessageId: null,
        });
      });

      const facts = await loadConversationDeskFacts(server.deps.db, t.workspaceId, cid);
      expect(facts.askedQuestions.map((q) => [q.key, q.askedCount]).sort()).toEqual([
        ["budget", 1],
        ["company", 1],
      ]);
      const budget = facts.askedQuestions.find((q) => q.key === "budget");
      expect(budget).toMatchObject({
        key: "budget",
        question: "Qual é o seu orçamento?",
        askedCount: 1,
        sourceMessageId: sentBudgetId,
        sourceTurnId: null,
      });
      expect(detectRepeatedQuestion({ replyText: "Qual é o seu e-mail?", facts }).repeated).toBe(false);
      expect(detectRepeatedQuestion({ replyText: "Qual é a sua cidade?", facts }).repeated).toBe(false);
      expect(detectRepeatedQuestion({ replyText: "Qual é o seu orçamento?", facts }).repeated).toBe(true);
      expect(detectRepeatedQuestion({ replyText: "Qual é a sua empresa?", facts }).repeated).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "rewrite provider error keeps original draft, preserves billed usage, and records credential health",
    async () => {
      const t = await setupDesk();
      const cid = await t.inbound("Oi", () => says("Olá! Estou por aqui."));
      const scope = await t.scopeOf(cid);
      await inTx(server.deps.db, (tx) =>
        recordLeadFieldsAsFactsInTx(tx, { ...scope, fields: { email: "maria@example.com" } }),
      );
      await t.inbound("Quero orçamento", (_req, step) => {
        if (step === 0) return says("Qual é o seu e-mail?");
        throw new ModelError("overloaded", "503 Service unavailable", defaultUsage);
      });
      const reply = (await t.msgsOf(cid, "outbound")).at(-1);
      expect(reply?.body).toBe("Qual é o seu e-mail?");
      expect(reply?.deliveryStatus).toBe("sent");
      const { turn, attempts } = await t.lastTurn(cid);
      expect(turn.outcomeKind).toBe("replied");
      expect(attempts[0]?.inputTokens).toBe(defaultUsage.inputTokens * 2);
      expect(attempts[0]?.metaJson.repeatedQuestion).toMatchObject({
        detected: true,
        retried: true,
        resolved: false,
        matchedKeys: ["email"],
      });
      const healthRows = await server.deps.db
        .select()
        .from(deskCredentialHealth)
        .where(eq(deskCredentialHealth.workspaceId, t.workspaceId));
      expect(healthRows[0]).toMatchObject({
        consecutiveFailures: 1,
        lastErrorCode: "overloaded",
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "worker skips or bounds rewrite before tight turnTimeoutMs and delivers original draft as done",
    async () => {
      const t = await setupDesk();
      const cid = await t.inbound("Oi", () => says("Olá! Estou por aqui."));
      const scope = await t.scopeOf(cid);
      await inTx(server.deps.db, (tx) =>
        recordLeadFieldsAsFactsInTx(tx, { ...scope, fields: { email: "maria@example.com" } }),
      );
      configureDeskTurnLimitsForTest({ turnTimeoutMs: 1_500 });
      try {
        await t.inbound("Quero orçamento", async (req, step) => {
          if (step === 0) {
            await Bun.sleep(1_200);
            return says("Qual é o seu e-mail?");
          }
          return await new Promise<TurnEvent>((_resolve, reject) => {
            req.signal.addEventListener("abort", () => reject(req.signal.reason), { once: true });
          });
        });
        expect(capturedRequests).toHaveLength(1);
        let reply = (await t.msgsOf(cid, "outbound")).at(-1);
        expect(reply?.body).toBe("Qual é o seu e-mail?");
        expect(reply?.deliveryStatus).toBe("sent");
        let last = await t.lastTurn(cid);
        expect(last.turn.status).toBe("done");
        expect(last.turn.outcomeKind).toBe("replied");
        expect(last.attempts[0]?.inputTokens).toBe(defaultUsage.inputTokens);
        expect(last.attempts[0]?.metaJson.repeatedQuestion).toMatchObject({
          detected: true,
          retried: false,
          resolved: false,
          matchedKeys: ["email"],
        });

        await t.inbound("Ainda aguardo", async (req, step) => {
          if (step === 0) {
            await Bun.sleep(820);
            return says("Qual é o seu e-mail?");
          }
          return await new Promise<TurnEvent>((_resolve, reject) => {
            req.signal.addEventListener("abort", () => reject(req.signal.reason), { once: true });
          });
        });
        expect(capturedRequests).toHaveLength(2);
        reply = (await t.msgsOf(cid, "outbound")).at(-1);
        expect(reply?.body).toBe("Qual é o seu e-mail?");
        expect(reply?.deliveryStatus).toBe("sent");
        last = await t.lastTurn(cid);
        expect(last.turn.status).toBe("done");
        expect(last.turn.outcomeKind).toBe("replied");
        expect(last.attempts[0]?.inputTokens).toBe(defaultUsage.inputTokens);
        expect(last.attempts[0]?.metaJson.repeatedQuestion).toMatchObject({
          detected: true,
          retried: true,
          resolved: false,
          matchedKeys: ["email"],
        });
      } finally {
        configureDeskTurnLimitsForTest();
      }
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
