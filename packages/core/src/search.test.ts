import { describe, expect, test } from "bun:test";
import {
  type AccessWorld,
  type ChunkInput,
  type ChunkScope,
  canRead,
  memorySearch,
  type SourceRef,
  type Viewer,
} from "./search";

describe("memorySearch", () => {
  test("enforces workspace, channel, private and agent-user intersection scopes", async () => {
    const world: AccessWorld = {
      publicChannels: new Set(["pub"]),
      members: new Map([
        ["pub", new Set(["user:u1"])],
        ["priv", new Set(["user:u1"])],
        ["bot", new Set(["agent:a1", "user:u2"])],
      ]),
      workspaceMembers: new Set(["user:u1", "user:u2"]),
    };
    const index = memorySearch(world);
    const chunk = (title: string, text: string, scope: ChunkScope): ChunkInput => ({
      workspaceId: "ws1",
      ordinal: 0,
      title,
      text,
      scope,
      url: `/${title}`,
      updatedAt: "2026-10-22T00:00:00Z",
    });

    await index.upsert({ kind: "wiki", id: "w_pub" }, [
      chunk("pub", "orçamento geral", { kind: "channel", channelId: "pub" }),
    ]);
    await index.upsert({ kind: "message", id: "m_priv" }, [
      chunk("priv", "orçamento privado", { kind: "channel", channelId: "priv" }),
    ]);
    await index.upsert({ kind: "message", id: "m_bot" }, [
      chunk("bot", "orçamento bot", { kind: "channel", channelId: "bot" }),
    ]);
    await index.upsert({ kind: "wiki", id: "w_secret" }, [
      chunk("secret", "orçamento secreto", { kind: "private", principals: ["user:u1"] }),
    ]);

    const ids = async (viewer: Viewer, query: string) =>
      (await index.search(viewer, query)).map((hit) => hit.source.id).sort();

    expect(await ids({ workspaceId: "ws1", userId: "u2" }, "orcamento")).toEqual(["m_bot", "w_pub"]);
    expect(await ids({ workspaceId: "ws1", userId: "u1" }, "orcamento")).toEqual([
      "m_priv",
      "w_pub",
      "w_secret",
    ]);
    expect(await ids({ workspaceId: "ws1", agentId: "a1", userId: "u1" }, "orcamento")).toEqual([]);
    expect(await ids({ workspaceId: "ws1", agentId: "a1", userId: "u2" }, "orcamento")).toEqual(["m_bot"]);
    expect(await ids({ workspaceId: "ws2", userId: "u1" }, "orcamento")).toEqual([]);

    const secretRef: SourceRef = { kind: "wiki", id: "w_secret" };
    await index.remove(secretRef);
    expect(await ids({ workspaceId: "ws1", userId: "u1" }, "orcamento")).toEqual(["m_priv", "w_pub"]);
    expect(canRead(world, { workspaceId: "ws1", userId: "u2" }, "ws1", { kind: "workspace" })).toBe(true);
    expect(canRead(world, { workspaceId: "ws1", userId: "u3" }, "ws1", { kind: "workspace" })).toBe(false);
  });
});
