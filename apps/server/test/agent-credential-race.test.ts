import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Api, ApiError, createClient } from "@vanr/client";
import type { CredentialProvider } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { eq } from "drizzle-orm";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { seedWorkspace } from "./seed";

const { agents, credentials } = schema;

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer({ realModels: true, env: { ANTHROPIC_API_KEY: "sk-ant-installation" } });
}, SERVER_TEST_MS);
afterAll(() => server?.stop(), SERVER_TEST_MS);

let n = 0;
async function team() {
  const ana = await signedIn(server, "Ana", `ana${++n}@credential-race.test`);
  const { workspaceId } = await seedWorkspace(server, ana, "Bakery");
  const client: Api = createClient({
    baseUrl: ana.browser.base,
    fetch: (url, init) => ana.browser.fetch(url, init),
  }).api;
  const key = (provider: CredentialProvider) =>
    client.createCredential({
      workspaceId,
      body: { label: provider, provider, apiKey: `sk-${provider}-key` },
    });
  const primary = async (provider: CredentialProvider) => {
    const { id } = await key(provider);
    await client.updateSettings({ workspaceId, body: { primaryCredentialId: id } });
    return id;
  };
  const revoke = (credentialId: string) => client.deleteCredential({ workspaceId, credentialId });
  const create = async (name: string, more: { model?: string; credentialId?: string } = {}) => {
    const { id: agentId } = await client.getPrincipalAgent({ workspaceId });
    const body = { name, model: more.model ?? "claude-haiku-5-5", credentialId: more.credentialId ?? null };
    return client.updateAgent({ workspaceId, agentId, body });
  };
  return { client, workspaceId, key, primary, revoke, create };
}

function revokedFirst(work: () => Promise<unknown>) {
  const { db } = server.deps;
  const open = db.transaction;
  const ran = { yes: false };
  db.transaction = async (...args) => {
    db.transaction = open;
    ran.yes = true;
    await work();
    return (await open.apply(db, args)) as never;
  };
  return ran;
}

function savedFirst(work: () => Promise<unknown>) {
  const { db } = server.deps;
  const open = db.transaction;
  let landed: Promise<unknown> = Promise.reject(new Error("no transaction opened"));
  landed.catch(() => {});
  db.transaction = async (body, config) => {
    db.transaction = open;
    return (await open.call(
      db,
      async (tx) => {
        // Start without awaiting: PGlite serializes work behind this open transaction so it lands right after commit.
        landed = work();
        return body(tx);
      },
      config,
    )) as never;
  };
  return () => landed;
}

const refusal = async (call: Promise<unknown>) => {
  const err = await call.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(err instanceof ApiError)) throw new Error(`expected an ApiError, got ${err}`);
  return [err.status, err.params?.field];
};

const agentRow = async (agentId: string) => {
  const [row] = await server.deps.db.select().from(agents).where(eq(agents.id, agentId));
  return row;
};

describe("a key revoked right before the agent's write", () => {
  test(
    "switching an agent to that key is refused, and the agent stays as it was",
    async () => {
      const { client, workspaceId, key, revoke, create } = await team();
      const { id: agentId } = await create("lia");
      const { id } = await key("openai");
      const before = await agentRow(agentId);
      const ran = revokedFirst(() => revoke(id));
      const edit = client.updateAgent({
        workspaceId,
        agentId,
        body: { credentialId: id, model: "gpt-6.2-sol", name: "Sol" },
      });
      expect(await refusal(edit)).toEqual([400, "credentialId"]);
      expect(ran.yes).toBe(true);
      expect(await agentRow(agentId)).toEqual(before);
    },
    SERVER_TEST_MS,
  );

  test(
    "editing to another model of the primary key's provider is refused once that key is revoked",
    async () => {
      const { client, workspaceId, primary, revoke, create } = await team();
      const id = await primary("openai");
      const { id: agentId, model } = await create("lia", { model: "gpt-6-luna" });
      expect(model).toBe("gpt-6-luna");
      const ran = revokedFirst(() => revoke(id));
      const edit = client.updateAgent({ workspaceId, agentId, body: { model: "gpt-6.2-sol" } });
      expect(await refusal(edit)).toEqual([400, "model"]);
      expect(ran.yes).toBe(true);
      expect((await agentRow(agentId))?.model).toBe("gpt-6-luna");
    },
    SERVER_TEST_MS,
  );

  test(
    "choosing another model in the harness is refused once the primary key is revoked",
    async () => {
      const { client, workspaceId, primary, revoke, create } = await team();
      const id = await primary("openai");
      const { id: agentId } = await create("lia", { model: "gpt-6-luna" });
      const ran = revokedFirst(() => revoke(id));
      const pick = client.setAgentRuntime({
        workspaceId,
        agentId,
        body: { harness: "model", model: "gpt-6.2-sol" },
      });
      expect(await refusal(pick)).toEqual([400, "model"]);
      expect(ran.yes).toBe(true);
      expect((await agentRow(agentId))?.model).toBe("gpt-6-luna");
    },
    SERVER_TEST_MS,
  );
});

describe("back to the model, and an installation with no key of its own", () => {
  const onRunner = (agentId: string) =>
    server.deps.db.update(agents).set({ harnessKind: "claude_code" }).where(eq(agents.id, agentId));
  const toModel = (client: Api, workspaceId: string, agentId: string) =>
    client.setAgentRuntime({ workspaceId, agentId, body: { harness: "model" } });

  test(
    "coming back from a runner, the saved model stays if the key still runs it, else its provider's default takes over",
    async () => {
      const { client, workspaceId, primary, revoke, create } = await team();
      const id = await primary("openai");
      const { id: agentId } = await create("lia", { model: "gpt-6-luna" });
      await onRunner(agentId);
      expect((await toModel(client, workspaceId, agentId)).resolvedModel).toBe("gpt-6-luna");

      await onRunner(agentId);
      const ran = revokedFirst(() => revoke(id));
      const back = await toModel(client, workspaceId, agentId);
      expect(ran.yes).toBe(true);
      expect([back.harness, back.resolvedModel]).toEqual(["model", "claude-haiku-5-5"]);
      expect((await agentRow(agentId))?.model).toBe("claude-haiku-5-5");
    },
    SERVER_TEST_MS,
  );

  test(
    "with no key answering, a model of the provider that just lost its key is refused; a new agent still starts",
    async () => {
      const { config } = server.deps;
      const installed = config.model;
      config.model = { provider: "workspace_only" };
      try {
        const { client, workspaceId, primary, revoke, create } = await team();
        expect((await client.getPrincipalAgent({ workspaceId })).model).toBe("claude-haiku-5-5");
        const id = await primary("openai");
        const { id: agentId } = await create("lia", { model: "gpt-6-luna" });

        let ran = revokedFirst(() => revoke(id));
        const pick = client.setAgentRuntime({
          workspaceId,
          agentId,
          body: { harness: "model", model: "gpt-6.2-sol" },
        });
        expect(await refusal(pick)).toEqual([400, "model"]);
        expect(ran.yes).toBe(true);

        const again = await primary("openai");
        ran = revokedFirst(() => revoke(again));
        const edit = client.updateAgent({ workspaceId, agentId, body: { model: "gpt-6.2-sol" } });
        expect(await refusal(edit)).toEqual([400, "model"]);
        expect(ran.yes).toBe(true);
        expect((await agentRow(agentId))?.model).toBe("gpt-6-luna");
      } finally {
        config.model = installed;
      }
    },
    SERVER_TEST_MS,
  );
});

describe("the test model of a development installation", () => {
  async function lia(body: { harness: "model"; model?: string }) {
    const { config } = server.deps;
    const installed = config.model;
    config.model = { provider: "fake", delayMs: 0, forced: false };
    try {
      const { client, workspaceId, primary, revoke, create } = await team();
      const id = await primary("openai");
      const { id: agentId } = await create("lia", { model: "gpt-6-luna" });
      await server.deps.db.update(agents).set({ harnessKind: "codex" }).where(eq(agents.id, agentId));
      const ran = revokedFirst(() => revoke(id));
      const saved = await client.setAgentRuntime({ workspaceId, agentId, body });
      expect(ran.yes).toBe(true);
      return [saved.harness, saved.resolvedModel, (await agentRow(agentId))?.model];
    } finally {
      config.model = installed;
    }
  }

  test(
    "back to the model, the saved one stays: the test model runs it, as it does once the key is gone",
    async () => {
      expect(await lia({ harness: "model" })).toEqual(["model", "gpt-6-luna", "gpt-6-luna"]);
    },
    SERVER_TEST_MS,
  );

  test(
    "another model of the provider that lost its key is taken: the test model runs it too",
    async () => {
      expect(await lia({ harness: "model", model: "gpt-6.2-sol" })).toEqual([
        "model",
        "gpt-6.2-sol",
        "gpt-6.2-sol",
      ]);
    },
    SERVER_TEST_MS,
  );
});

describe("a key revoked while the agent's write is open", () => {
  test(
    "the agent is saved, then the revocation takes it off the key",
    async () => {
      const { client, workspaceId, key, revoke, create } = await team();
      const { id } = await key("openai");
      const landed = savedFirst(() => revoke(id));
      const agent = await create("sol", { credentialId: id, model: "gpt-6.2-sol" });
      await landed();
      const [cred] = await server.deps.db.select().from(credentials).where(eq(credentials.id, id));
      expect(cred?.revokedAt).not.toBeNull();
      expect((await agentRow(agent.id))?.credentialId).toBeNull();

      const other = await key("openai");
      await client.updateSettings({ workspaceId, body: { primaryCredentialId: null } });
      const { id: agentId } = await create("lia");
      const later = savedFirst(() => revoke(other.id));
      await client.updateAgent({
        workspaceId,
        agentId,
        body: { credentialId: other.id, model: "gpt-6.2-sol" },
      });
      await later();
      expect((await agentRow(agentId))?.credentialId).toBeNull();
    },
    SERVER_TEST_MS,
  );
});
