// The pure rules under the conversation: who answers a text (the server's own rule) and where the
// "New" line goes.
import { describe, expect, test } from "bun:test";
import type { DirectoryMember, Message } from "@vanr/contract";
import { parseMentions } from "@vanr/engine/text";
import { answering, mentionedAgents } from "./Composer.tsx";
import { firstUnreadId, rowsOf } from "./MessageLog.tsx";

const agent = (
  id: string,
  handle: string,
  replyMode: DirectoryMember["replyMode"] = "mention",
): DirectoryMember => ({
  id,
  type: "agent",
  name: handle,
  handle,
  replyMode,
});
const people: DirectoryMember[] = [
  agent("agt_lia", "lia", "auto"),
  agent("agt_rui", "rui"),
  agent("agt_zed", "zed", "silent"),
  { id: "usr_ana", type: "person", name: "Ana", handle: "ana" },
];

describe("who answers", () => {
  test("mentions in the order of the text; a silent one is named as silenced", () => {
    expect(mentionedAgents("@rui and @lia, please", people)).toEqual(["agt_rui", "agt_lia"]);
    expect(mentionedAgents("mail lia@shop.test", people)).toEqual([]);
    expect(answering("@zed @rui?", people, { isDm: false })).toMatchObject({
      ids: ["agt_rui"],
      silenced: ["agt_zed"],
      reason: "mention",
    });
  });

  test("the composer reads mentions as the server routes them, next to punctuation too", () => {
    const mentionOnly = [agent("agt_lia", "lia"), agent("agt_rui", "rui")];
    expect(answering("(@lia) can you help?", mentionOnly, { isDm: false })).toMatchObject({
      ids: ["agt_lia"],
      reason: "mention",
    });
    const handleOf = new Map([
      ["agt_lia", "lia"],
      ["agt_rui", "rui"],
    ]);
    for (const text of [
      "(@lia) can you help?",
      "@lia, @rui: both?",
      "ping @LIA!",
      "mail lia@shop.test",
      "@@lia",
      "[@rui]",
      "@lia_x and @rui-",
    ])
      expect(mentionedAgents(text, mentionOnly).map((id) => handleOf.get(id))).toEqual(
        parseMentions(text).filter((handle) => handle === "lia" || handle === "rui"),
      );
  });

  test("without a mention: the agents on auto, else nobody; in a DM, its agent", () => {
    expect(answering("anyone?", people, { isDm: false })).toMatchObject({ ids: ["agt_lia"], reason: "auto" });
    expect(answering("anyone?", [agent("agt_rui", "rui")], { isDm: false }).ids).toEqual([]);
    expect(answering("hi", [agent("agt_rui", "rui", "auto")], { isDm: true })).toMatchObject({
      ids: ["agt_rui"],
      reason: "dm",
    });
  });

  test("in a thread: the agents that spoke there, less the muted ones; a mention still calls a muted one", () => {
    const thread = { isDm: false, threadAgentIds: ["agt_rui", "agt_lia"], mutedAgentIds: ["agt_rui"] };
    expect(answering("and then?", people, thread)).toMatchObject({ ids: ["agt_lia"], reason: "thread" });
    expect(answering("@rui and then?", people, thread).ids).toEqual(["agt_rui"]);
  });
});

const msg = (id: string, author: string, minute: number, local?: Message["local"]): Message => ({
  id,
  actions: [],
  agentMentionIds: [],
  author: { type: "person", id: author },
  body: id,
  channelId: "ch_general",
  clientId: null,
  createdAt: new Date(Date.UTC(2026, 10, 30, 12, minute)).toISOString(),
  editedAt: null,
  memories: [],
  meta: {},
  reactions: [],
  receipts: { claimedBy: [], handled: [], viewedBy: [] },
  replyCount: 0,
  runId: null,
  threadId: null,
  usage: null,
  ...(local === undefined ? {} : { local }),
});

describe("the New line", () => {
  const list = [
    msg("a", "usr_jonas", 0),
    msg("b", "usr_jonas", 1),
    msg("c", "usr_ana", 2),
    msg("d", "usr_jonas", 3),
  ];

  test("goes above the unread-th message someone else wrote, counting back from the end", () => {
    expect(firstUnreadId(list, "usr_ana", 2)).toBe("b");
    expect(firstUnreadId(list, "usr_ana", 1)).toBe("d");
    expect(firstUnreadId(list, "usr_ana", 0)).toBe(null);
    // More unread than loaded: the line can't be placed.
    expect(firstUnreadId(list, "usr_ana", 9)).toBe(null);
    // A post of this tab still on its way never counts.
    expect(firstUnreadId([...list, msg("e", "usr_jonas", 4, "pending")], "usr_ana", 1)).toBe("d");
  });

  test("breaks a run of one author's messages and sits after the day label", () => {
    const rows = rowsOf(list, "b");
    expect(
      rows.map((row) => (row.kind === "message" ? `${row.key}${row.continued ? "+" : ""}` : row.kind)),
    ).toEqual(["day", "a", "new", "b", "c", "d"]);
    expect(rowsOf(list, null).map((row) => row.kind)).not.toContain("new");
  });
});
