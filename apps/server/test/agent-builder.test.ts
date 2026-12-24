// "Describe it and I build it" (agent-builder.ts). Drafting calls the agent runtime (the workspace's provider for a
// new agent, a completion paid by the agent for an existing one); the draft's validation (`toDraft`, where everything
// the model returns goes through) is proven on its own, with replies a model could send.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { eq } from "drizzle-orm";
import {
  DRAFT_MODELS,
  DRAFT_PRUNE_INTERVAL_MS,
  DRAFTED_MAX,
  DRAFTS_PER_HOUR,
  draftedUserCount,
  draftNewAgent,
  proposeFromDescription,
  resetDraftSlots,
  takeDraftSlot,
  toDraft,
} from "../src/agent-builder";
import type { AgentRow } from "../src/agents";
import type { WorkspaceMember } from "../src/context";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { swapPrincipal } from "./principal";
import { seedWorkspace } from "./seed";

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

const skills = [
  { id: "sk_1", name: "Invoices", description: "Reads invoices" },
  { id: "sk_2", name: "Refunds", description: "Handles refunds" },
];

async function existingAgent(): Promise<{ me: WorkspaceMember; agent: AgentRow }> {
  const ana = await signedIn(server, "Ana", `ana${newId("x")}@builder.test`);
  const { workspaceId } = await seedWorkspace(server, ana, "Builder");
  const agent = await swapPrincipal(server.deps.db, {
    id: newId("agt"),
    workspaceId,
    name: "Lia",
    handle: "lia",
    role: "support",
    model: "claude-opus-5-5",
    instructions: "Be brief.",
    ownerUserId: ana.user.id,
    appearance: { color: "blue", eyes: "dot", adornment: "none" },
  });
  if (!agent) throw new Error("no agent");
  return { me: { workspaceId, userId: ana.user.id, role: "owner", handle: "ana" }, agent };
}

describe("the draft", () => {
  test("a new agent: only catalog roles, only Haiku or Opus, only the workspace's skills, a free handle", () => {
    const ctx = {
      workspaceSkills: skills,
      taken: new Set(["sales", "sales-2"]),
      current: null,
      testModel: false,
      kind: "anthropic" as const,
    };
    const draft = toDraft(
      {
        name: "  Sales helper  ",
        handle: "Sales",
        role: "overlord",
        instructions: "  Help with sales.  ",
        model: "claude-sonnet-5-5",
        skills: ["invoices", "INVOICES", "Hacking", "Refunds"],
        why: "Because.",
      },
      ctx,
    );
    expect(draft).toEqual({
      name: "Sales helper",
      handle: "sales-3",
      role: "custom",
      instructions: "Help with sales.",
      model: "claude-haiku-5-5",
      skillIds: ["sk_1", "sk_2"],
      why: "Because.",
      testModel: false,
    });
    expect(DRAFT_MODELS).toEqual(["claude-haiku-5-5", "claude-opus-5-5"]);
    expect(toDraft({ instructions: "x", model: "claude-opus-5-5" }, ctx).model).toBe("claude-opus-5-5");
    for (const model of ["made-up-model", "gpt-6", ""])
      expect(toDraft({ instructions: "x", model }, ctx).model).toBe("claude-haiku-5-5");
    // A handle that isn't one falls back to the name, then to "agent".
    expect(toDraft({ name: "Ünïcode Bot", handle: "!!", instructions: "x" }, ctx).handle).toBe("unicode-bot");
    expect(toDraft({ name: "", handle: "", instructions: "x" }, ctx)).toMatchObject({
      name: "Agent",
      handle: "agent",
    });
    expect(toDraft({ instructions: "y".repeat(25_000) }, ctx).instructions.length).toBe(20_000);
  });

  test("on another provider's key, the draft picks from that provider's models", () => {
    const ctx = { workspaceSkills: [], taken: new Set<string>(), current: null, testModel: false };
    const model = (kind: "openai" | "google" | "openrouter", asked: string) =>
      toDraft({ instructions: "x", model: asked }, { ...ctx, kind }).model;
    expect(model("openai", "gpt-6.2-sol")).toBe("gpt-6.2-sol");
    expect(model("openai", "claude-opus-5-5")).toBe("gpt-6-luna");
    expect(model("google", "gpt-6.2-sol")).toBe("gemini-3.8-flash");
    expect(model("openrouter", "")).toBe("openai/gpt-6-luna");
  });

  test(
    "an existing agent: the handle never changes, an invalid role or model keeps the agent's own",
    async () => {
      const { agent } = await existingAgent();
      const draft = toDraft(
        { name: "", handle: "hijack", role: "nonsense", model: "nonsense", instructions: "" },
        { workspaceSkills: [], taken: new Set(), current: agent, testModel: true, kind: "anthropic" },
      );
      expect(draft).toMatchObject({
        name: "Lia",
        handle: "lia",
        role: "support",
        model: "claude-opus-5-5",
        instructions: "Be brief.",
        testModel: true,
      });
    },
    SERVER_TEST_MS,
  );
});

describe("who may", () => {
  test(
    "a member who neither owns the agent nor manages agents can't redescribe it",
    async () => {
      const { me, agent } = await existingAgent();
      const plain = { ...me, userId: newId("user"), role: "member" as const, handle: "eli" };
      await expect(
        proposeFromDescription(server.deps, plain, agent, "Answer in lists"),
      ).rejects.toMatchObject({
        status: 403,
      });
      const elsewhere = { ...me, workspaceId: newId("workspace") };
      await expect(
        proposeFromDescription(server.deps, elsewhere, agent, "Answer in lists"),
      ).rejects.toMatchObject({
        status: 403,
      });
    },
    SERVER_TEST_MS,
  );
});

describe("on the runtime", () => {
  test(
    "both entries draft with the test model and share the hourly slot; an existing agent's change is a proposal",
    async () => {
      const { me, agent } = await existingAgent();
      const fresh = await draftNewAgent(server.deps, me, "A sales helper");
      expect(fresh).toMatchObject({ testModel: true });
      expect(fresh.instructions.length).toBeGreaterThan(0);
      const changed = await proposeFromDescription(server.deps, me, agent, "Answer in lists");
      expect(changed.draft.testModel).toBe(true);
      // The new instructions wait as a proposal for the owner, written by the agent's own call on the runtime.
      const written = await server.deps.db
        .select()
        .from(schema.proposals)
        .where(eq(schema.proposals.workspaceId, me.workspaceId));
      expect(written.map((p) => [p.agentId, p.targetKind, p.after])).toEqual([
        [agent.id, "agent_prompt", changed.draft.instructions],
      ]);
      expect(changed.proposal?.id).toBe(written[0]?.id);
      // The hour's slots are shared by both entries: past them, both answer 429 and take nothing.
      for (let i = 2; i < DRAFTS_PER_HOUR; i++) await draftNewAgent(server.deps, me, "Another helper");
      await expect(draftNewAgent(server.deps, me, "One more")).rejects.toMatchObject({ status: 429 });
      await expect(proposeFromDescription(server.deps, me, agent, "And bold")).rejects.toMatchObject({
        status: 429,
      });
      expect(
        await server.deps.db
          .select()
          .from(schema.proposals)
          .where(eq(schema.proposals.workspaceId, me.workspaceId)),
      ).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test("expired user slots are pruned from memory once reaching the cap", () => {
    resetDraftSlots();
    try {
      const t0 = new Date("2026-12-01T10:00:00.000Z");
      const t1 = new Date(t0.getTime() + 3_600_001);
      for (let i = 0; i < DRAFTED_MAX; i++) {
        takeDraftSlot(`expired_${i}`, t0);
      }
      expect(draftedUserCount()).toBe(DRAFTED_MAX);
      takeDraftSlot("usr_active", t1);
      expect(draftedUserCount()).toBe(1);
      takeDraftSlot("usr_next", new Date(t1.getTime() + 1_000));
      expect(draftedUserCount()).toBe(2);
    } finally {
      resetDraftSlots();
    }
  });

  test("active saturation caps memory, preserves existing user limits, and cools down pruning", () => {
    resetDraftSlots();
    try {
      const t0 = new Date("2026-12-01T10:00:00.000Z");
      // Fill u_0 to DRAFTS_PER_HOUR - 1 so we verify its limit is preserved under saturation.
      for (let i = 0; i < DRAFTS_PER_HOUR - 1; i++) takeDraftSlot("u_0", t0);
      for (let i = 1; i < DRAFTED_MAX; i++) takeDraftSlot(`u_${i}`, t0);
      expect(draftedUserCount()).toBe(DRAFTED_MAX);

      // New user cannot grow the map past DRAFTED_MAX.
      expect(() => takeDraftSlot("u_overflow", new Date(t0.getTime() + 1_000))).toThrow(
        expect.objectContaining({ status: 429 }),
      );
      expect(draftedUserCount()).toBe(DRAFTED_MAX);

      // Existing user keeps its exact remaining quota (1 allowed, next rejected).
      takeDraftSlot("u_0", new Date(t0.getTime() + 2_000));
      expect(() => takeDraftSlot("u_0", new Date(t0.getTime() + 3_000))).toThrow(
        expect.objectContaining({ status: 429 }),
      );
      expect(draftedUserCount()).toBe(DRAFTED_MAX);

      // Mixed active + expired: prune cooldown avoids rescanning before DRAFT_PRUNE_INTERVAL_MS elapses.
      resetDraftSlots();
      const half = DRAFTED_MAX / 2;
      for (let i = 0; i < half; i++) takeDraftSlot(`old_${i}`, t0);
      const later = new Date(t0.getTime() + 3_590_000);
      for (let i = 0; i < half; i++) takeDraftSlot(`live_${i}`, later);
      expect(draftedUserCount()).toBe(DRAFTED_MAX);

      // Trigger a prune while all entries are still active.
      const pruneAt = t0.getTime() + 3_595_000;
      expect(() => takeDraftSlot("overflow_1", new Date(pruneAt))).toThrow(
        expect.objectContaining({ status: 429 }),
      );
      expect(draftedUserCount()).toBe(DRAFTED_MAX);

      // First half is now expired, but prune cooldown has not elapsed yet: reject in O(1) without growing.
      expect(() => takeDraftSlot("overflow_2", new Date(t0.getTime() + 3_600_001))).toThrow(
        expect.objectContaining({ status: 429 }),
      );
      expect(draftedUserCount()).toBe(DRAFTED_MAX);

      // Once DRAFT_PRUNE_INTERVAL_MS elapses, prune frees expired half and accepts the new user.
      takeDraftSlot("after_cooldown", new Date(pruneAt + DRAFT_PRUNE_INTERVAL_MS));
      expect(draftedUserCount()).toBe(half + 1);
    } finally {
      resetDraftSlots();
    }
  });
});
