// A desk turn pays with its sector's credential, on the real provider lookup (#287 PR-5, R2): a local server stands in
// for OpenAI's API, and the installation holds its own Anthropic key all along. A sector whose execution profile names
// a credential it was granted answers on that key; once the grant is revoked, the turn fails closed and no key, the
// workspace's nor the installation's, is used in its place. A named model the key can't run is never sent to it.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { eq } from "drizzle-orm";
import { resetDeskRuntimeForTest } from "../src/integrations/desk-compiler";
import type { RunningServer } from "../src/server";
import { scriptedDesk } from "./desk-kit";
import { deskWorld } from "./desk-runtime-scenarios";
import { SERVER_TEST_MS, settle, startTestServer } from "./harness";
import { call } from "./route-calls";

const { sectorGrants, sectors, usageLines, workspaces } = schema;

interface Sent {
  key: string | null;
  model: string;
}
const sent: Sent[] = [];

const usage = { input_tokens: 100, output_tokens: 20, total_tokens: 120 };
const says = (text: string) => [
  {
    type: "response.output_item.added",
    output_index: 0,
    item: { type: "message", id: "msg", role: "assistant", content: [] },
  },
  {
    type: "response.content_part.added",
    output_index: 0,
    content_index: 0,
    part: { type: "output_text", text: "" },
  },
  { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
  {
    type: "response.output_item.done",
    output_index: 0,
    item: { type: "message", id: "msg", role: "assistant", content: [{ type: "output_text", text }] },
  },
  { type: "response.completed", response: { id: "resp", status: "completed", usage } },
];

let api: ReturnType<typeof Bun.serve>;
let server: RunningServer;
const okFetch: typeof fetch = Object.assign(async () => Response.json({ ok: true }), {
  preconnect: () => {},
});

beforeAll(async () => {
  api = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { model: string };
      sent.push({ key: req.headers.get("authorization"), model: body.model });
      return new Response(
        says("Answered by the sector")
          .map((e) => `data: ${JSON.stringify(e)}\n\n`)
          .join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  server = await startTestServer({
    realModels: true,
    fetchExternal: okFetch,
    modelBaseUrls: { openai: api.url.origin },
    env: {
      ANTHROPIC_API_KEY: "sk-ant-installation",
      ALLOW_PRIVATE_NETWORKS: "true",
      ALLOW_PLAINTEXT_INTEGRATIONS: "true",
    },
  });
}, SERVER_TEST_MS);
afterAll(async () => {
  resetDeskRuntimeForTest(server.deps);
  api.stop(true);
  await server?.stop();
}, SERVER_TEST_MS);
beforeEach(() => {
  sent.length = 0;
});

/**
 * A desk world whose workspace's primary key and its sector's own key are both OpenAI keys, the sector's granted to
 * it and named by its execution profile. Unpinned, the sector names no key and holds no grant: the workspace's answers.
 */
async function world(profile: Record<string, string> = {}, opts: { pinned?: boolean } = {}) {
  const pinned = opts.pinned ?? true;
  const w = await deskWorld(server, scriptedDesk());
  const key = async (label: string, apiKey: string) => {
    const res = await call(w.admin, "POST", `${w.w}/credentials`, { label, provider: "openai", apiKey });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };
  const workspaceKey = await key("Workspace", "sk-workspace-openai");
  const sectorKey = await key("Support", "sk-sector-openai");
  await server.deps.db
    .update(workspaces)
    .set({ primaryCredentialId: workspaceKey })
    .where(eq(workspaces.id, w.workspaceId));
  const grantId = newId("sgr");
  if (pinned)
    await server.deps.db.insert(sectorGrants).values({
      id: grantId,
      workspaceId: w.workspaceId,
      sectorId: w.sectorId,
      resourceKind: "credential",
      resourceId: sectorKey,
      mode: "use",
      createdBy: w.admin.user.id,
    });
  await server.deps.db
    .update(sectors)
    .set({ executionProfile: { ...(pinned ? { credentialId: sectorKey } : {}), ...profile } })
    .where(eq(sectors.id, w.sectorId));
  const turn = async (text: string) => {
    await w.post(text);
    await settle(server);
  };
  /** An operator's draft on a conversation the customer opened, and the calls only the draft made. */
  const draft = async () => {
    await w.joinSector(w.member);
    const res = await w.post("Hello");
    await settle(server);
    sent.length = 0;
    const conv = `${w.w}/desk/conversations/${res.body.conversationId as string}`;
    const drafted = await call(w.member, "POST", `${conv}/draft`, { instruction: "Be brief" });
    return { status: drafted.status, text: drafted.body.draft?.text, calls: [...sent] };
  };
  const revoke = () =>
    server.deps.db.update(sectorGrants).set({ revokedAt: new Date() }).where(eq(sectorGrants.id, grantId));
  return { ...w, turn, draft, revoke };
}

describe("a desk turn pays with its sector's credential", () => {
  test(
    "the sector's granted key answers on the sector's model, and on the provider's own fast model when none is named",
    async () => {
      const named = await world({ fastModel: "gpt-6.2-sol" });
      await named.turn("Hello");
      expect(sent).toEqual([{ key: "Bearer sk-sector-openai", model: "gpt-6.2-sol" }]);
      expect((await named.outbound()).map((r) => [r.body, r.deliveryStatus])).toEqual([
        ["Answered by the sector", "sent"],
      ]);
      const lines = await server.deps.db
        .select()
        .from(usageLines)
        .where(eq(usageLines.sectorId, named.sectorId));
      expect(lines.map((l) => [l.model, l.agentId, l.keySource])).toEqual([
        ["gpt-6.2-sol", null, "workspace"],
      ]);

      sent.length = 0;
      const unnamed = await world();
      await unnamed.turn("Hello");
      expect(sent).toEqual([{ key: "Bearer sk-sector-openai", model: "gpt-6-luna" }]);
    },
    SERVER_TEST_MS,
  );

  test(
    "with no model named anywhere, an operator's draft runs on the answering key's own fast model, never a Claude default",
    async () => {
      const pinned = await world();
      expect(await pinned.draft()).toEqual({
        status: 200,
        text: "Answered by the sector",
        calls: [{ key: "Bearer sk-sector-openai", model: "gpt-6-luna" }],
      });
      const primary = await world({}, { pinned: false });
      expect(await primary.draft()).toEqual({
        status: 200,
        text: "Answered by the sector",
        calls: [{ key: "Bearer sk-workspace-openai", model: "gpt-6-luna" }],
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "once the sector's grant is revoked, the turn fails closed: neither the workspace's key nor the installation's answers",
    async () => {
      const w = await world({ fastModel: "gpt-6.2-sol" });
      await w.revoke();
      await w.turn("Hello");
      expect(sent).toEqual([]);
      expect(await w.outbound()).toHaveLength(0);
      const lines = await server.deps.db.select().from(usageLines).where(eq(usageLines.sectorId, w.sectorId));
      expect(lines).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "a bridge model the sector's key can't run is never sent to it",
    async () => {
      const w = await world();
      expect(
        (
          await w.patch({
            deskConfig: { debounceMs: 0, tools: ["save_lead_field"], model: "claude-opus-5-5" },
          })
        ).status,
      ).toBe(200);
      // The sector's lookup refuses the pairing itself, so no provider ever gets a model it doesn't run.
      const runtime = server.deps.runtime;
      const lookup = runtime.providerForSector.bind(runtime);
      const answers: unknown[] = [];
      runtime.providerForSector = async (workspaceId, sectorId, m) => {
        const got = await lookup(workspaceId, sectorId, m);
        answers.push("error" in got ? got : { kind: got.kind });
        return got;
      };
      try {
        await w.turn("Hello");
      } finally {
        runtime.providerForSector = lookup;
      }
      expect(answers).toEqual([{ error: "unsupported_provider" }]);
      expect(sent).toEqual([]);
      expect(await w.outbound()).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );
});
