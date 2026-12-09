import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { DebateDestination } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { payloadHash } from "@vanr/engine/effects";
import { fakeProvider } from "@vanr/engine/models/fake";
import type { ModelRequest } from "@vanr/engine/models/types";
import { eq } from "drizzle-orm";
import { report, textProvider } from "../src/debate-benchmark";
import { answerRound, CHECKER_SOURCE_CHARS, excerptAround } from "../src/debates";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { call, seedAgent, ws } from "./route-calls";
import { memberOf, type Person, seedWorkspace } from "./seed";

type Call = { agent: string; system: string; prompt: string };
type Script = (call: Call, round: number | null) => string;

const lastText = (req: ModelRequest) =>
  req.messages
    .at(-1)
    ?.content.flatMap((c) => (c.type === "text" ? [c.text] : []))
    .join("") ?? "";

const position = (answer: string, confidence = 0.6, evidence: string[] = []) =>
  `I argue for ${answer}.\n${JSON.stringify({ answer, confidence, reason: "", evidence })}`;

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
  // The workspace's one agent: each call makes a new one its Principal Agent. A table of several agents was a
  // multi-bot debate (sectors debate now, #287).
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

describe("calibrated debate", () => {});

describe("calibrated debate: who gets a lens", () => {});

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

describe("roles", () => {});

describe("an anonymous table keeps who holds a role hidden", () => {});

async function openWithBeto(ctx: Team) {
  const a = await ctx.agent("ari");
  script = (_c, round) => (round === null ? synthesis("Yes") : position("Yes"));
  const t = (
    await call(ctx.ana, "POST", ctx.base, {
      title: "Open table",
      goal: "Decide",
      agentIds: [a.id],
      speakers: [
        { type: "agent", id: a.id },
        { type: "person", id: ctx.beto.user.id },
      ],
      rounds: 1,
      options: ["Yes", "No"],
    })
  ).body;
  await settle();
  return { t, a };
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
      expect(d.track.roundLimit[0]?.majority).toMatchObject({ total: 2, winner: "Yes" });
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
  const a = await ctx.agent("dora");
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
      agentIds: [a.id],
      rounds: 0,
      ...(channelId ? { channelId } : {}),
    })
  ).body;
  await settle();
  return { t, a };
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
});

describe("attacks: private channel, restricted pages and anonymity", () => {});
