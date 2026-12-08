// The Principal Agent's gaps closed in review: it starts with every built-in area; it posts only where whoever asked
// reads, checked again when it runs; a queued email of an agent that became the Principal never goes; its access
// saves and its identity revoke work on what was stored before it took the role; an approval of a sector it was asked
// outside any conversation counts only for that sector's people.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { lockPrincipal, takePrincipal } from "../src/agents";
import { channelInWorkspace } from "../src/channels";
import { agentConnections, grantsOf, replaceGrants } from "../src/integrations/access";
import { deliverAgentMail } from "../src/integrations/agent-mail-inbox";
import { BUILTIN_SCOPES } from "../src/integrations/catalog";
import { toolsFor } from "../src/integrations/tools";
import type { AgentMailItem } from "../src/outbox";
import type { RunningServer } from "../src/server";
import { body, SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { memberOf, type Person, principalIn, seedChannel, seedWorkspace } from "./seed";
import { seedAgent, toolRun } from "./tool-run";

const { approvals, channelMemberships, connections, sectors, sectorMembers } = schema;

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server?.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@principal-gaps.test`;

async function world() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Forge");
  const carla = await memberOf(server, workspaceId, "Carla", email("carla"));
  const principal = await principalIn(server, workspaceId);
  const api = (who: Person) => (method: string, path: string, data?: unknown) =>
    who.browser.json(`/api/v1/workspaces/${workspaceId}${path}`, method, data);
  return { ana, carla, workspaceId, general, principal, api };
}

describe("the Principal Agent's review gaps", () => {
  test(
    "R1: a new workspace's Principal holds every built-in area and no connector",
    async () => {
      const w = await world();
      const grants = await grantsOf(server.deps.db, w.principal.id);
      expect(grants.map((g) => g.scope).sort()).toEqual(BUILTIN_SCOPES.map((s) => s.id).sort());
      expect(grants.every((g) => g.connectionId === "")).toBe(true);
      const channel = await channelInWorkspace(server.deps.db, w.workspaceId, w.general);
      if (!channel) throw new Error("no #general");
      const names = (await toolsFor(server.deps, w.principal, { channel, threadId: null, cloud: true })).map(
        (t) => t.name,
      );
      for (const t of ["search", "open_wiki_page", "list_bases", "list_issues", "remember"])
        expect(names).toContain(t);
      expect(names.filter((t) => t.startsWith("mail_") || t.startsWith("inbox_"))).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "R2: it posts in a private channel only for someone in it, checked again when the post runs",
    async () => {
      const w = await world();
      const vault = await seedChannel(server, w.workspaceId, {
        name: `vault${n}`,
        visibility: "private",
        members: [w.ana],
      });
      await server.deps.db
        .insert(channelMemberships)
        .values({ channelId: vault, memberType: "agent", memberId: w.principal.id });
      const post = (asker: Person, onAsk: () => Promise<void> = async () => {}) => {
        let asked = 0;
        const r = toolRun(server, {
          workspaceId: w.workspaceId,
          agent: w.principal,
          channelId: w.general,
          asker,
        });
        return r.then(async (run) => ({
          out: await run.call(
            "post_message",
            { channel: `#vault${n}`, text: `Vault note ${n}` },
            {
              requestApproval: async (req) => {
                asked++;
                await onAsk();
                return {
                  id: "apv_t",
                  decision: "approved",
                  reason: null,
                  byName: "x",
                  payloadHash: req.payloadHash,
                };
              },
            },
          ),
          asked: () => asked,
        }));
      };
      const outsider = await post(w.carla);
      expect(outsider.out.isError).toBe(true);
      expect(outsider.out.content).toContain(`No channel #vault${n}`);
      expect(outsider.asked()).toBe(0);
      expect((await post(w.ana)).out.isError).toBe(false);
      // Carla is in the channel when she asks and out of it before it runs.
      await server.deps.db
        .insert(channelMemberships)
        .values({ channelId: vault, memberType: "person", memberId: w.carla.user.id });
      const left = await post(w.carla, async () => {
        await server.deps.db
          .delete(channelMemberships)
          .where(
            and(eq(channelMemberships.channelId, vault), eq(channelMemberships.memberId, w.carla.user.id)),
          );
      });
      expect(left.asked()).toBe(1);
      expect(left.out.isError).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "R5, R6: once an agent becomes the Principal, its queued email fails; its access saves and its identity revoke still work",
    async () => {
      const w = await world();
      const lia = await seedAgent(server, w.workspaceId, w.ana, { name: "Lia" });
      const own = newId("conn");
      await server.deps.db.insert(connections).values({
        id: own,
        workspaceId: w.workspaceId,
        connector: "linear",
        label: "Lia's",
        authKind: "api_key",
        agentId: lia.id,
      });
      await replaceGrants(server.deps.db, w.workspaceId, lia.id, [{ connectionId: "", scope: "*" }]);
      await server.deps.db.transaction(async (tx) => {
        await lockPrincipal(tx, w.workspaceId);
        await takePrincipal(tx, w.workspaceId, lia.id);
      });
      const item = { inboxId: "inb_x" } as AgentMailItem;
      await expect(
        deliverAgentMail(server.deps, { workspaceId: w.workspaceId, agentId: lia.id }, item),
      ).rejects.toThrow("The agent can no longer send email");

      const api = w.api(w.ana);
      const base = `/agents/${lia.id}`;
      const shown = await body(await api("GET", `${base}/scopes`));
      expect(
        (await api("PUT", `${base}/scopes`, { scopes: shown.scopes, version: shown.version })).status,
      ).toBe(200);
      const off = BUILTIN_SCOPES.filter((s) => s.id !== "wiki:write").map((s) => ({
        connectionId: "",
        scope: s.id,
      }));
      expect((await api("PUT", `${base}/access`, { scopes: off })).status).toBe(200);
      const access = await body(await api("GET", `${base}/access`));
      expect(access.builtins.find((b: { scope: string }) => b.scope === "wiki:write")?.enabled).toBe(false);

      expect(await agentConnections(server.deps.db, lia.id)).toEqual([]);
      expect(await body(await api("POST", `${base}/identity/revoke`))).toEqual({ revoked: 1 });
    },
    SERVER_TEST_MS,
  );

  test(
    "R7: a pending approval of a sector, asked outside any conversation, counts only for that sector's people",
    async () => {
      const w = await world();
      const sectorId = newId("sec");
      await server.deps.db
        .insert(sectors)
        .values({ id: sectorId, workspaceId: w.workspaceId, name: "Vault", slug: `vault-${n}` });
      await server.deps.db
        .insert(sectorMembers)
        .values({ workspaceId: w.workspaceId, sectorId, userId: w.carla.user.id, role: "member" });
      const dora = await memberOf(server, w.workspaceId, "Dora", email("dora"));
      await server.deps.db.insert(approvals).values({
        id: newId("apv"),
        workspaceId: w.workspaceId,
        agentId: w.principal.id,
        channelId: null,
        sectorId,
        requesterUserId: w.ana.user.id,
        tool: "trigger_sector_process",
        scope: "tool:trigger_sector_process",
        title: "Start a process",
        effect: "K2",
        payloadHash: "seen",
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      const queued = async (who: Person) =>
        (await body(await w.api(who)("GET", "/agents/principal"))).queuedApprovals;
      expect(await queued(dora)).toBe(0);
      expect(await queued(w.carla)).toBe(1);
      expect(await queued(w.ana)).toBe(1);
    },
    SERVER_TEST_MS,
  );
});
