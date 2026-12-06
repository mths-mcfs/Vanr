// A key revoked while an agent is being saved on it. The save checks the key and the model inside the transaction that
// writes the agent, after holding the workspace's keys, and the revocation holds the same row: whichever comes first,
// no agent ends up on a revoked key, nor on a model whose provider just lost the workspace's last key.
// The test forces each order on the real server. Revoked first: the revocation runs right before the save's
// transaction opens, after everything the save checked before it (the old window). Saved first: the revocation is
// asked while the save's transaction is open, and lands after it commits.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Api, ApiError, createClient } from "@vanr/client";
import type { CredentialProvider } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { seedWorkspace } from "./seed";

const { agents, credentials } = schema;

let server: RunningServer;
beforeAll(async () => {
  // The installation's Anthropic key answers when a workspace has none: an OpenAI model is then refused.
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
  const create = (handle: string, more: { model?: string; credentialId?: string } = {}) =>
    client.createAgent({ workspaceId, body: { name: handle, handle, role: "support", ...more } });
  return { client, workspaceId, key, primary, revoke, create };
}

/**
 * Runs `work` once, as the next transaction opens: after all the request checked before it. Returns whether it ran,
 * so a write that opens no transaction fails the test instead of passing it unforced.
 */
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

/**
 * Starts `work` inside the next transaction, before its first statement, without waiting for it: it lands once that
 * transaction commits (PGlite runs one at a time, as the held keys make Postgres do). `landed` settles after it.
 */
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
const byHandle = async (workspaceId: string, handle: string) =>
  server.deps.db
    .select()
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.handle, handle)));

describe("a key revoked right before the agent's write", () => {
  test(
    "creating an agent on that key is refused, and no agent is left on it",
    async () => {
      const { workspaceId, key, revoke, create } = await team();
      const { id } = await key("openai");
      const ran = revokedFirst(() => revoke(id));
      expect(await refusal(create("sol", { credentialId: id, model: "gpt-6.2-sol" }))).toEqual([
        400,
        "credentialId",
      ]);
      expect(ran.yes).toBe(true);
      expect(await byHandle(workspaceId, "sol")).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "creating an agent on the primary key's model is refused once it was the provider's last key",
    async () => {
      const { workspaceId, primary, revoke, create } = await team();
      const id = await primary("openai");
      const ran = revokedFirst(() => revoke(id));
      expect(await refusal(create("sol", { model: "gpt-6.2-sol" }))).toEqual([400, "model"]);
      expect(ran.yes).toBe(true);
      expect(await byHandle(workspaceId, "sol")).toEqual([]);
      // With no model asked, the default is the provider's that still answers.
      const again = await primary("openai");
      revokedFirst(() => revoke(again));
      expect((await create("luna")).model).toBe("claude-haiku-5-5");
    },
    SERVER_TEST_MS,
  );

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
  /** The agent on Claude Code, its model for the API left saved, as a switch to a runner leaves it. */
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

      // The OpenAI key goes right before the switch writes: the installation's Anthropic key answers now.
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
        // Nothing answers yet: a new agent starts on the model it always starts on.
        expect((await create("bea")).model).toBe("claude-haiku-5-5");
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
  /**
   * Development: the test model answers whoever no live key pays for. Lia, on Codex with `gpt-6-luna` saved for the
   * API, pays with the primary OpenAI key, revoked after the test model was checked and before the keys are held.
   */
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

      // The same on an edit that moves an existing agent to a key.
      const other = await key("openai");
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
