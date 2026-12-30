import { describe, expect, test } from "bun:test";
import { DeskToolset, MAX_STEPS, runDeskTurn } from "@vanr/desk-runtime";
import { ModelError, type ModelEvent, type ModelRequest, type Usage } from "@vanr/engine/models/types";
import {
  buildRepeatedQuestionAttemptMeta,
  type DeskConversationFacts,
  detectRepeatedQuestion,
  extractAskedQuestions,
  formatDeskFactsContext,
  normalizeDeskFactKey,
} from "./facts-extract";

type TurnEvent = Extract<ModelEvent, { type: "turn" }>;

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

const factsOf = (over: Partial<DeskConversationFacts> = {}): DeskConversationFacts => ({
  leadFields: {},
  preferences: [],
  constraints: [],
  askedQuestions: [],
  ...over,
});

const noSource = { sourceMessageId: null, sourceTurnId: null };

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
    expect(normalizeDeskFactKey("constructor")).toBe("constructor");
    expect(normalizeDeskFactKey("__proto__")).toBe("proto");
    expect(normalizeDeskFactKey("toString")).toBe("tostring");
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
    expect(keys("Como você se chama?")).toEqual(["name"]);
    expect(keys("Qual o seu número?")).toEqual(["phone"]);
    expect(keys("What is your number?")).toEqual(["phone"]);
    expect(keys("Qual o seu número de telefone?")).toEqual(["phone"]);
    expect(keys("Qual o seu número de contato?")).toEqual(["phone"]);
    expect(keys("Qual o seu número de pedido?")).not.toContain("phone");
    expect(keys("What is your order number?")).not.toContain("phone");
    expect(keys("What is your number of bedrooms?")).toEqual(["bedrooms"]);
    expect(keys("Can I send the quote by email?")).not.toContain("email");
    expect(keys("Can I send the quote to your email?")).not.toContain("email");
    expect(keys("Posso mandar o orçamento por WhatsApp?")).not.toContain("phone");
    expect(keys("Posso mandar o orçamento por WhatsApp?")).not.toContain("budget");
    expect(keys("Posso enviar o orçamento no seu WhatsApp?")).not.toContain("phone");
    expect(keys("Posso enviar o orçamento no seu WhatsApp?")).not.toContain("budget");
    expect(keys("Can you send your phone number by email?")).toEqual(["phone"]);
    expect(keys("Can you send your phone number to your email?")).toEqual(["phone"]);
    expect(keys("Qual o seu número de pedido?", ["numero_pedido"])).toEqual(["numero_pedido"]);
    expect(keys("Qual é o seu orçamento?")).toEqual(["budget"]);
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

  const runWith = async (
    plan: (req: ModelRequest, step: number) => TurnEvent | Promise<TurnEvent>,
    grantedCalls: number,
    opts?: {
      rewriteTimeoutMs?: number;
      rewriteDeadlineAtMs?: number;
      rewriteReserveMs?: number;
      signal?: AbortSignal;
      processes?: readonly { key: string; name: string; description: string }[];
      onReserve?: (step: number) => Promise<void> | void;
    },
  ) => {
    let calls = 0;
    let reserves = 0;
    const requests: ModelRequest[] = [];
    const settled: Usage[] = [];
    let released = 0;
    const result = await runDeskTurn({
      provider: {
        kind: "anthropic",
        keySource: "workspace",
        async *stream(req: ModelRequest): AsyncIterable<ModelEvent> {
          requests.push(req);
          yield await plan(req, calls++);
        },
      },
      model: "claude-haiku-5-5",
      prefix: { system: "Prefix", tokens: 1, cacheTtl: "1h" },
      tools: new DeskToolset({
        ports: {},
        leadFields: ["name"],
        processes: opts?.processes ? [...opts.processes] : [],
      }),
      history: [],
      batch: [{ id: "em_1", text: "Oi", at: new Date() }],
      stage: "greeting",
      checkReply: (replyText) =>
        detectRepeatedQuestion({ replyText, facts: factsOf({ leadFields: { email: "maria@example.com" } }) }),
      reserve: async (_req, step) => {
        reserves++;
        await opts?.onReserve?.(step);
        return step < grantedCalls
          ? {
              settle: async (u) => {
                settled.push(u);
              },
              release: async () => {
                released++;
              },
            }
          : null;
      },
      signal: opts?.signal ?? new AbortController().signal,
      rewriteTimeoutMs: opts?.rewriteTimeoutMs,
      rewriteDeadlineAtMs: opts?.rewriteDeadlineAtMs,
      rewriteReserveMs: opts?.rewriteReserveMs,
      maxSteps: MAX_STEPS,
    });
    return {
      calls,
      reserves,
      requests,
      settled,
      get released() {
        return released;
      },
      result,
    };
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
      retried: false,
      resolved: false,
      matchedKeys: ["email"],
    });
  });

  test("rewrite is text-only and rejects terminal and non-terminal tool calls without mutations", async () => {
    const toolCases: TurnEvent[] = [
      {
        type: "turn",
        content: [
          {
            type: "tool_use",
            id: "nr_1",
            name: "no_reply",
            input: { reason: "duplicate_followup", summary: "Skip" },
          },
        ],
        raw: null,
        stop: "tool_use",
        usage: defaultUsage,
      },
      {
        type: "turn",
        content: [
          {
            type: "tool_use",
            id: "pr_1",
            name: "trigger_sector_process",
            input: { process: "quote", summary: "Quote" },
          },
        ],
        raw: null,
        stop: "tool_use",
        usage: defaultUsage,
      },
      savesLead("sl_1", "name", "Override"),
    ];
    for (const toolReply of toolCases) {
      const { calls, requests, result } = await runWith(
        (_req, step) => (step === 0 ? says("Qual é o seu e-mail?") : toolReply),
        Number.POSITIVE_INFINITY,
        { processes: [{ key: "quote", name: "Quote", description: "Create quote" }] },
      );
      expect(calls).toBe(2);
      expect(requests[1]?.tools).toEqual([]);
      expect(result.outcome).toEqual({ kind: "replied", text: "Qual é o seu e-mail?" });
      expect(result.leadFields).toEqual({});
      expect(result.toolCalls).toEqual([]);
      expect(result.repeatedQuestion).toMatchObject({
        detected: true,
        retried: true,
        resolved: false,
        matchedKeys: ["email"],
      });
    }
  });

  test("rewrite preserves draft on provider error and local timeout, settles usage, and honors outer abort", async () => {
    const errRun = await runWith((_req, step) => {
      if (step === 0) return says("Qual é o seu e-mail?");
      throw new Error("Service unavailable");
    }, Number.POSITIVE_INFINITY);
    expect(errRun.calls).toBe(2);
    expect(errRun.result.outcome).toEqual({ kind: "replied", text: "Qual é o seu e-mail?" });
    expect(errRun.result.rewriteError).toBeInstanceOf(Error);
    expect(errRun.result.usage).toEqual({
      inputTokens: 80,
      cachedTokens: 0,
      cacheWriteTokens: 20,
      outputTokens: 20,
    });
    expect(errRun.settled).toEqual([defaultUsage]);
    expect(errRun.released).toBe(1);
    expect(errRun.result.repeatedQuestion).toMatchObject({
      detected: true,
      retried: true,
      resolved: false,
    });

    const timeoutRun = await runWith(
      (req, step) => {
        if (step === 0) return says("Qual é o seu e-mail?");
        return new Promise<TurnEvent>((_resolve, reject) => {
          req.signal.addEventListener("abort", () => reject(req.signal.reason), { once: true });
        });
      },
      Number.POSITIVE_INFINITY,
      { rewriteTimeoutMs: 20 },
    );
    expect(timeoutRun.calls).toBe(2);
    expect(timeoutRun.result.outcome).toEqual({ kind: "replied", text: "Qual é o seu e-mail?" });
    expect(timeoutRun.result.rewriteError).toBeDefined();
    expect(timeoutRun.released).toBe(1);
    expect(timeoutRun.result.repeatedQuestion).toMatchObject({
      detected: true,
      retried: true,
      resolved: false,
    });

    const controller = new AbortController();
    await expect(
      runWith(
        (req, step) => {
          if (step === 0) return says("Qual é o seu e-mail?");
          controller.abort(new Error("superseded"));
          throw req.signal.reason ?? new Error("superseded");
        },
        Number.POSITIVE_INFINITY,
        { signal: controller.signal },
      ),
    ).rejects.toThrow("superseded");
  });

  test("rewrite skips when remaining deadline minus reserve is insufficient and bounds stalled rewrites", async () => {
    const skipped = await runWith(() => says("Qual é o seu e-mail?"), Number.POSITIVE_INFINITY, {
      rewriteDeadlineAtMs: Date.now() + 280,
      rewriteReserveMs: 250,
    });
    expect(skipped.reserves).toBe(1);
    expect(skipped.calls).toBe(1);
    expect(skipped.result.outcome).toEqual({ kind: "replied", text: "Qual é o seu e-mail?" });
    expect(skipped.result.rewriteError).toBeUndefined();
    expect(skipped.result.usage).toEqual({
      inputTokens: 80,
      cachedTokens: 0,
      cacheWriteTokens: 20,
      outputTokens: 20,
    });
    expect(skipped.result.repeatedQuestion).toMatchObject({
      detected: true,
      retried: false,
      resolved: false,
      matchedKeys: ["email"],
    });

    const slowReserveSkipped = await runWith(() => says("Qual é o seu e-mail?"), Number.POSITIVE_INFINITY, {
      rewriteDeadlineAtMs: Date.now() + 450,
      rewriteReserveMs: 250,
      onReserve: async (step) => {
        if (step === 1) await Bun.sleep(180);
      },
    });
    expect(slowReserveSkipped.reserves).toBe(2);
    expect(slowReserveSkipped.calls).toBe(1);
    expect(slowReserveSkipped.released).toBe(1);
    expect(slowReserveSkipped.result.outcome).toEqual({ kind: "replied", text: "Qual é o seu e-mail?" });
    expect(slowReserveSkipped.result.rewriteError).toBeUndefined();
    expect(slowReserveSkipped.result.repeatedQuestion).toMatchObject({
      detected: true,
      retried: false,
      resolved: false,
    });

    const stalledReserveStartedAt = Date.now();
    const stalledReserve = await runWith(() => says("Qual é o seu e-mail?"), Number.POSITIVE_INFINITY, {
      rewriteDeadlineAtMs: stalledReserveStartedAt + 350,
      rewriteReserveMs: 250,
      onReserve: async (step) => {
        if (step === 1) await Bun.sleep(240);
      },
    });
    expect(Date.now() - stalledReserveStartedAt).toBeLessThan(200);
    expect(stalledReserve.reserves).toBe(2);
    expect(stalledReserve.calls).toBe(1);
    expect(stalledReserve.result.outcome).toEqual({ kind: "replied", text: "Qual é o seu e-mail?" });
    expect(stalledReserve.result.rewriteError).toBeUndefined();
    expect(stalledReserve.result.repeatedQuestion).toMatchObject({
      detected: true,
      retried: false,
      resolved: false,
    });
    await Bun.sleep(260);
    expect(stalledReserve.released).toBe(1);

    const startedAt = Date.now();
    const bounded = await runWith(
      (req, step) => {
        if (step === 0) return says("Qual é o seu e-mail?");
        return new Promise<TurnEvent>((_resolve, reject) => {
          req.signal.addEventListener("abort", () => reject(req.signal.reason), { once: true });
        });
      },
      Number.POSITIVE_INFINITY,
      {
        rewriteTimeoutMs: 10_000,
        rewriteDeadlineAtMs: startedAt + 350,
        rewriteReserveMs: 250,
      },
    );
    expect(Date.now() - startedAt).toBeLessThan(260);
    expect(bounded.calls).toBe(2);
    expect(bounded.result.outcome).toEqual({ kind: "replied", text: "Qual é o seu e-mail?" });
    expect(bounded.result.rewriteError).toBeDefined();
    expect(bounded.released).toBe(1);
    expect(bounded.result.repeatedQuestion).toMatchObject({
      detected: true,
      retried: true,
      resolved: false,
    });
  });

  test("truncated rewrite returns saved draft immediately with only two calls", async () => {
    const maxTokensRun = await runWith(
      (_req, step) =>
        step === 0
          ? says("Qual é o seu e-mail?")
          : {
              type: "turn",
              content: [{ type: "text", text: "Cut off" }],
              raw: null,
              stop: "max_tokens",
              usage: defaultUsage,
            },
      Number.POSITIVE_INFINITY,
    );
    expect(maxTokensRun.calls).toBe(2);
    expect(maxTokensRun.result.outcome).toEqual({ kind: "replied", text: "Qual é o seu e-mail?" });
    expect(maxTokensRun.result.rewriteError).toBeUndefined();
    expect(maxTokensRun.result.repeatedQuestion).toMatchObject({
      detected: true,
      retried: true,
      resolved: false,
    });

    const truncatedErrRun = await runWith((_req, step) => {
      if (step === 0) return says("Qual é o seu e-mail?");
      throw new ModelError("invalid_tool_input", "cut at max_tokens", defaultUsage, true);
    }, Number.POSITIVE_INFINITY);
    expect(truncatedErrRun.calls).toBe(2);
    expect(truncatedErrRun.result.outcome).toEqual({ kind: "replied", text: "Qual é o seu e-mail?" });
    expect(truncatedErrRun.result.rewriteError).toBeUndefined();
    expect(truncatedErrRun.settled).toEqual([defaultUsage, defaultUsage]);
    expect(truncatedErrRun.result.repeatedQuestion).toMatchObject({
      detected: true,
      retried: true,
      resolved: false,
    });
  });
});
