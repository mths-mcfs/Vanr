import { describe, expect, test } from "bun:test";
import { MAX_PREFIX_TOKENS, PrefixTooLargeError } from "@vanr/desk-runtime";
import { PRICES } from "@vanr/engine/models/prices";
import {
  DESK_CACHE_WRITE_FACTOR,
  DESK_ESTIMATE_BYTES_PER_TOKEN,
  deskStepEstimateUsd,
} from "../integrations/desk-turn-helpers";
import {
  buildDeskTurnContext,
  classifyDeskSource,
  DEFAULT_DESK_GAP_REPLY,
  DEFAULT_DESK_HANDOFF_REPLY,
  DEFAULT_DESK_PROCESS_REPLY,
  deskConfigBody,
  deskOutcomeReply,
  deskSourceRiskReasons,
  evaluateExternalFaqBudget,
  formatLocalIso,
  freeSlotsInWindows,
  localBusinessWindows,
  prefixTooLargeOutcome,
  resolveDeskPrefixLimit,
  resolveDeskTimezone,
} from "./context";

describe("desk context & guardrails", () => {
  test("resolves timezone with bridge override, workspace fallback, and UTC default", () => {
    expect(resolveDeskTimezone({ timezone: "America/Sao_Paulo" }, "UTC")).toBe("America/Sao_Paulo");
    expect(
      resolveDeskTimezone(
        {
          timezone: "UTC",
          businessHours: { timezone: "America/New_York", start: "09:00", end: "17:00" },
        },
        "America/Sao_Paulo",
      ),
    ).toBe("America/New_York");
    expect(resolveDeskTimezone({}, "America/Sao_Paulo")).toBe("America/Sao_Paulo");
    expect(resolveDeskTimezone({ timezone: "Not/A_Zone" }, "Invalid/Zone")).toBe("UTC");
  });

  test("validates new deskConfig guardrail fields and rejects invalid values", () => {
    expect(
      deskConfigBody.safeParse({
        timezone: "America/Sao_Paulo",
        businessHours: { days: ["MO", "TU", "WE"], start: "09:00", end: "18:00" },
        processReplyTemplate: "Recebemos sua solicitacao.",
        handoffFallbackText: "Transferindo para um atendente humano.",
        gapFallbackText: "Vou confirmar com a equipe e retorno.",
        prefixTokenLimit: 6_000,
      }).success,
    ).toBe(true);

    const invalidCases: Record<string, unknown>[] = [
      { timezone: "Mars/Olympus" },
      { businessHours: { start: "18:00", end: "09:00" } },
      { businessHours: { start: "25:00", end: "26:00" } },
      { businessHours: { days: ["MO", "MO"], start: "09:00", end: "18:00" } },
      { processReplyTemplate: "   " },
      { processReplyTemplate: "bad\0text" },
      { handoffFallbackText: "   " },
      { handoffFallbackText: "bad\0handoff" },
      { gapFallbackText: "   " },
      { gapFallbackText: "bad\0gap" },
      { prefixTokenLimit: 100 },
      { prefixTokenLimit: MAX_PREFIX_TOKENS + 1 },
    ];
    for (const bad of invalidCases) expect(deskConfigBody.safeParse(bad).success).toBe(false);
    const badTz = deskConfigBody.safeParse({ timezone: "Mars/Olympus" });
    expect(badTz.success ? "" : badTz.error.issues[0]?.message).toBe("is not a valid timezone");
  });

  test("builds dynamic turn context with local date, weekday, timezone and open/closed status", () => {
    const tuesdayOpen = new Date("2026-12-29T15:30:00.000Z");
    const open = buildDeskTurnContext(tuesdayOpen, {}, "America/Sao_Paulo");
    expect(open).toEqual({
      nowIso: "2026-12-29T12:30:00-03:00",
      localDateTime: "2026-12-29 12:30",
      weekday: "Tuesday",
      timezone: "America/Sao_Paulo",
      businessHours: { days: ["MO", "TU", "WE", "TH", "FR"], start: "08:00", end: "18:00" },
      isWithinBusinessHours: true,
    });

    const tuesdayNight = new Date("2026-12-29T23:30:00.000Z");
    const closed = buildDeskTurnContext(tuesdayNight, {}, "America/Sao_Paulo");
    expect(closed.localDateTime).toBe("2026-12-29 20:30");
    expect(closed.isWithinBusinessHours).toBe(false);

    const sundayMidday = new Date("2026-12-27T15:00:00.000Z");
    expect(buildDeskTurnContext(sundayMidday, {}, "America/Sao_Paulo").isWithinBusinessHours).toBe(false);
  });

  test("clamps calendar availability to local business hours and never offers madrugada slots", () => {
    const now = new Date("2026-12-28T10:00:00.000Z");
    const { timezone, windows } = localBusinessWindows(
      "2026-12-29",
      "2026-12-29",
      now,
      { businessHours: { days: ["MO", "TU", "WE", "TH", "FR"], start: "09:00", end: "17:00" } },
      "America/Sao_Paulo",
    );
    expect(timezone).toBe("America/Sao_Paulo");
    expect(windows).toEqual([
      {
        start: new Date("2026-12-29T12:00:00.000Z"),
        end: new Date("2026-12-29T20:00:00.000Z"),
      },
    ]);
    const busy = [{ start: new Date("2026-12-29T13:00:00.000Z"), end: new Date("2026-12-29T14:00:00.000Z") }];
    const slots = freeSlotsInWindows(busy, windows, 30 * 60_000, 50, timezone);
    expect(slots).toEqual([
      { start: "2026-12-29T09:00:00-03:00", end: "2026-12-29T10:00:00-03:00" },
      { start: "2026-12-29T11:00:00-03:00", end: "2026-12-29T17:00:00-03:00" },
    ]);
    for (const s of slots) {
      expect(s.start).not.toContain("T03:");
      expect(s.start).not.toContain("T00:");
    }

    const weekend = localBusinessWindows("2026-12-26", "2026-12-27", now, {}, "America/Sao_Paulo");
    expect(weekend.windows).toEqual([]);
    expect(formatLocalIso(new Date("2026-12-29T12:00:00.000Z"), "UTC")).toBe("2026-12-29T12:00:00.000Z");
  });

  test("handles DST fall-back and spring-forward without exposing closed local hours", () => {
    const fallBackMid = localBusinessWindows(
      "2027-11-07",
      "2027-11-07",
      new Date("2027-11-07T06:05:00.000Z"),
      { timezone: "America/New_York", businessHours: { days: ["SU"], start: "01:30", end: "03:00" } },
    );
    expect(fallBackMid.windows).toEqual([
      {
        start: new Date("2027-11-07T06:30:00.000Z"),
        end: new Date("2027-11-07T08:00:00.000Z"),
      },
    ]);
    const fallBackSlots = freeSlotsInWindows([], fallBackMid.windows, 30 * 60_000, 10, fallBackMid.timezone);
    expect(fallBackSlots).toEqual([{ start: "2027-11-07T01:30:00-05:00", end: "2027-11-07T03:00:00-05:00" }]);

    const fallBackFull = localBusinessWindows(
      "2027-11-07",
      "2027-11-07",
      new Date("2027-11-07T04:00:00.000Z"),
      { timezone: "America/New_York", businessHours: { days: ["SU"], start: "01:30", end: "03:00" } },
    );
    expect(fallBackFull.windows).toEqual([
      {
        start: new Date("2027-11-07T05:30:00.000Z"),
        end: new Date("2027-11-07T06:00:00.000Z"),
      },
      {
        start: new Date("2027-11-07T06:30:00.000Z"),
        end: new Date("2027-11-07T08:00:00.000Z"),
      },
    ]);

    const springForward = localBusinessWindows(
      "2027-03-14",
      "2027-03-14",
      new Date("2027-03-14T05:00:00.000Z"),
      { timezone: "America/New_York", businessHours: { days: ["SU"], start: "01:30", end: "04:00" } },
    );
    expect(springForward.windows).toEqual([
      {
        start: new Date("2027-03-14T06:30:00.000Z"),
        end: new Date("2027-03-14T08:00:00.000Z"),
      },
    ]);
  });

  test("rounds slot starts up to whole seconds for non-UTC timezones after sub-second busy endings", () => {
    const slots = freeSlotsInWindows(
      [{ start: new Date("2026-12-29T10:00:00.000Z"), end: new Date("2026-12-29T10:45:00.950Z") }],
      [{ start: new Date("2026-12-29T09:00:00.000Z"), end: new Date("2026-12-29T12:00:00.000Z") }],
      30 * 60_000,
      10,
      "Europe/London",
    );
    expect(slots).toEqual([
      { start: "2026-12-29T09:00:00+00:00", end: "2026-12-29T10:00:00+00:00" },
      { start: "2026-12-29T10:45:01+00:00", end: "2026-12-29T12:00:00+00:00" },
    ]);
  });

  test("ignores model free text on triggered_process and uses configured or default template", () => {
    const triggered = {
      kind: "triggered_process" as const,
      process: "intake",
      summary: "Visit",
      fields: {},
      text: "Visita confirmada!",
    };
    expect(deskOutcomeReply(triggered, {})).toBe(DEFAULT_DESK_PROCESS_REPLY);
    expect(deskOutcomeReply(triggered, { processReplyTemplate: "Recebi seu pedido de visita." })).toBe(
      "Recebi seu pedido de visita.",
    );
    expect(
      deskOutcomeReply(
        { kind: "no_reply", reason: "acknowledgment_only", summary: "Thanks only", text: null },
        { handoffFallbackText: "Passando para o time." },
      ),
    ).toBeNull();
    expect(deskOutcomeReply(prefixTooLargeOutcome(new PrefixTooLargeError(9000, 8000)), {})).toBeNull();
  });

  test("delivers visible fallback text on handoff and gap when model produces no text", () => {
    const handoffEmpty = {
      kind: "handoff" as const,
      reason: "customer_request" as const,
      summary: "Wants human",
      text: null,
    };
    const handoffBlank = { ...handoffEmpty, text: "   " };
    const handoffWithText = { ...handoffEmpty, text: "Um atendente vai assumir agora." };
    const handoffBudget = { ...handoffEmpty, reason: "budget" as const };
    const gapEmpty = {
      kind: "gap" as const,
      question: "Entregam domingo?",
      summary: "Not in FAQ",
      text: null,
    };
    const gapWithText = { ...gapEmpty, text: "Vou verificar essa dúvida." };

    expect(deskOutcomeReply(handoffEmpty, {})).toBe(DEFAULT_DESK_HANDOFF_REPLY);
    expect(deskOutcomeReply(handoffBlank, {})).toBe(DEFAULT_DESK_HANDOFF_REPLY);
    expect(deskOutcomeReply(handoffEmpty, { handoffFallbackText: "Passando para o time." })).toBe(
      "Passando para o time.",
    );
    expect(deskOutcomeReply(handoffWithText, { handoffFallbackText: "Passando para o time." })).toBe(
      "Um atendente vai assumir agora.",
    );
    expect(deskOutcomeReply(handoffBudget, { handoffFallbackText: "Passando para o time." })).toBeNull();

    expect(deskOutcomeReply(gapEmpty, {})).toBe(DEFAULT_DESK_GAP_REPLY);
    expect(deskOutcomeReply(gapEmpty, { gapFallbackText: "Vou checar com nossa equipe." })).toBe(
      "Vou checar com nossa equipe.",
    );
    expect(deskOutcomeReply(gapWithText, { gapFallbackText: "Vou checar com nossa equipe." })).toBe(
      "Vou verificar essa dúvida.",
    );
  });

  test("calibrates 1h cache-write estimate conservatively without tripping longPrompt cliff on 8k FAQ", () => {
    const at = new Date("2026-12-29T12:00:00.000Z");
    const price = PRICES.at("claude-haiku-5-5", at);
    if (!price) throw new Error("missing haiku price");
    expect(DESK_ESTIMATE_BYTES_PER_TOKEN).toBe(3);
    expect(DESK_CACHE_WRITE_FACTOR).toBe(1.5);

    const faq8kPlusHistoryAndImages = 24_000 + 16_000 + 20_000;
    const estimate = deskStepEstimateUsd(
      { model: "claude-haiku-5-5", promptBytes: faq8kPlusHistoryAndImages, maxTokens: 1000, at },
      PRICES,
    );
    const realCold1h =
      (((faq8kPlusHistoryAndImages / 3) * price.cacheWrite1h + 1000 * price.output) * (price.usGeo ?? 1)) /
      1_000_000;
    expect(estimate).toBeGreaterThan(realCold1h);
    expect(estimate).toBeLessThan(0.01);

    const subCliff = deskStepEstimateUsd(
      { model: "claude-haiku-5-5", promptBytes: 208_214, maxTokens: 1000, at },
      PRICES,
    );
    expect(subCliff).toBeCloseTo(0.02345365, 6);
    expect(subCliff).toBeLessThan(0.03);

    const longPrompt = deskStepEstimateUsd(
      { model: "claude-haiku-5-5", promptBytes: 330_000, maxTokens: 1000, at },
      PRICES,
    );
    expect(longPrompt).toBeCloseTo(0.18425, 6);
    expect(longPrompt).toBeGreaterThan(0.18);
  });

  test("resolves model-aware prefix limit and evaluates FAQ budget warnings and overflows across sectors", () => {
    expect(resolveDeskPrefixLimit({ model: "claude-haiku-5-5", provider: {} }, {})).toBe(8_000);
    expect(
      resolveDeskPrefixLimit(
        { model: "small-local", provider: { contextWindowOf: () => 16_000 } },
        { prefixTokenLimit: 7_000 },
      ),
    ).toBe(4_000);

    const small = evaluateExternalFaqBudget({
      pages: [],
      candidate: { id: "p1", slug: "hours", title: "Hours", body: "9 to 5", sectorId: "sec_1" },
      limit: 1_000,
    });
    expect([small.warning, small.overBudget, small.overflowSectorIds]).toEqual([false, false, []]);

    const near = evaluateExternalFaqBudget({
      pages: [],
      candidate: {
        id: "p1",
        slug: "near",
        title: "Near",
        body: "a".repeat(1_850),
        sectorId: "sec_1",
      },
      limit: 1_000,
    });
    expect(near.warning).toBe(true);
    expect(near.overBudget).toBe(false);

    const globalOverflow = evaluateExternalFaqBudget({
      pages: [
        { id: "s1", slug: "sec-faq", title: "Sector FAQ", body: "x".repeat(1_800), sectorId: "sec_sales" },
      ],
      candidate: { id: "g1", slug: "global", title: "Global", body: "y".repeat(1_500), sectorId: null },
      limit: 1_000,
    });
    expect(globalOverflow.overBudget).toBe(true);
    expect(globalOverflow.overflowSectorIds).toEqual(["sec_sales"]);

    const baseWithoutPersona = evaluateExternalFaqBudget({
      pages: [],
      candidate: { id: "p1", slug: "fit", title: "Fit", body: "a".repeat(2_100), sectorId: "sec_1" },
      workspaceName: "Acme",
      sectors: [{ id: "sec_1", name: "Sales" }],
      bridges: [
        {
          sectorId: "sec_1",
          outboundPersona: { name: "Lia", tone: null },
          deskConfig: { prefixTokenLimit: 1_000 },
          model: "claude-haiku-5-5",
        },
      ],
    });
    const withLongTone = evaluateExternalFaqBudget({
      pages: [],
      candidate: { id: "p1", slug: "fit", title: "Fit", body: "a".repeat(2_100), sectorId: "sec_1" },
      workspaceName: "Acme",
      sectors: [{ id: "sec_1", name: "Sales" }],
      bridges: [
        {
          sectorId: "sec_1",
          outboundPersona: { name: "Lia", tone: "t".repeat(200) },
          deskConfig: { prefixTokenLimit: 1_000 },
          model: "claude-haiku-5-5",
        },
      ],
    });
    expect(baseWithoutPersona.overBudget).toBe(false);
    expect(withLongTone.overBudget).toBe(true);
    expect(withLongTone.overflowSectorIds).toEqual(["sec_1"]);

    const combinedOverflow = evaluateExternalFaqBudget({
      pages: [
        {
          id: "pol1",
          slug: "return-policy",
          title: "Return Policy",
          body: "p".repeat(1_800),
          sectorId: "sec_1",
          docKind: "policy",
        },
      ],
      candidate: {
        id: "faq1",
        slug: "hours",
        title: "Hours",
        body: "f".repeat(1_500),
        sectorId: "sec_1",
        docKind: "faq_external",
      },
      limit: 1_000,
    });
    expect(combinedOverflow.overBudget).toBe(true);
    expect(combinedOverflow.overflowSectorIds).toEqual(["sec_1"]);

    const smallBridge = evaluateExternalFaqBudget({
      pages: [],
      candidate: { id: "p1", slug: "faq", title: "FAQ", body: "b".repeat(2_100), sectorId: "sec_small" },
      workspaceName: "Acme",
      sectors: [{ id: "sec_small", name: "Compact" }],
      bridges: [
        {
          sectorId: "sec_small",
          outboundPersona: null,
          deskConfig: { prefixTokenLimit: 500 },
          model: "claude-haiku-5-5",
        },
      ],
    });
    expect(smallBridge.overBudget).toBe(true);
    expect(smallBridge.limit).toBe(500);
    expect(smallBridge.tokens).toBeGreaterThan(500);
    expect(smallBridge.overflowSectorIds).toEqual(["sec_small"]);
  });

  test("classifies published vs private Desk sources fail-closed (E5)", () => {
    const publishedCases = [
      {
        kind: "faq_external_official" as const,
        official: true,
        docKind: "faq_external",
        restrictedAccess: false,
        resourceId: "pg_1",
      },
      {
        kind: "policy_official_publishable" as const,
        official: true,
        docKind: "policy",
        publishable: true,
        restrictedAccess: false,
        resourceId: "pg_pol_1",
      },
      {
        kind: "base_external_projection" as const,
        approvedViewGrant: true,
        derivedColumnsExcluded: true,
        resourceId: "db_1",
      },
      {
        kind: "calendar_availability" as const,
        freeBusyOnly: true,
        resourceId: "cal_1",
      },
    ];
    for (const src of publishedCases) {
      const p = classifyDeskSource(src);
      expect(p.classification).toBe("published");
      expect(p.raisesFlagB).toBe(false);
      expect(deskSourceRiskReasons(p)).toEqual([]);
    }

    const privateCases = [
      null,
      undefined,
      {
        kind: "faq_external_official" as const,
        official: false,
        docKind: "faq_external",
        restrictedAccess: false,
      },
      { kind: "faq_external_official" as const, official: true, docKind: "doc", restrictedAccess: false },
      {
        kind: "faq_external_official" as const,
        official: true,
        docKind: "faq_external",
        restrictedAccess: true,
      },
      { kind: "faq_external_official" as const, official: true, docKind: "faq_external" },
      {
        kind: "policy_official_publishable" as const,
        official: true,
        docKind: "policy",
        publishable: false,
        restrictedAccess: false,
      },
      {
        kind: "policy_official_publishable" as const,
        official: true,
        docKind: "policy",
        restrictedAccess: false,
      },
      {
        kind: "policy_official_publishable" as const,
        official: false,
        docKind: "policy",
        publishable: true,
        restrictedAccess: false,
      },
      {
        kind: "policy_official_publishable" as const,
        official: true,
        docKind: "faq_external",
        publishable: true,
        restrictedAccess: false,
      },
      {
        kind: "policy_official_publishable" as const,
        official: true,
        docKind: "policy",
        publishable: true,
        restrictedAccess: true,
      },
      {
        kind: "policy_official_publishable" as const,
        official: true,
        docKind: "policy",
        publishable: true,
      },
      { kind: "base_external_projection" as const, approvedViewGrant: false, derivedColumnsExcluded: true },
      { kind: "base_external_projection" as const, approvedViewGrant: true, derivedColumnsExcluded: false },
      { kind: "calendar_availability" as const, freeBusyOnly: false },
      { kind: "wiki_internal" as const, resourceId: "pg_2" },
      { kind: "base_internal" as const, resourceId: "db_2" },
      { kind: "internal_note" as const, resourceId: "ems_1" },
      { kind: "conversation_history" as const },
      { kind: "workspace_secret" as const },
      { kind: "unknown" as const },
    ];
    for (const src of privateCases) {
      const p = classifyDeskSource(src);
      expect(p.classification).toBe("private");
      expect(p.raisesFlagB).toBe(true);
      expect(deskSourceRiskReasons(p)).toEqual([{ flag: "B", source: expect.any(String) }]);
    }

    const contradictory = {
      kind: "workspace_secret",
      classification: "published",
      raisesFlagB: false,
    } as unknown as Parameters<typeof deskSourceRiskReasons>[0];
    expect(deskSourceRiskReasons(contradictory)).toEqual([{ flag: "B", source: "workspace_secret" }]);
  });
});
