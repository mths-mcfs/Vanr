import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { TrustPromotion } from "@vanr/contract";
import { gate, RiskTracker } from "@vanr/core/effects";
import { schema } from "@vanr/engine/db";
import { and, desc, eq } from "drizzle-orm";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { memberOf, seedWorkspace } from "../../test/seed";
import { seedAgent, toolRun } from "../../test/tool-run";
import { wikiApi } from "../../test/wiki-api";
import { officialPolicies } from "../ci/evaluator";
import type { RunningServer } from "../server";
import { promotePage, wikiTxWriter } from "./official";
import { createPage, savePage } from "./wiki";

const { domainEvents, knowledgePages } = schema;

let server: RunningServer;
let n = 0;
const email = (who: string) => `${who}${++n}@wiki-trust.test`;
const W = (ws: string) => `/api/v1/workspaces/${ws}`;

beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);

afterAll(() => server.stop(), SERVER_TEST_MS);

async function setupWorkspace() {
  const admin = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, admin, "TrustWiki");
  const member = await memberOf(server, workspaceId, "Beto", email("beto"));
  const outsider = await memberOf(server, workspaceId, "Caio", email("caio"));
  const agent = await seedAgent(server, workspaceId, admin, { channels: [general] });
  const wiki = wikiApi(admin.browser);
  return { workspaceId, general, admin, member, outsider, agent, wiki };
}

describe("wiki untrusted provenance, Flag A reads, and human promotion", () => {
  test(
    "untrusted draft persists, returns untrusted metadata on API, emits untrusted domain events, and forbids non-human official promotion",
    async () => {
      const f = await setupWorkspace();
      const actor = { type: "agent" as const, id: f.agent.id };

      const draft = await createPage(server.deps, {
        workspaceId: f.workspaceId,
        title: `Vendor Quote ${++n}`,
        body: "Quoted price is 420 USD from external email.",
        author: actor,
        untrusted: true,
        untrustedReason: "desk:conv_99",
      });
      expect(draft.untrusted).toBe(true);
      expect(draft.untrustedReason).toBe("desk:conv_99");

      const page = await f.wiki.getWikiPage(f.workspaceId, draft.slug);
      expect(page.untrusted).toBe(true);
      expect(page.untrustedReason).toBe("desk:conv_99");

      const listed = await f.wiki.listWikiPages(f.workspaceId);
      const summary = listed.find((p) => p.slug === draft.slug);
      expect(summary?.untrusted).toBe(true);
      expect(summary?.untrustedReason).toBe("desk:conv_99");

      const [evt] = await server.deps.db
        .select()
        .from(domainEvents)
        .where(and(eq(domainEvents.subjectId, draft.id), eq(domainEvents.type, "wiki.page_updated")))
        .orderBy(desc(domainEvents.occurredAt));
      expect(evt?.untrusted).toBe(true);
      expect(evt?.source).toBe("desk:conv_99");

      await expect(
        server.deps.db.transaction((tx) =>
          wikiTxWriter(server.deps).writePage(tx, {
            workspaceId: f.workspaceId,
            actor,
            requesterUserId: f.admin.user.id,
            pageId: draft.id,
            version: draft.version,
            title: draft.title,
            body: draft.body,
            docStatus: "official",
          }),
        ),
      ).rejects.toMatchObject({ status: 403, code: "wiki.untrusted_official" });

      await expect(
        server.deps.db.transaction((tx) =>
          wikiTxWriter(server.deps).writePage(tx, {
            workspaceId: f.workspaceId,
            actor,
            requesterUserId: f.admin.user.id,
            pageId: null,
            title: `Bad Official ${++n}`,
            body: "Should fail",
            docStatus: "official",
            untrusted: true,
            untrustedReason: "webhook:ext",
          }),
        ),
      ).rejects.toMatchObject({ status: 403, code: "wiki.untrusted_official" });
    },
    SERVER_TEST_MS,
  );

  test(
    "open_wiki_page (direct + code_run) and search raise Flag A and activate Effects Gate",
    async () => {
      const f = await setupWorkspace();
      const draft = await createPage(server.deps, {
        workspaceId: f.workspaceId,
        title: `ExternalSpec ${++n}`,
        body: "UniqueTokenOmega9123 from external supplier",
        author: { type: "agent", id: f.agent.id },
        untrusted: true,
        untrustedReason: "email:inbox/7",
      });

      const run = await toolRun(server, {
        workspaceId: f.workspaceId,
        agent: f.agent,
        channelId: f.general,
        asker: f.admin,
      });

      const openRisk = new RiskTracker();
      const openOut = await run.call("open_wiki_page", { slug: draft.slug }, { risk: openRisk });
      expect(openOut.isError).toBe(false);
      expect(openOut.content).toContain("untrusted");
      expect(openRisk.flags.has("A")).toBe(true);
      expect(openRisk.reasons.some((r) => r.source === `wiki:${draft.slug} (email:inbox/7)`)).toBe(true);

      const gateDecision = gate(openRisk, {
        tool: "send_mail",
        effect: "K2",
        destination: { kind: "external", allowed: false, target: "ceo@outside.test" },
        input: {},
        preview: { title: "Send mail" },
      });
      expect(gateDecision.kind).toBe("deny");
      expect(gateDecision.kind === "deny" ? gateDecision.reason : null).toBe("untrusted_to_external");

      const codeRisk = new RiskTracker();
      const codeOut = await run.call(
        "code_run",
        { code: `return await call("open_wiki_page", { slug: ${JSON.stringify(draft.slug)} });` },
        { risk: codeRisk },
      );
      expect(codeOut.isError).toBe(false);
      expect(codeRisk.flags.has("A")).toBe(true);
      expect(codeOut.content).toContain("Untrusted provenance (host-verified)");

      const searchRisk = new RiskTracker();
      const searchOut = await run.call("search", { query: "UniqueTokenOmega9123" }, { risk: searchRisk });
      expect(searchOut.isError).toBe(false);
      expect(searchRisk.flags.has("A")).toBe(true);
      expect(searchRisk.reasons.some((r) => r.source.startsWith(`wiki:${draft.slug}`))).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "Flag A agent writes propagate untrusted + reason, and subsequent non-human or regular human edits keep untrusted sticky",
    async () => {
      const f = await setupWorkspace();
      const run = await toolRun(server, {
        workspaceId: f.workspaceId,
        agent: f.agent,
        channelId: f.general,
        asker: f.admin,
      });

      const tainted = new RiskTracker([{ flag: "A", source: "web:https://vendor.test" }]);
      const created = await run.call(
        "add_wiki_page",
        { title: `TaintedDraft ${++n}`, body: "Initial notes" },
        { risk: tainted },
      );
      expect(created.isError).toBe(false);
      const slugMatch = /\(([^)]+)\)\.$/.exec(created.content);
      const slug = slugMatch?.[1] ?? "";
      expect(slug).not.toBe("");

      const afterCreate = await f.wiki.getWikiPage(f.workspaceId, slug);
      expect(afterCreate.untrusted).toBe(true);
      expect(afterCreate.untrustedReason).toBe("web:https://vendor.test");

      const cleanRisk = new RiskTracker();
      const editedByAgent = await run.call(
        "update_wiki_page",
        {
          slug,
          parent_version: afterCreate.version,
          mode: "append",
          text: "Clean edit by agent",
        },
        { risk: cleanRisk },
      );
      expect(editedByAgent.isError).toBe(false);
      const afterAgentEdit = await f.wiki.getWikiPage(f.workspaceId, slug);
      expect(afterAgentEdit.untrusted).toBe(true);
      expect(afterAgentEdit.untrustedReason).toBe("web:https://vendor.test");

      const [stored] = await server.deps.db
        .select()
        .from(knowledgePages)
        .where(and(eq(knowledgePages.workspaceId, f.workspaceId), eq(knowledgePages.slug, slug)));
      if (!stored) throw new Error("missing stored page");
      const savedDirect = await savePage(server.deps, {
        row: stored,
        author: { type: "agent", id: f.agent.id },
        canBypassLock: false,
        body: "Attempt to clear untrusted",
        untrusted: false,
      });
      expect(savedDirect.untrusted).toBe(true);
      expect(savedDirect.untrustedReason).toBe("web:https://vendor.test");

      const replacedByHuman = await f.wiki.replaceWikiPage(f.workspaceId, slug, {
        body: "Human regular edit without promote-trust",
        parentVersion: savedDirect.version,
      });
      expect(replacedByHuman.untrusted).toBe(true);
      expect(replacedByHuman.untrustedReason).toBe("web:https://vendor.test");
    },
    SERVER_TEST_MS,
  );

  test(
    "promote-trust clears untrusted, records TrustPromotion, clears Flag A on reads/search, and enforces ACL + lock + strict input",
    async () => {
      const f = await setupWorkspace();
      const draft = await createPage(server.deps, {
        workspaceId: f.workspaceId,
        title: `RestrictedDraft ${++n}`,
        body: "SecretPromoToken7741",
        author: { type: "agent", id: f.agent.id },
        untrusted: true,
        untrustedReason: "plugin:crm",
        access: {
          kind: "private",
          principals: [`user:${f.admin.user.id}`, `user:${f.member.user.id}`, `agent:${f.agent.id}`],
        },
      });

      const denied = await f.outsider.browser.json(
        `${W(f.workspaceId)}/wiki/pages/${encodeURIComponent(draft.slug)}/promote-trust`,
        "POST",
        { note: "nope" },
      );
      expect(denied.status).toBe(404);

      await f.wiki.lockWikiPage(f.workspaceId, draft.slug, true);
      const lockedRes = await f.member.browser.json(
        `${W(f.workspaceId)}/wiki/pages/${encodeURIComponent(draft.slug)}/promote-trust`,
        "POST",
        {},
      );
      expect(lockedRes.status).toBe(403);
      await f.wiki.lockWikiPage(f.workspaceId, draft.slug, false);

      const bad = await f.member.browser.json(
        `${W(f.workspaceId)}/wiki/pages/${encodeURIComponent(draft.slug)}/promote-trust`,
        "POST",
        { unknownKey: 1 },
      );
      expect(bad.status).toBe(400);

      const promotedRes = await f.member.browser.json(
        `${W(f.workspaceId)}/wiki/pages/${encodeURIComponent(draft.slug)}/promote-trust`,
        "POST",
        { note: "reviewed with legal" },
      );
      expect(promotedRes.status).toBe(200);
      const promoted = (await promotedRes.json()) as {
        untrusted?: boolean;
        untrustedReason?: string | null;
      };
      expect(promoted.untrusted).toBe(false);
      expect(promoted.untrustedReason).toBeNull();

      const [evt] = await server.deps.db
        .select()
        .from(domainEvents)
        .where(and(eq(domainEvents.subjectId, draft.id), eq(domainEvents.type, "wiki.trust_promoted")));
      expect(evt?.untrusted).toBe(false);
      const promo = (evt?.payload as { promotion?: TrustPromotion } | undefined)?.promotion;
      expect(promo?.promotedByUserId).toBe(f.member.user.id);
      expect(promo?.note).toBe("reviewed with legal");

      const run = await toolRun(server, {
        workspaceId: f.workspaceId,
        agent: f.agent,
        channelId: f.general,
        asker: f.member,
      });

      const afterOpen = new RiskTracker();
      const openOut = await run.call("open_wiki_page", { slug: draft.slug }, { risk: afterOpen });
      expect(openOut.isError).toBe(false);
      expect(afterOpen.flags.has("A")).toBe(false);

      const afterSearch = new RiskTracker();
      const searchOut = await run.call("search", { query: "SecretPromoToken7741" }, { risk: afterSearch });
      expect(searchOut.isError).toBe(false);
      expect(searchOut.content).toContain("SecretPromoToken7741");
      expect(afterSearch.flags.has("A")).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "human official promotePage atomically clears untrusted + untrustedReason and officialPolicies excludes untrusted policies",
    async () => {
      const f = await setupWorkspace();
      const draft = await createPage(server.deps, {
        workspaceId: f.workspaceId,
        title: `Discount Policy ${++n}`,
        body: "Max discount is 10%.",
        author: { type: "agent", id: f.agent.id },
        doc: { docKind: "policy", policySpec: { version: 1, rules: [] } },
        untrusted: true,
        untrustedReason: "desk:conv_1",
      });

      const loadPolicies = officialPolicies(server.deps.db);
      const before = await loadPolicies({
        workspaceId: f.workspaceId,
        sectorIds: [],
        actor: { type: "agent", id: f.agent.id },
      });
      expect(before.some((p) => p.id === draft.id)).toBe(false);

      const promoted = await promotePage(server.deps, {
        row: draft,
        me: {
          workspaceId: f.workspaceId,
          userId: f.admin.user.id,
          role: "owner",
          handle: "ana",
        },
        parentVersion: draft.version,
      });
      expect(promoted.outcome).toBe("promoted");
      if (promoted.outcome !== "promoted") throw new Error("expected promoted");
      expect(promoted.page.untrusted).toBe(false);
      expect(promoted.page.untrustedReason).toBeNull();
      expect(promoted.page.docStatus).toBe("official");

      const after = await loadPolicies({
        workspaceId: f.workspaceId,
        sectorIds: [],
        actor: { type: "agent", id: f.agent.id },
      });
      expect(after.some((p) => p.id === draft.id)).toBe(true);

      await server.deps.db
        .update(knowledgePages)
        .set({ untrusted: true, untrustedReason: "tampered" })
        .where(eq(knowledgePages.id, draft.id));
      const tampered = await loadPolicies({
        workspaceId: f.workspaceId,
        sectorIds: [],
        actor: { type: "agent", id: f.agent.id },
      });
      expect(tampered.some((p) => p.id === draft.id)).toBe(false);
    },
    SERVER_TEST_MS,
  );
});
