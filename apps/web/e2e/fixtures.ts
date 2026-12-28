import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type APIRequestContext, test as base, expect, request } from "@playwright/test";
import { type Catalog, formatMessage, type ParamNames } from "../src/i18n/format.ts";
import type { Locale } from "../src/i18n/locales.ts";
import accountEn from "../src/messages/account/en.ts";
import accountPt from "../src/messages/account/pt-BR.ts";
import agentsEn from "../src/messages/agents/en.ts";
import agentsPt from "../src/messages/agents/pt-BR.ts";
import chatEn from "../src/messages/chat/en.ts";
import chatPt from "../src/messages/chat/pt-BR.ts";
import commonEn from "../src/messages/common/en.ts";
import commonPt from "../src/messages/common/pt-BR.ts";
import controlEn from "../src/messages/control/en.ts";
import controlPt from "../src/messages/control/pt-BR.ts";
import debatesEn from "../src/messages/debates/en.ts";
import debatesPt from "../src/messages/debates/pt-BR.ts";
import decisionsEn from "../src/messages/decisions/en.ts";
import decisionsPt from "../src/messages/decisions/pt-BR.ts";
import deskEn from "../src/messages/desk/en.ts";
import deskPt from "../src/messages/desk/pt-BR.ts";
import errorsEn from "../src/messages/errors/en.ts";
import errorsPt from "../src/messages/errors/pt-BR.ts";
import filesEn from "../src/messages/files/en.ts";
import filesPt from "../src/messages/files/pt-BR.ts";
import inboxEn from "../src/messages/inbox/en.ts";
import inboxPt from "../src/messages/inbox/pt-BR.ts";
import processesEn from "../src/messages/processes/en.ts";
import processesPt from "../src/messages/processes/pt-BR.ts";
import sectorsEn from "../src/messages/sectors/en.ts";
import sectorsPt from "../src/messages/sectors/pt-BR.ts";
import settingsEn from "../src/messages/settings/en.ts";
import settingsPt from "../src/messages/settings/pt-BR.ts";
import shellEn from "../src/messages/shell/en.ts";
import shellPt from "../src/messages/shell/pt-BR.ts";
import wikiEn from "../src/messages/wiki/en.ts";
import wikiPt from "../src/messages/wiki/pt-BR.ts";
import workEn from "../src/messages/work/en.ts";
import workPt from "../src/messages/work/pt-BR.ts";
import { type Bucket, startBucket } from "./bucket.ts";
import { type RunningServer, startServer } from "./server.ts";

export { expect };

const CATALOGS = {
  en: {
    account: accountEn,
    agents: agentsEn,
    chat: chatEn,
    common: commonEn,
    control: controlEn,
    debates: debatesEn,
    decisions: decisionsEn,
    desk: deskEn,
    errors: errorsEn,
    files: filesEn,
    shell: shellEn,
    settings: settingsEn,
    inbox: inboxEn,
    processes: processesEn,
    sectors: sectorsEn,
    wiki: wikiEn,
    work: workEn,
  },
  "pt-BR": {
    account: accountPt,
    agents: agentsPt,
    chat: chatPt,
    common: commonPt,
    control: controlPt,
    debates: debatesPt,
    decisions: decisionsPt,
    desk: deskPt,
    errors: errorsPt,
    files: filesPt,
    shell: shellPt,
    settings: settingsPt,
    inbox: inboxPt,
    processes: processesPt,
    sectors: sectorsPt,
    wiki: wikiPt,
    work: workPt,
  },
} as const;
type Catalogs = (typeof CATALOGS)["en"];
export type Namespace = keyof Catalogs;

export type Text = <N extends Namespace, K extends keyof Catalogs[N] & string>(
  namespace: N,
  key: K,
  ...params: [ParamNames<Catalogs[N][K]>] extends [never]
    ? []
    : [params: Record<ParamNames<Catalogs[N][K]>, string | number>]
) => string;

function webLocale(browserLocale: string | undefined): Locale {
  return browserLocale?.toLowerCase().startsWith("pt") ? "pt-BR" : "en";
}

export interface SeededUser {
  readonly name: string;
  readonly email: string;
  readonly password: string;
}
export type SeededMember = SeededUser & {
  readonly workspace: { readonly id: string; readonly name: string };
};

export type Role = "member" | "admin" | "owner";

export interface SeedOptions {
  workspace?: string;
  joins?: { by: SeededMember; role?: Role };
}

export interface Invitation {
  /** The token at the end of the invitation link. */
  readonly token: string;
  readonly url: string;
}

/** Signed-in storage states of one worker, by email. */
type States = Map<string, string>;

interface Fixtures {
  t: Text;
  seedUser: {
    (
      options: SeedOptions & ({ workspace: string } | { joins: SeedOptions["joins"] & {} }),
    ): Promise<SeededMember>;
    (options?: SeedOptions): Promise<SeededUser>;
  };
  signIn: (user: SeededUser) => Promise<void>;
  invite: (by: SeededMember, input: { email: string; role?: Role }) => Promise<Invitation>;
  apiAs: (user: SeededUser) => Promise<APIRequestContext>;
  bucket: Bucket;
}

interface WorkerFixtures {
  server: RunningServer;
  states: States;
}

let sequence = 0;
function uniqueId(workerIndex: number): string {
  sequence += 1;
  return `${workerIndex}${Date.now().toString(36)}${sequence}`;
}

/** An API client of the server, with the Origin header the sign-in service checks. */
function apiOf(server: RunningServer): Promise<APIRequestContext> {
  return request.newContext({ baseURL: server.url, extraHTTPHeaders: { origin: server.url } });
}

async function ok(response: Awaited<ReturnType<APIRequestContext["post"]>>, what: string): Promise<void> {
  if (!response.ok()) throw new Error(`${what}: HTTP ${response.status()} ${await response.text()}`);
}

/** The token at the end of an invitation link. */
const tokenOf = (url: string) => new URL(url).pathname.split("/").pop() ?? "";

/** Whether the session in a saved storage state is still one the server knows. */
async function sessionHolds(server: RunningServer, path: string): Promise<boolean> {
  const api = await request.newContext({ baseURL: server.url, storageState: path });
  try {
    const answer = await api.get("/api/auth/get-session");
    return answer.ok() && (await answer.json()) !== null;
  } finally {
    await api.dispose();
  }
}

/** Signs the person in through the API and saves the new session as a storage state. */
async function signInFresh(server: RunningServer, user: SeededUser): Promise<string> {
  const api = await apiOf(server);
  try {
    await ok(
      await api.post("/api/auth/sign-in/email", { data: { email: user.email, password: user.password } }),
      "sign-in",
    );
    const path = join(server.dir, `state-${encodeURIComponent(user.email)}.json`);
    await api.storageState({ path });
    return path;
  } finally {
    await api.dispose();
  }
}

/** A storage state with a session that still counts for this person: the saved one, or a fresh sign-in. */
async function sessionOf(server: RunningServer, states: States, user: SeededUser): Promise<string> {
  const saved = states.get(user.email);
  // A saved state is reused only while its session still counts: a sign-out revokes it.
  const path =
    saved !== undefined && (await sessionHolds(server, saved)) ? saved : await signInFresh(server, user);
  states.set(user.email, path);
  return path;
}

/** An API client signed in as the person. The caller disposes it. */
async function signedIn(server: RunningServer, states: States, user: SeededUser): Promise<APIRequestContext> {
  return request.newContext({
    baseURL: server.url,
    extraHTTPHeaders: { origin: server.url },
    storageState: await sessionOf(server, states, user),
  });
}

async function createInvitation(
  server: RunningServer,
  states: States,
  by: SeededMember,
  input: { email: string; role?: Role },
): Promise<Invitation> {
  const api = await signedIn(server, states, by);
  try {
    const answer = await api.post(`/api/v1/workspaces/${by.workspace.id}/invitations`, {
      data: { email: input.email, role: input.role ?? "member" },
    });
    await ok(answer, "create invitation");
    const { url } = (await answer.json()) as { url: string };
    return { url, token: tokenOf(url) };
  } finally {
    await api.dispose();
  }
}

export const test = base.extend<Fixtures, WorkerFixtures>({
  server: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads a fixture's dependencies from this pattern.
    async ({}, use, workerInfo) => {
      const webDist = process.env.VANR_E2E_WEB_DIST;
      if (webDist === undefined)
        throw new Error("VANR_E2E_WEB_DIST is not set: run through playwright.config.ts");
      const server = await startServer({
        webDist,
        logPath: join(
          workerInfo.project.outputDir,
          `server-${workerInfo.project.name}-${workerInfo.workerIndex}.log`,
        ),
      });
      await use(server);
      await server.stop();
    },
    { scope: "worker", timeout: 90_000 },
  ],

  states: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads a fixture's dependencies from this pattern.
    async ({}, use) => use(new Map()),
    { scope: "worker" },
  ],

  baseURL: async ({ server }, use) => use(server.url),

  t: async ({ locale }, use) => {
    const language = webLocale(locale);
    const text: Text = (namespace, key, ...params) => {
      const message = (CATALOGS[language][namespace] as Catalog)[key];
      if (message === undefined) throw new Error(`no message ${namespace}.${key} in ${language}`);
      return formatMessage(message, params[0], language);
    };
    await use(text);
  },

  seedUser: async ({ server, states }, use, testInfo) => {
    const seed = async (options: SeedOptions = {}) => {
      const id = uniqueId(testInfo.workerIndex);
      const user = { name: `Ada ${id}`, email: `ada-${id}@people.example`, password: `pass-${id}-word` };
      const api = await apiOf(server);
      try {
        await ok(await api.post("/api/auth/sign-up/email", { data: user }), "sign-up");
        let workspace: SeededMember["workspace"] | undefined;
        if (options.workspace !== undefined) {
          const created = await api.post("/api/v1/workspaces", {
            data: { name: options.workspace, timezone: "UTC" },
          });
          await ok(created, "create workspace");
          const body = (await created.json()) as { workspace: { id: string; name: string } };
          workspace = { id: body.workspace.id, name: body.workspace.name };
        }
        if (options.joins !== undefined) {
          const { by, role } = options.joins;
          const invitation = await createInvitation(server, states, by, {
            email: user.email,
            ...(role !== undefined && { role }),
          });
          await ok(await api.post(`/api/v1/invitations/${invitation.token}/accept`, { data: {} }), "accept");
          workspace = by.workspace;
        }
        // The sign-up already signed the person in: that session is the one signIn reuses.
        const path = join(server.dir, `state-${id}.json`);
        await api.storageState({ path });
        states.set(user.email, path);
        return workspace === undefined ? user : { ...user, workspace };
      } finally {
        await api.dispose();
      }
    };
    await use(seed as Fixtures["seedUser"]);
  },

  signIn: async ({ server, states, context }, use) => {
    await use(async (user) => {
      const path = await sessionOf(server, states, user);
      const state = JSON.parse(await readFile(path, "utf8")) as {
        cookies: Parameters<typeof context.addCookies>[0];
      };
      await context.addCookies(state.cookies);
    });
  },

  invite: async ({ server, states }, use) => {
    await use((by, input) => createInvitation(server, states, by, input));
  },

  apiAs: async ({ server, states }, use) => {
    const opened: APIRequestContext[] = [];
    await use(async (user) => {
      const api = await signedIn(server, states, user);
      opened.push(api);
      return api;
    });
    await Promise.all(opened.map((api) => api.dispose()));
  },

  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads a fixture's dependencies from this pattern.
  bucket: async ({}, use) => {
    const bucket = await startBucket();
    await use(bucket);
    await bucket.stop();
  },
});
