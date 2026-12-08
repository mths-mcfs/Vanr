// Which provider runs an agent: the agent's credential, else the workspace's primary one, else the
// platform key (ANTHROPIC_API_KEY), else the fake provider (dev and tests without a key). In production
// there is no fake provider (`config.model` is never `fake` there): no credential and no key, `no_credential`.
// A credential only runs its own provider's models: an agent on another one's model is `unsupported_provider`.
import { type CredentialProvider, PERMISSIONS } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { anthropicProvider } from "@vanr/engine/models/anthropic";
import { DEFAULT_MODEL, findModel, utilityModel } from "@vanr/engine/models/catalog";
import { fakeProvider } from "@vanr/engine/models/fake";
import { type PiProviderKind, piProvider } from "@vanr/engine/models/pi-provider";
import type { ModelProvider } from "@vanr/engine/models/types";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { AgentRow } from "./agents";
import type { AppDeps } from "./context";
import type { ProviderLookup } from "./runtime/runtime";

const { credentials, members, workspaces } = schema;

type Payer = Pick<AgentRow, "workspaceId" | "credentialId">;

/** The agent's credential, else the workspace's primary one; a revoked one comes back revoked. */
async function credentialOf(db: Db, payer: Payer) {
  let id = payer.credentialId;
  if (!id) {
    const [workspace] = await db
      .select({ id: workspaces.primaryCredentialId })
      .from(workspaces)
      .where(eq(workspaces.id, payer.workspaceId));
    id = workspace?.id ?? null;
  }
  if (!id) return undefined;
  const [credential] = await db
    .select()
    .from(credentials)
    .where(and(eq(credentials.id, id), eq(credentials.workspaceId, payer.workspaceId)));
  return credential;
}

/**
 * Who pays for the product's own calls about an agent, without its chat model: the workspace's primary credential.
 * With no primary one, the agent's own comes before the platform key.
 */
export async function utilityPayer(
  db: Db,
  { workspaceId, credentialId, harnessKind }: AgentRow,
): Promise<Payer & Pick<AgentRow, "harnessKind">> {
  const [workspace] = await db
    .select({ id: workspaces.primaryCredentialId })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  return { workspaceId, credentialId: workspace?.id ?? credentialId, harnessKind };
}

/** `baseUrls`: tests only, a local server in place of a provider's API. */
export function createProviderLookup(
  deps: Pick<AppDeps, "config" | "db" | "sealer">,
  opts: { forceFake?: boolean; baseUrls?: Partial<Record<PiProviderKind, string>> },
): ProviderLookup {
  const { config } = deps;
  const fake = fakeProvider({ chunkDelayMs: config.model.provider === "fake" ? config.model.delayMs : 0 });
  const platform = config.model.provider === "anthropic" ? anthropicProvider(config.model.apiKey) : null;
  // One client per credential; the key is part of the cache key so a rotation applies at once.
  const byCredential = new Map<string, ModelProvider>();

  return async (agent) => {
    if (opts.forceFake || (config.model.provider === "fake" && config.model.forced)) return fake;
    const runs = (kind: CredentialProvider) =>
      agent.model === undefined || findModel(agent.model)?.provider === kind;
    const cred = await credentialOf(deps.db, agent);
    // A revoked credential stops the run: falling back to the platform key would spend the installation's
    // money on a workspace that turned its own key off.
    if (cred?.revokedAt) return { error: "no_credential" };
    // A key named but gone (purged) stops it the same way.
    if (agent.credentialId && !cred) return { error: "no_credential" };
    if (cred) {
      if (!runs(cred.provider)) return { error: "unsupported_provider" };
      const cacheKey = `${cred.id}:${cred.secret}`;
      let provider = byCredential.get(cacheKey);
      if (!provider) {
        const key = deps.sealer.open(cred.secret);
        if (!key.trim()) return { error: "no_credential" };
        provider =
          cred.provider === "anthropic"
            ? anthropicProvider(key)
            : piProvider(cred.provider, key, { baseUrl: opts.baseUrls?.[cred.provider] });
        byCredential.set(cacheKey, provider);
      }
      return { ...provider, keySource: "workspace" };
    }
    if (platform) return runs("anthropic") ? platform : { error: "unsupported_provider" };
    if (config.model.provider === "fake") return fake;
    return { error: "no_credential" };
  };
}

export const platformKeyAvailable = (deps: AppDeps) => deps.config.model.provider === "anthropic";

export type TestModelCheck = Awaited<ReturnType<AppDeps["testModelFor"]>>;

/** The test model's checks that read the keys (dev's unforced test model): a later read of the keys decides again. */
const readsKeys = new WeakSet<TestModelCheck>();

/**
 * Who answers the agent's model: a provider, `any` when the test model does (it runs any model), null when nothing
 * does. Inside a transaction, `held` gives it and the test model's check, read before it opened.
 */
export async function answeringProvider(
  deps: AppDeps,
  payer: Payer,
  held?: { tx: Db; testModel: TestModelCheck },
): Promise<CredentialProvider | "any" | null> {
  const testModel = held?.testModel ?? (await deps.testModelFor(payer.workspaceId));
  const cred = await credentialOf(held?.tx ?? deps.db, payer);
  // The check came before the keys were held: where it read them, the key read here decides (the same rule).
  const answers = readsKeys.has(testModel)
    ? !cred || cred.revokedAt !== null
    : testModel({ credentialId: payer.credentialId, harnessKind: "model" });
  if (answers) return "any";
  if (cred) return cred.revokedAt ? null : cred.provider;
  return platformKeyAvailable(deps) ? "anthropic" : null;
}

/** Whose models the agent can run on its credential. Null when none answers, or the test model does (it runs any). */
export async function modelProviderOf(deps: AppDeps, payer: Payer): Promise<CredentialProvider | null> {
  const provider = await answeringProvider(deps, payer);
  return provider === "any" ? null : provider;
}

/**
 * Holds the workspace's keys still: the first statement of a transaction that checks an agent's key and model and
 * then writes the agent (`share`), or that revokes a key (`no key update`). The two modes conflict, so a revocation
 * lands wholly before the checks or wholly after the write: no agent is saved on a key that was just revoked, nor on
 * a model whose provider just lost its last key. Saves don't wait for one another.
 */
export async function holdWorkspaceKeys(tx: Db, workspaceId: string, mode: "share" | "no key update") {
  await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for(mode);
}

/** The person's memberships that let them set up agents or keys: a plain member doesn't learn which keys exist. */
const setsUpAgents = (userId: string) =>
  and(
    eq(members.userId, userId),
    inArray(members.role, [...PERMISSIONS.manage_agents, ...PERMISSIONS.manage_credentials]),
  );

/** The model a new agent starts on where the person sets agents up; empty when the workspaces differ. */
export async function defaultModelOf(db: Db, userId: string): Promise<string> {
  const rows = await db
    .selectDistinct({ provider: credentials.provider })
    .from(members)
    .innerJoin(workspaces, eq(workspaces.id, members.workspaceId))
    .leftJoin(credentials, eq(credentials.id, workspaces.primaryCredentialId))
    .where(setsUpAgents(userId));
  const [kind = "anthropic", ...others] = new Set(rows.map((r) => r.provider ?? "anthropic"));
  return others.length ? "" : utilityModel(kind, DEFAULT_MODEL);
}

/** Providers with a live credential in some workspace where the person sets agents up. */
export async function credentialProvidersOf(db: Db, userId: string): Promise<Set<CredentialProvider>> {
  const rows = await db
    .selectDistinct({ provider: credentials.provider })
    .from(credentials)
    .innerJoin(members, eq(members.workspaceId, credentials.workspaceId))
    .where(and(setsUpAgents(userId), isNull(credentials.revokedAt)));
  return new Set(rows.map((r) => r.provider));
}

/**
 * For the UI: for each agent of the workspace, whether the test model would answer now. Same rule as the
 * lookup above, in two queries for the whole workspace. An agent whose harness runs on a runner does not use the lookup.
 */
export async function testModelCheck(
  deps: AppDeps,
  workspaceId: string,
  forceFake: boolean,
): Promise<(agent: Pick<AgentRow, "credentialId" | "harnessKind">) => boolean> {
  const { config, db } = deps;
  const viaApi = (agent: Pick<AgentRow, "harnessKind">) => agent.harnessKind === "model";
  if (forceFake || (config.model.provider === "fake" && config.model.forced)) return viaApi;
  // With the platform key, or in production (no fake provider), nobody answers through the test model.
  if (config.model.provider !== "fake") return () => false;
  const [workspace] = await db
    .select({ id: workspaces.primaryCredentialId })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  const live = new Set(
    (
      await db
        .select({ id: credentials.id })
        .from(credentials)
        .where(and(eq(credentials.workspaceId, workspaceId), isNull(credentials.revokedAt)))
    ).map((r) => r.id),
  );
  const check = (agent: Pick<AgentRow, "credentialId" | "harnessKind">) => {
    const id = agent.credentialId ?? workspace?.id ?? null;
    return viaApi(agent) && !(id && live.has(id));
  };
  readsKeys.add(check);
  return check;
}
