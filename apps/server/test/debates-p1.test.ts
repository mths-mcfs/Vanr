import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { DebateDestination } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { payloadHash } from "@vanr/engine/effects";
import { fakeProvider } from "@vanr/engine/models/fake";
import type { ModelRequest } from "@vanr/engine/models/types";
import { and, eq, inArray } from "drizzle-orm";
import {
  arithmeticItems,
  report,
  runAccuracyBenchmark,
  simulatedPanel,
  textProvider,
} from "../src/debate-benchmark";
import { answerRound, CHECKER_SOURCE_CHARS, excerptAround } from "../src/debates";
import type { RunningServer } from "../src/server";
import { isEvent, SERVER_TEST_MS, signedIn, startTestServer, TestSocket } from "./harness";
import { call, seedAgent, ws } from "./route-calls";
import { memberOf, type Person, seedChannel, seedWorkspace } from "./seed";

type Call = { agent: string; system: string; prompt: string };
type Script = (call: Call, round: number | null) => string;

const lastText = (req: ModelRequest) =>
  req.messages
    .at(-1)
    ?.content.flatMap((c) => (c.type === "text" ? [c.text] : []))
    .join("") ?? "";

const position = (answer: string, confidence = 0.6, evidence: string[] = []) =>
  `I argue for ${answer}.\n${JSON.stringify({ answer, confidence, reason: "", evidence })}`;

const isCheck = (c: Call) => c.prompt.startsWith('Reply with JSON only: {"summary": string, "checks"');
const isSynthesis = (c: Call) => c.prompt.startsWith("Write the synthesis");
const DEVIL_TAG = `role="devil's advocate; not a vote"`;

let script: Script = (c) => position(c.agent);
const calls: Call[] = [];
let server: RunningServer;
beforeAll(async () => {
  const scripted = textProvider(async (req) => {
    const call = {
      agent: /^You are ([^\s,(]+)/.exec(req.system)?.[1] ?? "?",
      system: req.system,
      prompt: lastText(req),
    };
    calls.push(call);
    const round = /^Round (\d+)/.exec(call.prompt);
    return script(call, round ? Number(round[1]) : null);
  });
  const fake = fakeProvider();
  const debateCall = (req: ModelRequest) =>
    /^(Round \d+ of|Write the synthesis|Reply with JSON only: \{"summary": string, "checks")/.test(
      lastText(req),
    );
  server = await startTestServer({
    modelProvider: { kind: "fake", stream: (req) => (debateCall(req) ? scripted : fake).stream(req) },
  });
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@debates-p1.test`;
const settle = () => server.deps.runtime.settle();
const debateRow = async (id: string) => {
  const [row] = await server.deps.db.select().from(schema.debates).where(eq(schema.debates.id, id));
  if (!row) throw new Error(`no debate ${id}`);
  return row;
};

async function team() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Table P1");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const caio = await memberOf(server, workspaceId, "Caio", email("caio"));
  const agent = (handle: string) => seedAgent(server, workspaceId, ana, handle, [general]);
  return { workspaceId, general, ana, beto, caio, agent, base: `${ws(workspaceId)}/debates` };
}
type Team = Awaited<ReturnType<typeof team>>;

async function passUntilDone(who: Person, base: string, id: string) {
  for (let i = 0; i < 12; i++) {
    const d = (await call(who, "GET", `${base}/${id}`)).body;
    if (d.status !== "open") return d;
    if (d.waitingUserIds.includes(who.user.id)) await call(who, "POST", `${base}/${id}/skip`);
    await settle();
  }
  throw new Error("the debate didn't close");
}

const synthesis = (decision: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ summary: `goes ${decision}`, decision, ...extra });

const errorOf = (r: { status: number; body: { error?: { code: string } } }) => r.body.error?.code;

describe("calibrated debate", () => {
  test(
    "round 0 with different lenses; the challenge shows the confidence calibrated by the history; anonymous hides the table",
    async () => {
      const { ana, beto, agent, base } = await team();
      const [lia, rui, ze] = [await agent("lia"), await agent("rui"), await agent("ze")];
      script = (c, round) =>
        round === null ? synthesis("Yes") : position(c.agent === "Lia" ? "Yes" : "No", 0.9);
      const past = (
        await call(ana, "POST", base, {
          title: "Open on Saturday?",
          goal: "Decide",
          agentIds: [lia.id, rui.id],
          rounds: 0,
          options: ["Yes", "No"],
        })
      ).body;
      await settle();
      await call(ana, "POST", `${base}/${past.id}/verdict`, { action: "accept" });

      calls.length = 0;
      const t = (
        await call(ana, "POST", base, {
          title: "Open on Sunday?",
          goal: "Decide",
          agentIds: [lia.id, rui.id, ze.id],
          speakers: [
            { type: "agent", id: lia.id },
            { type: "agent", id: rui.id },
            { type: "agent", id: ze.id },
            { type: "person", id: beto.user.id },
          ],
          rounds: 1,
          options: ["Yes", "No"],
          style: "calibrated",
        })
      ).body;
      await settle();
      const open = (await call(ana, "GET", `${base}/${t.id}`)).body;
      expect(open.status).toBe("open");
      expect(open.style).toBe("calibrated");
      expect(open.calibration).toBeNull();
      const r0 = calls.filter((c) => c.prompt.startsWith("Round 0"));
      expect(r0).toHaveLength(3);
      const lenses = r0.map((c) => /# Your starting angle\n(.+)/.exec(c.system)?.[1]);
      expect(lenses.every(Boolean)).toBe(true);
      expect(new Set(lenses).size).toBe(3);

      await passUntilDone(beto, base, t.id);
      const r1 = calls.filter((c) => c.prompt.startsWith("Round 1"));
      expect(r1.length).toBeGreaterThan(0);
      for (const c of r1) {
        expect(c.system).not.toContain("# Your starting angle");
        expect(c.system).toContain("Weigh positions by calibrated confidence");
        expect(c.system).toContain("calibrated 0.92");
        expect(c.system).toContain("calibrated 0.72");
      }
      const done = (await call(ana, "GET", `${base}/${t.id}`)).body;
      expect(done.status).toBe("done");
      expect(done.calibration?.[lia.id]).toBeDefined();
      expect(done.calibration?.[ze.id]).toBeUndefined();
    },
    SERVER_TEST_MS,
  );

  test(
    "the history leaves out a private channel's debates for a debate outside it",
    async () => {
      const { workspaceId, ana, agent, base } = await team();
      const [lia, rui] = [await agent("lia"), await agent("rui")];
      const board = await seedChannel(server, workspaceId, {
        name: "board",
        visibility: "private",
        members: [ana],
      });
      script = (c, round) =>
        round === null ? synthesis("Yes") : position(c.agent === "Lia" ? "Yes" : "No", 0.9);
      const past = (
        await call(ana, "POST", base, {
          title: "Secret",
          goal: "Decide",
          agentIds: [lia.id, rui.id],
          rounds: 0,
          options: ["Yes", "No"],
          channelId: board,
        })
      ).body;
      await settle();
      await call(ana, "POST", `${base}/${past.id}/verdict`, { action: "accept" });
      const open = async (channelId?: string) => {
        const d = (
          await call(ana, "POST", base, {
            title: "Next",
            goal: "Decide",
            agentIds: [lia.id, rui.id],
            rounds: 0,
            options: ["Yes", "No"],
            style: "calibrated",
            ...(channelId ? { channelId } : {}),
          })
        ).body;
        await settle();
        return (await call(ana, "GET", `${base}/${d.id}`)).body;
      };
      expect((await open()).calibration).toEqual({});
      expect((await open(board)).calibration?.[lia.id]).toBeDefined();
    },
    SERVER_TEST_MS,
  );

  test(
    "standard style: no lens and no calibrated confidence",
    async () => {
      const { ana, agent, base } = await team();
      const [a, b] = [await agent("ivo"), await agent("gil")];
      script = (c, round) => (round === null ? synthesis("Yes") : position(c.agent === "Ivo" ? "Yes" : "No"));
      calls.length = 0;
      await call(ana, "POST", base, { title: "T", goal: "G", agentIds: [a.id, b.id], rounds: 1 });
      await settle();
      expect(calls.some((c) => c.system.includes("# Your starting angle"))).toBe(false);
      expect(calls.some((c) => c.system.includes("calibrated"))).toBe(false);
    },
    SERVER_TEST_MS,
  );
});

describe("calibrated debate: who gets a lens", () => {
  test(
    "an agent seated only through the speakers list starts round 0 from a lens too",
    async () => {
      const { ana, agent, base } = await team();
      const [lia, rui] = [await agent("lia"), await agent("rui")];
      script = (_c, round) => (round === null ? synthesis("Yes") : position("Yes"));
      calls.length = 0;
      await call(ana, "POST", base, {
        title: "Lenses",
        goal: "Decide",
        agentIds: [lia.id],
        speakers: [
          { type: "agent", id: lia.id },
          { type: "agent", id: rui.id },
        ],
        rounds: 0,
        options: ["Yes", "No"],
        style: "calibrated",
      });
      await settle();
      const r0 = calls.filter((c) => c.prompt.startsWith("Round 0"));
      expect(r0.map((c) => c.agent).sort()).toEqual(["Lia", "Rui"]);
      expect(r0.every((c) => c.system.includes("# Your starting angle"))).toBe(true);
    },
    SERVER_TEST_MS,
  );
});

describe("the checker's excerpt", () => {
  test("is cut around the first term the page matches", () => {
    const body = `${"filler ".repeat(500)}the supplier delivers in two days${" tail".repeat(500)}`;
    const cut = excerptAround(body, ["supplier"]);
    expect(cut).toContain("the supplier delivers in two days");
    expect(cut.length).toBeLessThanOrEqual(CHECKER_SOURCE_CHARS);
    expect(excerptAround("short page", ["absent"])).toBe("short page");
  });
});

describe("benchmark with the 4th method (calibrated debate)", () => {
  test(
    "the first items build the calibration; the rest run in the four methods, paired",
    async () => {
      const sim = await startTestServer({
        modelProvider: simulatedPanel({ accuracy: 0.5, conformity: 0.7 }),
      });
      try {
        const owner = await signedIn(sim, "Ana", email("ana"));
        const { workspaceId } = await seedWorkspace(sim, owner, "Benchmark P1");
        const ids: string[] = [];
        for (const handle of ["c1", "c2", "c3"])
          ids.push((await seedAgent(sim, workspaceId, owner, handle)).id);
        const r = await runAccuracyBenchmark(sim.deps, {
          workspaceId,
          initiatedBy: owner.user.id,
          agentIds: ids,
          items: arithmeticItems(30, "p1"),
          roundLimit: 1,
          calibrationItems: 10,
        });
        expect(r.calibrationItems).toBe(10);
        expect(r.n).toBe(20);
        expect(r.calibratedVsDebate?.n).toBe(20);
        expect(r.calibratedVsVote?.n).toBe(20);
        expect(r.accuracy.calibrated).not.toBeNull();
        expect(["standard", "calibrated"]).toContain(r.recommendedStyle);
        for (const i of r.items) {
          expect(typeof i.calibrated).toBe("boolean");
          expect(i.tokens.calibrated).toBeGreaterThan(0);
        }
        const rows = await sim.deps.db
          .select()
          .from(schema.debates)
          .where(eq(schema.debates.style, "calibrated"));
        expect(rows).toHaveLength(20);
        expect(Object.keys(rows[0]?.calibration ?? {}).sort()).toEqual([...ids].sort());
        const plain = await runAccuracyBenchmark(sim.deps, {
          workspaceId,
          initiatedBy: owner.user.id,
          agentIds: ids,
          items: arithmeticItems(4, "p1-plain"),
        });
        expect(plain).toMatchObject({
          calibratedVsDebate: null,
          recommendedStyle: "standard",
          calibrationItems: 0,
        });
        expect(plain.accuracy.calibrated).toBeNull();
      } finally {
        await sim.stop();
      }
    },
    4 * SERVER_TEST_MS,
  );

  test("the owner's rule with the calibrated one: debate when a style beats the vote; calibrated when it wins", () => {
    const item = (i: number, k: { vote: boolean; debate: boolean; calibrated: boolean }) => ({
      id: `x${i}`,
      debateId: `d${i}`,
      single: k.vote,
      ...k,
      tokens: { single: 1, vote: 1, debate: 1, calibrated: 1 },
      roundsPlayed: 2,
    });
    const many = (k: { vote: boolean; debate: boolean; calibrated: boolean }, count = 40) =>
      Array.from({ length: count }, (_, i) => item(i, k));
    expect(report(many({ vote: false, debate: false, calibrated: true }))).toMatchObject({
      recommendedDefault: "debate",
      recommendedStyle: "calibrated",
    });
    expect(report(many({ vote: false, debate: true, calibrated: true }))).toMatchObject({
      recommendedDefault: "debate",
      recommendedStyle: "standard",
    });
    expect(report(many({ vote: true, debate: true, calibrated: true }))).toMatchObject({
      recommendedDefault: "vote",
      recommendedStyle: "standard",
    });
    expect(report(many({ vote: false, debate: false, calibrated: true }, 10)).recommendedDefault).toBe(
      "vote",
    );
  });
});

describe("roles", () => {
  test(
    "the devil's advocate doesn't vote and is marked; the checker checks against the wiki, out of the queue, once per round",
    async () => {
      const { ana, beto, agent, base, workspaceId } = await team();
      const [lia, rui, vera] = [await agent("lia"), await agent("rui"), await agent("vera")];
      await call(ana, "POST", `${ws(workspaceId)}/wiki/pages`, {
        title: "Quarterly budget",
        body: "The budget spreadsheet shows a 12% surplus this quarter.",
      });
      script = (c, round) => {
        if (isCheck(c))
          return JSON.stringify({
            summary: "Checked the spreadsheet.",
            checks: [
              { participant: "A", claim: "12% surplus", verdict: "supported", source: "Quarterly budget" },
            ],
          });
        if (round === null) return synthesis("cut");
        return c.agent === "Lia"
          ? position("cut", 0.7, ["quarterly budget spreadsheet"])
          : position("keep", 0.8, ["history"]);
      };
      calls.length = 0;
      const t = (
        await call(ana, "POST", base, {
          title: "Cut costs?",
          goal: "Decide",
          agentIds: [lia.id, rui.id, vera.id],
          speakers: [
            { type: "agent", id: lia.id },
            { type: "agent", id: rui.id },
            { type: "agent", id: vera.id },
            { type: "person", id: beto.user.id },
          ],
          rounds: 1,
          roles: [
            { speaker: { type: "agent", id: rui.id }, role: "devil" },
            { speaker: { type: "agent", id: vera.id }, role: "checker" },
          ],
        })
      ).body;
      expect(t.speakers).toHaveLength(4);
      await settle();
      const open = (await call(beto, "GET", `${base}/${t.id}`)).body;
      expect(open.status).toBe("open");
      expect(open.roles).toHaveLength(2);
      expect(open.roles.every((r: { speaker: unknown; pseudonym: unknown }) => r.speaker === null)).toBe(
        true,
      );
      expect(open.roles.every((r: { pseudonym: unknown }) => typeof r.pseudonym === "string")).toBe(true);
      const shown = open.roles.map((r: { pseudonym: string }) => r.pseudonym);
      expect(shown).toEqual([...shown].sort());
      expect(open.waitingUserIds).toEqual([beto.user.id]);
      expect(
        calls
          .filter((c) => c.prompt.startsWith("Round 0"))
          .map((c) => c.agent)
          .sort(),
      ).toEqual(["Lia", "Rui"]);
      expect(calls.find((c) => c.agent === "Rui")?.system).toContain("devil's advocate");
      expect(calls.find((c) => c.agent === "Lia")?.system).not.toContain("devil's advocate");

      await passUntilDone(beto, base, t.id);
      const checks = calls.filter(isCheck);
      expect(checks).toHaveLength(2);
      expect(checks.every((c) => c.agent === "Vera")).toBe(true);
      expect(checks[0]?.system).toContain("Quarterly budget");
      const r1Lia = calls.find((c) => c.agent === "Lia" && c.prompt.startsWith("Round 1"));
      expect(r1Lia?.system).toContain(DEVIL_TAG);
      expect(r1Lia?.system).toContain("# Evidence checks by the checker");
      expect(r1Lia?.system).toContain('verdict="supported">12% surplus');
      const synth = calls.find(isSynthesis);
      expect(synth?.system).toContain('kind="evidence check"');
      expect(synth?.system).toContain(DEVIL_TAG);

      const done = (await call(ana, "GET", `${base}/${t.id}`)).body;
      expect(done.status).toBe("done");
      expect(done.track.roundLimit[0]?.majority).toMatchObject({ total: 1, winner: "cut" });
      const checkPosts = done.posts.filter((p: { kind: string }) => p.kind === "check");
      expect(checkPosts).toHaveLength(2);
      expect(checkPosts.every((p: { author: { id: string } }) => p.author.id === vera.id)).toBe(true);
      expect(done.roles).toContainEqual(
        expect.objectContaining({ speaker: { type: "agent", id: vera.id }, role: "checker" }),
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "an invalid role on opening: a speaker off the table, a person as checker, no agent debating",
    async () => {
      const { ana, beto, agent, base } = await team();
      const [a, b] = [await agent("una"), await agent("duo")];
      const opening = { title: "T", goal: "G", agentIds: [a.id, b.id], rounds: 1 };
      const err = async (input: object) => errorOf(await call(ana, "POST", base, { ...opening, ...input }));
      expect(await err({ roles: [{ speaker: { type: "person", id: beto.user.id }, role: "devil" }] })).toBe(
        "debate.role_not_speaking",
      );
      expect(
        await err({
          speakers: [
            { type: "agent", id: a.id },
            { type: "agent", id: b.id },
            { type: "person", id: beto.user.id },
          ],
          roles: [{ speaker: { type: "person", id: beto.user.id }, role: "checker" }],
        }),
      ).toBe("debate.checker_agent");
      expect(
        await err({
          roles: [
            { speaker: { type: "agent", id: a.id }, role: "devil" },
            { speaker: { type: "agent", id: b.id }, role: "checker" },
          ],
        }),
      ).toBe("debate.no_debaters");
      expect(
        await err({
          roles: [
            { speaker: { type: "agent", id: a.id }, role: "devil" },
            { speaker: { type: "agent", id: a.id }, role: "debater" },
          ],
        }),
      ).toBe("debate.role_repeated");
    },
    SERVER_TEST_MS,
  );

  test(
    "with the lead as devil's advocate, the blind review compares a debater's opening answer",
    async () => {
      const { ana, agent, base } = await team();
      const [devil, debater] = [await agent("dora"), await agent("dino")];
      script = (c, round) =>
        round === null ? synthesis("Yes") : position(c.agent === "Dora" ? "No" : "Yes");
      const t = (
        await call(ana, "POST", base, {
          title: "Devil leads",
          goal: "Decide",
          agentIds: [devil.id, debater.id],
          rounds: 0,
          options: ["Yes", "No"],
          roles: [{ speaker: { type: "agent", id: devil.id }, role: "devil" }],
        })
      ).body;
      await settle();
      const review = (await call(ana, "GET", `${base}/${t.id}/review`)).body;
      const texts = [review.a, review.b].join("\n");
      expect(texts).toContain("I argue for Yes.");
      expect(texts).not.toContain("I argue for No.");
    },
    SERVER_TEST_MS,
  );

  test(
    "a check another run already posted for the round isn't posted twice",
    async () => {
      const { ana, agent, base } = await team();
      const [checker, debater] = [await agent("cleo"), await agent("dani")];
      script = (c, round) => {
        if (!isCheck(c)) return round === null ? synthesis("Yes") : position("Yes");
        const answer = JSON.stringify({ summary: "ok", checks: [] });
        return (async () => {
          const [row] = await server.deps.db
            .select({ id: schema.debates.id })
            .from(schema.debates)
            .where(eq(schema.debates.title, "One check"));
          const debateId = row?.id ?? "";
          await server.deps.db.insert(schema.debatePosts).values({
            id: `dpost_other_${debateId}`,
            debateId,
            createdAt: new Date(),
            author: { type: "agent", id: checker.id },
            kind: "check",
            round: 0,
            body: "posted by another run",
            meta: { role: "checker" },
          });
          return answer;
        })() as unknown as string;
      };
      const t = (
        await call(ana, "POST", base, {
          title: "One check",
          goal: "Decide",
          agentIds: [debater.id, checker.id],
          rounds: 0,
          options: ["Yes", "No"],
          roles: [{ speaker: { type: "agent", id: checker.id }, role: "checker" }],
        })
      ).body;
      await settle();
      const checks = await server.deps.db
        .select()
        .from(schema.debatePosts)
        .where(and(eq(schema.debatePosts.debateId, t.id), eq(schema.debatePosts.kind, "check")));
      expect(checks).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "with a checker first at the table, the blind review compares a debater's opening answer",
    async () => {
      const { ana, agent, base } = await team();
      const [checker, debater] = [await agent("vera"), await agent("davi")];
      script = (c, round) =>
        isCheck(c)
          ? JSON.stringify({ summary: "ok", checks: [] })
          : round === null
            ? synthesis("Yes")
            : position("Yes");
      const t = (
        await call(ana, "POST", base, {
          title: "Checked first",
          goal: "Decide",
          agentIds: [checker.id, debater.id],
          rounds: 0,
          options: ["Yes", "No"],
          roles: [{ speaker: { type: "agent", id: checker.id }, role: "checker" }],
        })
      ).body;
      await settle();
      expect((await call(ana, "GET", `${base}/${t.id}`)).body.status).toBe("done");
      expect((await call(ana, "GET", `${base}/${t.id}/review`)).status).toBe(200);
    },
    SERVER_TEST_MS,
  );
});

describe("an anonymous table keeps who holds a role hidden", () => {
  test(
    "while an agent holds a role in an anonymous debate no agent leaves: swapping a plain one is refused and a reader sees nothing change",
    async () => {
      const ctx = await team();
      const { ana, caio, base } = ctx;
      const [devil, ari, cai] = [await ctx.agent("dev"), await ctx.agent("ari"), await ctx.agent("cai")];
      script = (_c, round) => (round === null ? synthesis("Yes") : position("Yes"));
      const t = (
        await call(ana, "POST", base, {
          title: "Hidden devil",
          goal: "Decide",
          agentIds: [devil.id, ari.id],
          speakers: [
            { type: "agent", id: ari.id },
            { type: "agent", id: devil.id },
            { type: "person", id: ctx.beto.user.id },
          ],
          rounds: 1,
          options: ["Yes", "No"],
          roles: [{ speaker: { type: "agent", id: devil.id }, role: "devil" }],
        })
      ).body;
      await settle();
      const read = async () => {
        const d = (await call(caio, "GET", `${base}/${t.id}`)).body;
        return { roles: d.roles, speakers: d.speakers, agentIds: d.agentIds, posts: d.posts };
      };
      const before = await read();
      const change = (body: object) => call(ana, "PUT", `${base}/${t.id}/participants`, body);
      expect(errorOf(await change({ agentsToRemove: [ari.id], agentsToAdd: [cai.id] }))).toBe(
        "debate.role_held",
      );
      expect(errorOf(await change({ agentsToRemove: [devil.id] }))).toBe("debate.role_held");
      expect(await read()).toEqual(before);
      expect((await debateRow(t.id)).status).toBe("open");
    },
    SERVER_TEST_MS,
  );
});

async function openWithBeto(ctx: Team) {
  const [a, b] = [await ctx.agent("ari"), await ctx.agent("bia")];
  script = (c, round) => (round === null ? synthesis("Yes") : position(c.agent === "Ari" ? "Yes" : "No"));
  const t = (
    await call(ctx.ana, "POST", ctx.base, {
      title: "Open table",
      goal: "Decide",
      agentIds: [a.id, b.id],
      speakers: [
        { type: "agent", id: a.id },
        { type: "agent", id: b.id },
        { type: "person", id: ctx.beto.user.id },
      ],
      rounds: 1,
      options: ["Yes", "No"],
    })
  ).body;
  await settle();
  return { t, a, b };
}

describe("the person takes part", () => {
  test(
    "a person who answered can't answer the same round again by leaving and sitting back",
    async () => {
      const ctx = await team();
      const { ana, beto, base } = ctx;
      const { t } = await openWithBeto(ctx);
      const role = (who: Person, r: string | null) => call(who, "POST", `${base}/${t.id}/role`, { role: r });
      await role(ana, "debater");
      await call(ana, "POST", `${base}/${t.id}/posts`, { body: "Yes from me", answer: "Yes" });
      await role(ana, null);
      const d = (await role(ana, "debater")).body;
      expect(d.waitingUserIds).toEqual([beto.user.id]);
      await call(ana, "POST", `${base}/${t.id}/posts`, { body: "Again", answer: "Yes" });
      await call(beto, "POST", `${base}/${t.id}/posts`, { body: "No", answer: "No" });
      await settle();
      const after = (await call(ana, "GET", `${base}/${t.id}`)).body;
      const anaAnswers = after.posts.filter(
        (p: { author: { id: string } | null; round: number; kind: string }) =>
          p.author?.id === ana.user.id && p.round === t.round && p.kind === "speaker",
      );
      expect(anaAnswers).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "a person's answer is counted in the role the table holds when it is written, not an older read",
    async () => {
      const ctx = await team();
      const { beto } = ctx;
      const { t } = await openWithBeto(ctx);
      const stale = await debateRow(t.id);
      await server.deps.db
        .update(schema.debates)
        .set({ roles: { [`person:${beto.user.id}`]: "devil" } })
        .where(eq(schema.debates.id, t.id));
      const answered = await answerRound(
        server.deps,
        stale,
        { type: "person", id: beto.user.id },
        { kind: "speaker", body: "x", claimData: null, meta: { role: "debater" } },
      );
      expect(answered?.post.meta.role).toBe("devil");
    },
    SERVER_TEST_MS,
  );

  test(
    "the people's vote: one per person, changed and taken back; apart from the agents' majority",
    async () => {
      const ctx = await team();
      const { ana, beto, caio, base } = ctx;
      const { t } = await openWithBeto(ctx);
      const vote = (who: Person, answer: string | null) =>
        call(who, "POST", `${base}/${t.id}/vote`, { answer });
      await call(ana, "POST", `${base}/${t.id}/role`, { role: "debater" });
      await vote(beto, "Yes");
      await vote(ana, "No");
      let d = (await vote(beto, "b")).body;
      expect(d.peopleVotes.filter((v: { userId: string }) => v.userId === beto.user.id)).toHaveLength(1);
      expect(d.peopleVotes.find((v: { userId: string }) => v.userId === beto.user.id)?.key).toBe("option:1");
      expect(d.peopleMajority).toMatchObject({ winner: "No", total: 2 });
      d = (await vote(beto, null)).body;
      expect(d.peopleVotes.map((v: { userId: string }) => v.userId)).toEqual([ana.user.id]);
      await Promise.all([vote(beto, "Yes"), vote(ana, "Yes")]);
      d = (await call(ana, "GET", `${base}/${t.id}`)).body;
      expect(d.peopleVotes.map((v: { userId: string }) => v.userId).sort()).toEqual(
        [ana.user.id, beto.user.id].sort(),
      );
      expect((await vote(beto, "   ")).status).toBe(400);
      // A reader who isn't seated only reads: no vote, and no seat taken by themselves (#173, card A4).
      expect((await vote(caio, "Yes")).status).toBe(403);
      expect((await call(caio, "POST", `${base}/${t.id}/role`, { role: "devil" })).status).toBe(403);
      d = (await call(ana, "GET", `${base}/${t.id}`)).body;
      expect(d.speakers.some((s: { id: string }) => s.id === caio.user.id)).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "taking a role: sits as devil's advocate, answers in the round without voting, and stands up",
    async () => {
      const ctx = await team();
      const { ana, beto, base } = ctx;
      const { t } = await openWithBeto(ctx);
      const role = (who: Person, r: string | null) => call(who, "POST", `${base}/${t.id}/role`, { role: r });
      let d = (await role(ana, "devil")).body;
      expect(d.speakers).toContainEqual({ type: "person", id: ana.user.id });
      expect([...d.waitingUserIds].sort()).toEqual([beto.user.id, ana.user.id].sort());
      expect(d.roles).toContainEqual({
        speaker: { type: "person", id: ana.user.id },
        pseudonym: null,
        role: "devil",
      });
      const post = (await call(ana, "POST", `${base}/${t.id}/posts`, { body: "Against", answer: "No" })).body;
      expect(post.kind).toBe("speaker");
      await role(beto, "devil");
      d = (await role(beto, "debater")).body;
      expect(d.roles.some((r: { speaker: { id: string } | null }) => r.speaker?.id === beto.user.id)).toBe(
        false,
      );
      await call(beto, "POST", `${base}/${t.id}/posts`, { body: "Yes from me", answer: "Yes" });
      await settle();
      d = (await call(ana, "GET", `${base}/${t.id}`)).body;
      expect(d.track.roundLimit[0]?.majority).toMatchObject({ total: 3, winner: "Yes" });
      expect(d.posts.find((p: { author: { id: string } | null }) => p.author?.id === ana.user.id)?.body).toBe(
        "Against",
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "leaving the table takes the person out of the queue; a role on a closed debate is refused",
    async () => {
      const ctx = await team();
      const { ana, beto, base } = ctx;
      const { t } = await openWithBeto(ctx);
      let d = (await call(beto, "POST", `${base}/${t.id}/role`, { role: null })).body;
      expect(d.speakers.some((s: { id: string }) => s.id === beto.user.id)).toBe(false);
      await settle();
      d = (await call(ana, "GET", `${base}/${t.id}`)).body;
      expect(d.status).toBe("done");
      expect(errorOf(await call(beto, "POST", `${base}/${t.id}/role`, { role: "devil" }))).toBe(
        "debate.closed",
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "the veto: only who sits at the table or runs it; it counts over the acceptance and doesn't repeat",
    async () => {
      const ctx = await team();
      const { ana, beto, caio, base } = ctx;
      const { t } = await openWithBeto(ctx);
      const veto = (who: Person, reason: string) => call(who, "POST", `${base}/${t.id}/veto`, { reason });
      expect(errorOf(await veto(beto, "too early"))).toBe("debate.not_done");
      await passUntilDone(beto, base, t.id);
      await call(ana, "POST", `${base}/${t.id}/verdict`, { action: "accept" });
      expect((await veto(caio, "don't like it")).status).toBe(403);
      const d = (await veto(beto, "Sunday's cost is missing")).body;
      expect(d.veto).toMatchObject({ by: beto.user.id, reason: "Sunday's cost is missing" });
      expect(errorOf(await veto(ana, "again"))).toBe("debate.already_vetoed");
      const steps = await call(ana, "POST", `${base}/${t.id}/issues`, { items: [{ title: "Price Sunday" }] });
      expect(errorOf(steps)).toBe("debate.vetoed");
      expect(errorOf(await call(ana, "POST", `${base}/${t.id}/verdict`, { action: "accept" }))).toBe(
        "debate.vetoed",
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "asking for one more round and replying to a post stay in the same post",
    async () => {
      const ctx = await team();
      const { ana, beto, base } = ctx;
      const { t } = await openWithBeto(ctx);
      const comment = (await call(ana, "POST", `${base}/${t.id}/posts`, { body: "Remember the holiday" }))
        .body;
      const p = (
        await call(beto, "POST", `${base}/${t.id}/posts`, {
          body: "I agree with Ana",
          answer: "Yes",
          replyTo: comment.id,
          wantsExtraRound: true,
        })
      ).body;
      expect(p.replyTo).toBe(comment.id);
      expect(p.wantsExtraRound).toBe(true);
    },
    SERVER_TEST_MS,
  );
});

async function doneWithDestinations(ctx: Team, channelId?: string) {
  const [a, b] = [await ctx.agent("dora"), await ctx.agent("eli")];
  script = (_c, round) =>
    round === null
      ? synthesis("Yes", {
          destinations: [
            { kind: "wiki", title: "Saturday policy", body: "We open on Saturdays from 9 to 1." },
            { kind: "issue", title: "Saturday roster", body: "Draw up the roster." },
          ],
        })
      : position("Yes");
  const t = (
    await call(ctx.ana, "POST", ctx.base, {
      title: "Open on Saturdays?",
      goal: "Decide",
      agentIds: [a.id, b.id],
      rounds: 0,
      ...(channelId ? { channelId } : {}),
    })
  ).body;
  await settle();
  return { t, a, b };
}

const hashOf = (d: DebateDestination) =>
  payloadHash(`debate_destination:${d.kind}`, { title: d.title, body: d.body });
const pageTitles = async (who: Person, workspaceId: string) =>
  (
    (await call(who, "GET", `${ws(workspaceId)}/wiki/pages`)).body.pages as { title: string; slug: string }[]
  ).map((p) => p);

describe("the verdict becomes a wiki page or an issue only on approval", () => {
  test(
    "the synthesis proposes; approving with the proposal's hash creates the page and the issue; nothing without approval",
    async () => {
      const ctx = await team();
      const { ana, beto, base, workspaceId } = ctx;
      const { t } = await doneWithDestinations(ctx);
      let d = (await call(ana, "GET", `${base}/${t.id}`)).body;
      expect(d.destinations.map((x: DebateDestination) => [x.kind, x.status])).toEqual([
        ["wiki", "proposed"],
        ["issue", "proposed"],
      ]);
      expect(d.synthesis.structured.destinations).toBeUndefined();
      expect((await pageTitles(ana, workspaceId)).some((p) => p.title === "Saturday policy")).toBe(false);
      const [wiki, issue] = d.destinations as DebateDestination[];
      if (!wiki || !issue) throw new Error("no destinations");
      expect(wiki.payloadHash).toBe(hashOf(wiki));
      const approve = (who: Person, id: string, body: object) =>
        call(who, "POST", `${base}/${t.id}/destinations/${id}/approve`, body);
      expect(errorOf(await approve(ana, wiki.id, { payloadHash: wiki.payloadHash }))).toBe(
        "debate.verdict_not_accepted",
      );
      await call(ana, "POST", `${base}/${t.id}/verdict`, { action: "accept" });
      expect((await approve(beto, wiki.id, { payloadHash: wiki.payloadHash })).status).toBe(403);
      expect(errorOf(await approve(ana, wiki.id, { payloadHash: "other" }))).toBe(
        "debate.destination_changed",
      );
      const both = await Promise.all([
        approve(ana, wiki.id, { payloadHash: wiki.payloadHash, title: "Saturdays" }),
        approve(ana, wiki.id, { payloadHash: wiki.payloadHash, title: "Saturdays" }),
      ]);
      expect(both.filter((r) => r.status === 200)).toHaveLength(1);
      const pages = (await pageTitles(ana, workspaceId)).filter((p) => p.title === "Saturdays");
      expect(pages).toHaveLength(1);
      d = (await approve(ana, issue.id, { payloadHash: issue.payloadHash })).body;
      const applied = d.destinations.find((x: DebateDestination) => x.id === issue.id);
      expect(applied).toMatchObject({ status: "applied", decidedBy: ana.user.id });
      const [row] = await server.deps.db
        .select()
        .from(schema.issues)
        .where(eq(schema.issues.id, applied?.targetId ?? ""));
      expect(row).toMatchObject({ title: "Saturday roster", source: { kind: "debate", id: t.id } });
      expect(d.issues.map((i: { id: string }) => i.id)).toContain(row?.id ?? "");
      expect(d.destinations.find((x: DebateDestination) => x.id === wiki.id)).toMatchObject({
        status: "applied",
        title: "Saturdays",
        targetId: pages[0]?.slug,
      });
      expect(errorOf(await approve(ana, issue.id, { payloadHash: issue.payloadHash }))).toBe(
        "debate.destination_decided",
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "whoever runs it proposes and refuses; the veto refuses what waited and blocks the approval",
    async () => {
      const ctx = await team();
      const { ana, base } = ctx;
      const { t } = await doneWithDestinations(ctx);
      await call(ana, "POST", `${base}/${t.id}/verdict`, { action: "accept" });
      let d = (
        await call(ana, "POST", `${base}/${t.id}/destinations`, {
          kind: "issue",
          title: "Tell customers",
          body: "Send an email.",
        })
      ).body;
      expect(d.destinations).toHaveLength(3);
      const [wiki, , extra] = d.destinations as DebateDestination[];
      if (!wiki || !extra) throw new Error("no destinations");
      d = (await call(ana, "POST", `${base}/${t.id}/destinations/${extra.id}/refuse`)).body;
      expect(d.destinations.find((x: DebateDestination) => x.id === extra.id)?.status).toBe("refused");
      expect(
        errorOf(
          await call(ana, "POST", `${base}/${t.id}/destinations/${extra.id}/approve`, {
            payloadHash: extra.payloadHash,
          }),
        ),
      ).toBe("debate.destination_decided");
      d = (await call(ana, "POST", `${base}/${t.id}/veto`, { reason: "The picture changed" })).body;
      expect(d.destinations.filter((x: DebateDestination) => x.status === "proposed")).toEqual([]);
      expect(
        errorOf(
          await call(ana, "POST", `${base}/${t.id}/destinations/${wiki.id}/approve`, {
            payloadHash: wiki.payloadHash,
          }),
        ),
      ).toBe("debate.vetoed");
      expect(
        errorOf(
          await call(ana, "POST", `${base}/${t.id}/destinations`, { kind: "wiki", title: "X", body: "Y" }),
        ),
      ).toBe("debate.vetoed");
    },
    SERVER_TEST_MS,
  );

  test(
    "issues of a verdict without a source issue are born loose, not one the child of the other",
    async () => {
      const { ana, agent, base } = await team();
      const [a, b] = [await agent("dora"), await agent("eli")];
      script = (_c, round) =>
        round === null
          ? synthesis("Yes", {
              destinations: [
                { kind: "issue", title: "Issue 1", body: "one" },
                { kind: "issue", title: "Issue 2", body: "two" },
              ],
            })
          : position("Yes");
      const t = (await call(ana, "POST", base, { title: "Q", goal: "G", agentIds: [a.id, b.id], rounds: 0 }))
        .body;
      await settle();
      await call(ana, "POST", `${base}/${t.id}/verdict`, { action: "accept" });
      let d = (await call(ana, "GET", `${base}/${t.id}`)).body;
      const [o1, o2] = d.destinations as DebateDestination[];
      if (!o1 || !o2) throw new Error("no destinations");
      await call(ana, "POST", `${base}/${t.id}/destinations/${o1.id}/approve`, {
        payloadHash: o1.payloadHash,
      });
      d = (
        await call(ana, "POST", `${base}/${t.id}/destinations/${o2.id}/approve`, {
          payloadHash: o2.payloadHash,
        })
      ).body;
      const ids = d.destinations.map((x: DebateDestination) => x.targetId ?? "");
      const rows = await server.deps.db
        .select({ parentId: schema.issues.parentId })
        .from(schema.issues)
        .where(inArray(schema.issues.id, ids));
      expect(rows.map((r) => r.parentId)).toEqual([null, null]);
    },
    SERVER_TEST_MS,
  );
});

describe("attacks: private channel, restricted pages and anonymity", () => {
  test(
    "private channel: an outsider can't vote, take a role, veto or touch the destinations; the debate becomes neither page nor issue",
    async () => {
      const ctx = await team();
      const { ana, beto, caio, base, workspaceId } = ctx;
      const secret = await seedChannel(server, workspaceId, {
        name: `board${n}`,
        visibility: "private",
        members: [ana, caio],
      });
      const [a, b] = [await ctx.agent("sig"), await ctx.agent("seg")];
      script = (_c, round) =>
        round === null
          ? synthesis("cut", { destinations: [{ kind: "wiki", title: "Cut", body: "Cut payroll by 10%." }] })
          : position("cut");
      const t = (
        await call(ana, "POST", base, {
          title: "Quiet plan",
          goal: "cut",
          agentIds: [a.id, b.id],
          rounds: 0,
          channelId: secret,
        })
      ).body;
      await settle();
      const betoWs = await TestSocket.open(beto.browser, workspaceId);
      let d = (await call(ana, "GET", `${base}/${t.id}`)).body;
      expect(d.status).toBe("done");
      expect(d.destinations).toEqual([]);
      await call(ana, "POST", `${base}/${t.id}/verdict`, { action: "accept" });
      expect(
        (await call(ana, "POST", `${base}/${t.id}/destinations`, { kind: "wiki", title: "Cut", body: "x" }))
          .status,
      ).toBe(403);
      const forced: DebateDestination = {
        id: "ddest_forced",
        kind: "wiki",
        title: "Cut",
        body: "x",
        status: "proposed",
        proposedBy: { type: "person", id: ana.user.id },
        payloadHash: payloadHash("debate_destination:wiki", { title: "Cut", body: "x" }),
      };
      await server.deps.db
        .update(schema.debates)
        .set({ destinations: [forced] })
        .where(eq(schema.debates.id, t.id));
      const approveForced = (who: Person) =>
        call(who, "POST", `${base}/${t.id}/destinations/${forced.id}/approve`, {
          payloadHash: forced.payloadHash,
        });
      expect((await approveForced(ana)).status).toBe(403);
      expect((await pageTitles(ana, workspaceId)).some((p) => p.title === "Cut")).toBe(false);
      const outsider = async (who: Person) => {
        expect((await call(who, "POST", `${base}/${t.id}/vote`, { answer: "keep" })).status).toBe(404);
        expect((await call(who, "POST", `${base}/${t.id}/role`, { role: "devil" })).status).toBe(404);
        expect((await call(who, "POST", `${base}/${t.id}/veto`, { reason: "no" })).status).toBe(404);
        expect(
          (await call(who, "POST", `${base}/${t.id}/destinations`, { kind: "wiki", title: "a", body: "b" }))
            .status,
        ).toBe(404);
        expect((await approveForced(who)).status).toBe(404);
        expect((await call(who, "POST", `${base}/${t.id}/destinations/${forced.id}/refuse`)).status).toBe(
          404,
        );
      };
      await server.deps.db
        .update(schema.debates)
        .set({
          speakers: [
            ...(await debateRow(t.id)).speakers,
            { type: "person", id: ana.user.id },
            { type: "person", id: caio.user.id },
          ],
        })
        .where(eq(schema.debates.id, t.id));
      await outsider(beto);
      expect((await call(caio, "POST", `${base}/${t.id}/vote`, { answer: "keep" })).status).toBe(200);
      await server.deps.db
        .delete(schema.channelMemberships)
        .where(
          and(
            eq(schema.channelMemberships.channelId, secret),
            eq(schema.channelMemberships.memberId, caio.user.id),
          ),
        );
      await outsider(caio);
      d = (await call(ana, "POST", `${base}/${t.id}/vote`, { answer: "cut" })).body;
      expect(d.peopleVotes.map((v: { userId: string }) => v.userId).sort()).toEqual(
        [ana.user.id, caio.user.id].sort(),
      );
      expect(betoWs.frames.some((f) => JSON.stringify(f).includes(t.id))).toBe(false);
      betoWs.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "the checker quotes open pages only: a page restricted to people or to a channel, or in the trash, stays out",
    async () => {
      const { ana, agent, base, workspaceId } = await team();
      const [lia, vera] = [await agent("lia"), await agent("vera")];
      const board = await seedChannel(server, workspaceId, {
        name: "board",
        visibility: "private",
        members: [ana],
      });
      const page = async (title: string, body: string, access?: object) => {
        const made = (await call(ana, "POST", `${ws(workspaceId)}/wiki/pages`, { title, body })).body;
        if (access) await call(ana, "PUT", `${ws(workspaceId)}/wiki/pages/${made.slug}/access`, { access });
        return made;
      };
      await page("Salaries open", "Payroll salaries are reviewed every March.");
      await page("Salaries private", "Directors earn 90000 a month.", {
        kind: "private",
        userIds: [ana.user.id],
        agentIds: [],
      });
      await page("Salaries board", "Board salaries rise 20% next year.", {
        kind: "channel",
        channelId: board,
      });
      const trashed = await page("Salaries trashed", "The bonus pool is 500000.");
      await call(ana, "DELETE", `${ws(workspaceId)}/wiki/pages/${trashed.slug}`);
      calls.length = 0;
      script = (c, round) => {
        if (isCheck(c)) return JSON.stringify({ summary: "ok", checks: [] });
        if (round === null) return synthesis("x");
        return position("cut", 0.6, ["salaries payroll directors"]);
      };
      const t = (
        await call(ana, "POST", base, {
          title: "T",
          goal: "G",
          agentIds: [lia.id, vera.id],
          rounds: 0,
          roles: [{ speaker: { type: "agent", id: vera.id }, role: "checker" }],
        })
      ).body;
      await settle();
      const check = calls.find(isCheck);
      expect(check?.system).toContain("reviewed every March");
      for (const hidden of ["90000", "rise 20%", "500000"]) expect(check?.system).not.toContain(hidden);
      const d = (await call(ana, "GET", `${base}/${t.id}`)).body;
      const posted = JSON.stringify(d.posts.filter((p: { kind: string }) => p.kind === "check"));
      expect(posted).toContain("Salaries open");
      for (const hidden of ["Salaries private", "Salaries board", "Salaries trashed"])
        expect(posted).not.toContain(hidden);
    },
    SERVER_TEST_MS,
  );

  test(
    "anonymity: roles, the checker and the calibration don't say who is who, through the API or the socket",
    async () => {
      const ctx = await team();
      const { ana, beto, caio, base, workspaceId } = ctx;
      const [a, b, v] = [await ctx.agent("nil"), await ctx.agent("mel"), await ctx.agent("val")];
      script = (c, round) =>
        isCheck(c) ? '{"summary":"ok","checks":[]}' : round === null ? synthesis("Yes") : position("Yes");
      const socket = await TestSocket.open(caio.browser, workspaceId);
      const t = (
        await call(ana, "POST", base, {
          title: "Anonymous",
          goal: "G",
          agentIds: [a.id, b.id, v.id],
          speakers: [
            { type: "agent", id: a.id },
            { type: "agent", id: b.id },
            { type: "agent", id: v.id },
            { type: "person", id: beto.user.id },
          ],
          rounds: 1,
          style: "calibrated",
          roles: [
            { speaker: { type: "agent", id: b.id }, role: "devil" },
            { speaker: { type: "agent", id: v.id }, role: "checker" },
          ],
        })
      ).body;
      await settle();
      const seen = (await call(caio, "GET", `${base}/${t.id}`)).body;
      expect(seen.anonymous).toBe(true);
      expect(seen.pseudonyms).toBeNull();
      expect(seen.calibration).toBeNull();
      for (const r of seen.roles) expect(r.speaker).toBeNull();
      const json = JSON.stringify(seen.roles);
      for (const id of [a.id, b.id, v.id]) expect(json).not.toContain(id);
      for (const p of seen.posts) expect(p.author?.type === "agent").toBe(false);
      const frames = socket.frames
        .map(
          (f) => f.event as { type?: string; debate?: { id: string; roles?: unknown; pseudonyms?: unknown } },
        )
        .filter((e) => e.type === "debate.updated" && e.debate?.id === t.id);
      expect(frames.length).toBeGreaterThan(0);
      for (const e of frames) {
        const s = JSON.stringify(e.debate?.roles ?? []);
        for (const id of [a.id, b.id, v.id]) expect(s).not.toContain(id);
        expect(e.debate?.pseudonyms ?? null).toBeNull();
      }
      socket.close();
    },
    SERVER_TEST_MS,
  );

  test(
    "anonymity: the list of who is thinking is the whole table; the checker isn't left alone on it",
    async () => {
      const { ana, caio, agent, base, workspaceId } = await team();
      const [lia, rui, vera] = [await agent("lia"), await agent("rui"), await agent("vera")];
      const socket = await TestSocket.open(caio.browser, workspaceId);
      script = (c, round) => {
        if (isCheck(c)) return JSON.stringify({ summary: "ok", checks: [] });
        if (round === null) return synthesis("x");
        return position(c.agent === "Lia" ? "a" : "b");
      };
      const t = (
        await call(ana, "POST", base, {
          title: "T",
          goal: "G",
          agentIds: [lia.id, rui.id, vera.id],
          rounds: 1,
          roles: [{ speaker: { type: "agent", id: vera.id }, role: "checker" }],
        })
      ).body;
      await settle();
      await socket.next(
        (f) =>
          isEvent(f, "debate.updated") &&
          (f.event as { debate?: { status?: string } }).debate?.status === "done",
      );
      const lists = socket.frames
        .map(
          (f) =>
            f.event as { type?: string; debate?: { id: string; phase: string; engagedAgentIds: string[] } },
        )
        .filter((e) => e.type === "debate.updated" && e.debate?.id === t.id && e.debate?.phase === "debating")
        .map((e) => [...(e.debate?.engagedAgentIds ?? [])].sort());
      expect(lists.length).toBeGreaterThan(0);
      const table = [lia.id, rui.id, vera.id].sort();
      for (const l of lists) expect(l).toEqual(table);
      socket.close();
    },
    SERVER_TEST_MS,
  );
});
