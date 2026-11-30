import { describe, expect, test } from "bun:test";
import { canTalkTo, isStopRequest, type RouteAgent, route } from "./route";

const agent = (id: string, over: Partial<RouteAgent> = {}): RouteAgent => ({
  id,
  ownerUserId: "owner",
  visibilityMode: "everyone",
  audienceUserIds: [],
  planOwnerUserId: null,
  ...over,
});
const lia = agent("lia");
const theo = agent("theo", { visibilityMode: "owner" });
const rui = agent("rui");
const ids = (xs: { id: string }[]) => xs.map((x) => x.id);

describe("routing", () => {
  test("a mention rules; an agent outside the channel is blocked", () => {
    const r = route({
      authorUserId: "ana",
      mentioned: [lia, rui],
      inChannel: [{ agent: lia, mode: "mention" as const }],
      isDm: false,
      threadAgentIds: [],
    });
    expect(ids(r.targets)).toEqual(["lia"]);
    expect(r.blocked.map((b) => [b.agent.id, b.reason])).toEqual([["rui", "not_in_channel"]]);
  });

  test("no mention: the auto mode in the channel, follow-up in the thread, DM with an agent", () => {
    const inChannel = [
      { agent: lia, mode: "auto" as const },
      { agent: rui, mode: "mention" as const },
    ];
    const base = { authorUserId: "ana", mentioned: [], inChannel, isDm: false, threadAgentIds: [] };
    expect(ids(route(base).targets)).toEqual(["lia"]);
    expect(ids(route({ ...base, threadAgentIds: ["rui"] }).targets)).toEqual(["rui"]);
    expect(
      ids(route({ ...base, isDm: true, inChannel: [{ agent: rui, mode: "mention" as const }] }).targets),
    ).toEqual(["rui"]);
  });

  test("visibility: owner and list of people", () => {
    const inChannel = [{ agent: theo, mode: "mention" as const }];
    const r = route({ authorUserId: "ana", mentioned: [theo], inChannel, isDm: false, threadAgentIds: [] });
    expect(r.targets).toEqual([]);
    expect(r.blocked[0]?.reason).toBe("audience");
    const ok = route({
      authorUserId: "owner",
      mentioned: [theo],
      inChannel,
      isDm: false,
      threadAgentIds: [],
    });
    expect(ids(ok.targets)).toEqual(["theo"]);
    const people = agent("p", { visibilityMode: "people", audienceUserIds: ["ana"] });
    const r2 = route({
      authorUserId: "ana",
      mentioned: [people],
      inChannel: [{ agent: people, mode: "mention" as const }],
      isDm: false,
      threadAgentIds: [],
    });
    expect(ids(r2.targets)).toEqual(["p"]);
  });

  test("personal plan: only whoever paired talks to the agent, whatever the visibility", () => {
    // Open visibility, but the agent's harness runs on Bia's plan: Ana is left out, even the agent's owner.
    const plan = agent("plan", { planOwnerUserId: "bia" });
    const inChannel = [{ agent: plan, mode: "auto" as const }];
    const base = { mentioned: [plan], inChannel, isDm: false, threadAgentIds: [] };
    const ana = route({ ...base, authorUserId: "ana" });
    expect(ana.targets).toEqual([]);
    expect(ana.blocked.map((b) => [b.agent.id, b.reason])).toEqual([["plan", "personal_plan"]]);
    expect(route({ ...base, authorUserId: "owner" }).blocked[0]?.reason).toBe("personal_plan");
    expect(ids(route({ ...base, authorUserId: "bia" }).targets)).toEqual(["plan"]);
    // Without a mention (auto, DM, thread) the same applies.
    expect(route({ ...base, mentioned: [], authorUserId: "ana" }).blocked[0]?.reason).toBe("personal_plan");
    expect(route({ ...base, mentioned: [], isDm: true, authorUserId: "ana" }).targets).toEqual([]);
    // The plan also wins over a closed visibility: Bia talks even outside the list.
    const closed = agent("closed", { visibilityMode: "owner", planOwnerUserId: "bia" });
    expect(canTalkTo(closed, "bia")).toBe(true);
    expect(canTalkTo(closed, "owner")).toBe(false);
  });

  test("when the agent speaks: silent doesn't speak even when mentioned; a muted thread only with a mention", () => {
    const inChannel = [
      { agent: lia, mode: "auto" as const },
      { agent: rui, mode: "silent" as const },
    ];
    const base = { authorUserId: "ana", inChannel, isDm: false, threadAgentIds: [] as string[] };
    const silenced = route({ ...base, mentioned: [rui] });
    expect(silenced.targets).toEqual([]);
    expect(silenced.blocked.map((b) => [b.agent.id, b.reason])).toEqual([["rui", "silent"]]);
    // In a DM the channel's mode doesn't apply.
    const [ruiSilent] = inChannel.slice(1);
    expect(
      ids(route({ ...base, inChannel: ruiSilent ? [ruiSilent] : [], mentioned: [], isDm: true }).targets),
    ).toEqual(["rui"]);
    // A thread muted for Lia: without a mention she doesn't carry on (nor through auto); with a mention, she does.
    const thread = { ...base, mentioned: [], threadAgentIds: ["lia"], mutedAgentIds: ["lia"] };
    expect(route(thread).targets).toEqual([]);
    expect(route({ ...base, mentioned: [], mutedAgentIds: ["lia"] }).targets).toEqual([]);
    expect(ids(route({ ...thread, mentioned: [lia] }).targets)).toEqual(["lia"]);
    // Silent in the channel, it doesn't carry on a thread it already spoke in either.
    expect(route({ ...base, mentioned: [], threadAgentIds: ["rui"] }).targets).toEqual([]);
    // Why the targets answer: the triage reads only `auto`.
    expect(route({ ...base, mentioned: [] }).reason).toBe("auto");
    expect(route({ ...base, mentioned: [lia] }).reason).toBe("mention");
  });

  test("a repeated mention counts once", () => {
    const r = route({
      authorUserId: "ana",
      mentioned: [lia, lia],
      inChannel: [{ agent: lia, mode: "auto" as const }],
      isDm: false,
      threadAgentIds: [],
    });
    expect(ids(r.targets)).toEqual(["lia"]);
  });

  test("stop request", () => {
    expect(isStopRequest("@lia pare")).toBe(true);
    expect(isStopRequest("stop!")).toBe(true);
    expect(isStopRequest("pare de usar vírgula")).toBe(false);
    expect(isStopRequest("@lia")).toBe(false);
  });
});
