// Raw HTTP calls and the rows the route tests stand on. `seedAgent` is a minimal fixture: it writes the agent's
// columns and its channel memberships only, not what the agents route also creates (`createdBy`, the first
// instructions version, the `*` grant), so a test that needs those sets them itself. Everything else goes through
// the real routes.
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import type { AgentRow } from "../src/agents";
import type { RunningServer } from "../src/server";
import type { Person } from "./seed";

export interface Called {
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: in tests the body is checked by the assertions
  body: any;
}

/** A JSON request as the person's browser (session cookie and origin); the body parsed when there is one. */
export async function call(who: Person, method: string, path: string, payload?: unknown): Promise<Called> {
  const res = await who.browser.json(path, method, payload);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

/**
 * PUT an agent's setting on a mailbox (`…/agents/:id/mail/:accountId`) or a database (`…/databases/:id`) over
 * the one saved now: its version is read first, as the web does.
 */
export async function putSetting(who: Person, path: string, payload: object): Promise<Called> {
  const at = /^(.*\/agents\/[^/]+\/(mail|databases))\/([^/]+)$/.exec(path);
  if (!at?.[1]) throw new Error(`not a setting path: ${path}`);
  const list = (await call(who, "GET", at[1])).body;
  const items: { accountId?: string; connectionId?: string; version: string }[] =
    (at[2] === "mail" ? list?.mailboxes : list?.databases) ?? [];
  const saved = items.find((each) => (each.accountId ?? each.connectionId) === at[3]);
  return call(who, "PUT", path, { ...payload, version: saved?.version ?? null });
}

/** PATCH a mailbox's (`…/mail/accounts/:id`) or a database's (`…/databases/:id`) rules with their version read first. */
export async function patchRules(who: Person, path: string, payload: object): Promise<Called> {
  const at = /^(.*\/(mail\/accounts|databases))\/([^/]+)$/.exec(path);
  if (!at?.[1]) throw new Error(`not a rules path: ${path}`);
  const list = (await call(who, "GET", at[1])).body;
  const items: { id: string; rulesVersion: string }[] =
    (at[2] === "databases" ? list?.connections : list?.accounts) ?? [];
  const rulesVersion = items.find((each) => each.id === at[3])?.rulesVersion;
  return call(who, "PATCH", path, { ...payload, rulesVersion });
}

/** PUT an agent's whole list of scopes (`…/agents/:id/scopes`) over the version read first. */
export async function putScopes(who: Person, path: string, scopes: unknown): Promise<Called> {
  const { version } = (await call(who, "GET", path)).body ?? {};
  return call(who, "PUT", path, { scopes, version });
}

/** The workspace's path prefix. */
export const ws = (workspaceId: string) => `/api/v1/workspaces/${workspaceId}`;

/** An agent of the workspace, owned by `owner`, in the channels given (as a member the agent answers in). */
export async function seedAgent(
  server: RunningServer,
  workspaceId: string,
  owner: Person,
  handle: string,
  channelIds: string[] = [],
): Promise<AgentRow> {
  const { db } = server.deps;
  const [row] = await db
    .insert(schema.agents)
    .values({
      id: newId("agt"),
      workspaceId,
      name: handle[0]?.toUpperCase() + handle.slice(1),
      handle,
      role: "support",
      instructions: "",
      model: "claude-haiku-5-5",
      ownerUserId: owner.user.id,
      appearance: { color: "blue", eyes: "dot", adornment: "none" },
    })
    .returning();
  if (!row) throw new Error("no agent");
  for (const channelId of channelIds) await addToChannel(server, channelId, { type: "agent", id: row.id });
  return row;
}

/** Puts a person or an agent in a channel. */
export async function addToChannel(
  server: RunningServer,
  channelId: string,
  who: { type: "person" | "agent"; id: string },
) {
  await server.deps.db
    .insert(schema.channelMemberships)
    .values({ channelId, memberType: who.type, memberId: who.id })
    .onConflictDoNothing();
}
