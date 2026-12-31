import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { TrustPromotion } from "@vanr/contract";
import { gate, RiskTracker } from "@vanr/core/effects";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, desc, eq } from "drizzle-orm";
import { basesApi } from "../../test/bases-api";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { memberOf, seedWorkspace } from "../../test/seed";
import { seedAgent, toolRun } from "../../test/tool-run";
import { wikiApi } from "../../test/wiki-api";
import { openDm } from "../channels";
import { officialPolicies } from "../ci/evaluator";
import { CONTENT_UNDOERS } from "../content-undo";
import { promoteWikiPage } from "../runtime/coordinator/knowledge";
import type { RunningServer } from "../server";
import { promotePage, wikiTxWriter } from "./official";
import { promoteTrustInputSchema } from "./trust";
import { applyTemplate, createPage, createPageFromRoute, savePage } from "./wiki";

const { dbDatabases, domainEvents, knowledgePages, pageRevisions, searchChunks, sectors } = schema;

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
        { parentVersion: draft.version, note: "nope" },
      );
      expect(denied.status).toBe(404);

      await f.wiki.lockWikiPage(f.workspaceId, draft.slug, true);
      const lockedRes = await f.member.browser.json(
        `${W(f.workspaceId)}/wiki/pages/${encodeURIComponent(draft.slug)}/promote-trust`,
        "POST",
        { parentVersion: draft.version },
      );
      expect(lockedRes.status).toBe(403);
      await f.wiki.lockWikiPage(f.workspaceId, draft.slug, false);

      const bad = await f.member.browser.json(
        `${W(f.workspaceId)}/wiki/pages/${encodeURIComponent(draft.slug)}/promote-trust`,
        "POST",
        { parentVersion: draft.version, unknownKey: 1 },
      );
      expect(bad.status).toBe(400);

      const missingVersion = await f.member.browser.json(
        `${W(f.workspaceId)}/wiki/pages/${encodeURIComponent(draft.slug)}/promote-trust`,
        "POST",
        { note: "missing" },
      );
      expect(missingVersion.status).toBe(400);

      const staleRes = await f.member.browser.json(
        `${W(f.workspaceId)}/wiki/pages/${encodeURIComponent(draft.slug)}/promote-trust`,
        "POST",
        { parentVersion: draft.version + 99 },
      );
      expect(staleRes.status).toBe(409);

      const promotedRes = await f.member.browser.json(
        `${W(f.workspaceId)}/wiki/pages/${encodeURIComponent(draft.slug)}/promote-trust`,
        "POST",
        { parentVersion: draft.version, note: "reviewed with legal" },
      );
      expect(promotedRes.status).toBe(200);
      const promoted = (await promotedRes.json()) as {
        version: number;
        untrusted?: boolean;
        untrustedReason?: string | null;
      };
      expect(promoted.untrusted).toBe(false);
      expect(promoted.untrustedReason).toBeNull();
      expect(promoted.version).toBe(draft.version + 1);

      const retryStale = await f.member.browser.json(
        `${W(f.workspaceId)}/wiki/pages/${encodeURIComponent(draft.slug)}/promote-trust`,
        "POST",
        { parentVersion: draft.version },
      );
      expect(retryStale.status).toBe(409);

      const [rev] = await server.deps.db
        .select()
        .from(pageRevisions)
        .where(and(eq(pageRevisions.pageId, draft.id), eq(pageRevisions.version, promoted.version)));
      expect(rev?.note).toBe("trust promoted: reviewed with legal");

      await expect(
        CONTENT_UNDOERS.wiki_written.undo(
          server.deps,
          {
            id: newId("act"),
            workspaceId: f.workspaceId,
            agentId: f.agent.id,
            runId: null,
            messageId: null,
            requesterUserId: f.member.user.id,
            kind: "wiki_written",
            target: { type: "wiki", id: draft.id, slug: draft.slug, title: draft.title },
            params: {},
            createdAt: server.deps.now(),
            revertibleUntil: null,
            revertedAt: null,
            reverterUserId: null,
          },
          f.member.user.id,
        ),
      ).rejects.toMatchObject({ status: 409, code: "action.changed_since" });

      await expect(
        CONTENT_UNDOERS.wiki_updated.undo(
          server.deps,
          {
            id: newId("act"),
            workspaceId: f.workspaceId,
            agentId: f.agent.id,
            runId: null,
            messageId: null,
            requesterUserId: f.member.user.id,
            kind: "wiki_updated",
            target: { type: "wiki", id: draft.id, slug: draft.slug, title: draft.title },
            params: { fromVersion: 0, toVersion: draft.version },
            createdAt: server.deps.now(),
            revertibleUntil: null,
            revertedAt: null,
            reverterUserId: null,
          },
          f.member.user.id,
        ),
      ).rejects.toMatchObject({ status: 409, code: "action.changed_since" });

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

  test(
    "link_to_wiki, update_wiki_page, propose_wiki_edit, template inheritance, and untrustedReason redaction protect provenance",
    async () => {
      const f = await setupWorkspace();
      const actor = { type: "agent" as const, id: f.agent.id };

      const trustedSrc = await createPage(server.deps, {
        workspaceId: f.workspaceId,
        title: `TrustedHost ${++n}`,
        body: "Clean doc",
        author: { type: "person", id: f.admin.user.id },
      });
      const untrustedTarget = await createPage(server.deps, {
        workspaceId: f.workspaceId,
        title: `UntrustedTarget ${++n}`,
        body: "Untrusted target body",
        author: actor,
        untrusted: true,
        untrustedReason: null,
      });
      const [nullReasonEvt] = await server.deps.db
        .select()
        .from(domainEvents)
        .where(
          and(eq(domainEvents.subjectId, untrustedTarget.id), eq(domainEvents.type, "wiki.page_updated")),
        )
        .orderBy(desc(domainEvents.occurredAt));
      expect(nullReasonEvt?.source).toBe(`wiki:${untrustedTarget.slug}`);

      const run = await toolRun(server, {
        workspaceId: f.workspaceId,
        agent: f.agent,
        channelId: f.general,
        asker: f.admin,
      });

      const linkRisk = new RiskTracker();
      const linkOut = await run.call(
        "link_to_wiki",
        { from: trustedSrc.slug, to: untrustedTarget.slug },
        { risk: linkRisk },
      );
      expect(linkOut.isError).toBe(false);
      expect(linkRisk.flags.has("A")).toBe(true);
      const linkedPage = await f.wiki.getWikiPage(f.workspaceId, trustedSrc.slug);
      expect(linkedPage.untrusted).toBe(true);

      const updRisk = new RiskTracker();
      const updOut = await run.call(
        "update_wiki_page",
        { slug: untrustedTarget.slug, parent_version: untrustedTarget.version, mode: "append", text: "More" },
        { risk: updRisk },
      );
      expect(updOut.isError).toBe(false);
      expect(updRisk.flags.has("A")).toBe(true);

      const propRisk = new RiskTracker();
      const propOut = await run.call(
        "propose_wiki_edit",
        {
          slug: untrustedTarget.slug,
          parent_version: untrustedTarget.version + 1,
          edits: [{ old_str: "Untrusted target body", new_str: "Revised body" }],
        },
        { risk: propRisk },
      );
      expect(propOut.isError).toBe(false);
      expect(propRisk.flags.has("A")).toBe(true);

      const tmpl = await createPage(server.deps, {
        workspaceId: f.workspaceId,
        title: `UntrustedTemplate ${++n}`,
        body: "Template content",
        author: actor,
        isTemplate: true,
        untrusted: true,
        untrustedReason: "email:vendor/1",
      });
      const adminMember = {
        workspaceId: f.workspaceId,
        userId: f.admin.user.id,
        role: "owner" as const,
        handle: "ana",
      };
      const fromTmpl = await createPageFromRoute(
        server.deps,
        adminMember,
        {
          title: `FromTmpl ${++n}`,
          doc: {},
          fromTemplateId: tmpl.id,
        },
        async () => {},
      );
      expect(fromTmpl.untrusted).toBe(true);
      expect(fromTmpl.untrustedReason).toBe("email:vendor/1");

      const emptyTarget = await createPage(server.deps, {
        workspaceId: f.workspaceId,
        title: `EmptyTarget ${++n}`,
        body: "",
        author: { type: "person", id: f.admin.user.id },
      });
      const applied = await applyTemplate(server.deps, emptyTarget, adminMember, { templateId: tmpl.id });
      expect(applied.untrusted).toBe(true);
      expect(applied.untrustedReason).toBe("email:vendor/1");

      const secretPage = await createPage(server.deps, {
        workspaceId: f.workspaceId,
        title: `PrivateRef ${++n}`,
        body: "Restricted wiki body",
        author: { type: "person", id: f.admin.user.id },
        access: { kind: "private", principals: [`user:${f.admin.user.id}`] },
      });
      const secId = newId("sec");
      await server.deps.db
        .insert(sectors)
        .values({ id: secId, workspaceId: f.workspaceId, name: "SecRef", slug: `secref-${++n}` });
      const bApi = basesApi(f.admin.browser);
      const secBase = await bApi.create(f.workspaceId, { title: `SecBase-${++n}` });
      await server.deps.db.update(dbDatabases).set({ sectorId: secId }).where(eq(dbDatabases.id, secBase.id));

      const rawReason = `wiki:${secretPage.slug}; base:${secBase.id}; email:inbox/9`;
      const sharedPage = await createPage(server.deps, {
        workspaceId: f.workspaceId,
        title: `SharedLeakProbe ${++n}`,
        body: "UniqueLeakProbeBody551",
        author: actor,
        untrusted: true,
        untrustedReason: rawReason,
      });

      const outsiderWiki = wikiApi(f.outsider.browser);
      const outPage = await outsiderWiki.getWikiPage(f.workspaceId, sharedPage.slug);
      expect(outPage.untrustedReason).toBe("restricted wiki page; restricted base; email:inbox/9");
      const outList = await outsiderWiki.listWikiPages(f.workspaceId);
      expect(outList.find((p) => p.slug === sharedPage.slug)?.untrustedReason).toBe(
        "restricted wiki page; restricted base; email:inbox/9",
      );
      const outSearchRes = await f.outsider.browser.json(
        `${W(f.workspaceId)}/wiki/search?q=UniqueLeakProbeBody551`,
        "GET",
      );
      expect(outSearchRes.status).toBe(200);
      const outSearch = (await outSearchRes.json()) as {
        pages: { slug: string; untrustedReason?: string | null }[];
      };
      expect(outSearch.pages.find((p) => p.slug === sharedPage.slug)?.untrustedReason).toBe(
        "restricted wiki page; restricted base; email:inbox/9",
      );

      const adminPage = await f.wiki.getWikiPage(f.workspaceId, sharedPage.slug);
      expect(adminPage.untrustedReason).toBe(rawReason);

      const outsiderRun = await toolRun(server, {
        workspaceId: f.workspaceId,
        agent: f.agent,
        channelId: f.general,
        asker: f.outsider,
      });
      const outRisk = new RiskTracker();
      const outOpen = await outsiderRun.call("open_wiki_page", { slug: sharedPage.slug }, { risk: outRisk });
      expect(outOpen.isError).toBe(false);
      expect(outOpen.content).not.toContain(secretPage.slug);
      expect(outOpen.content).not.toContain(secBase.id);
      expect(outOpen.content).toContain("restricted wiki page");
      expect(outOpen.content).toContain("restricted base");
      expect(outOpen.content).toContain("email:inbox/9");
      expect(
        outRisk.reasons.some(
          (r) =>
            r.source === `wiki:${sharedPage.slug} (restricted wiki page; restricted base; email:inbox/9)`,
        ),
      ).toBe(true);

      const [chunk] = await server.deps.db
        .select()
        .from(searchChunks)
        .where(and(eq(searchChunks.sourceKind, "wiki"), eq(searchChunks.sourceId, sharedPage.id)));
      expect(chunk?.untrusted).toBe(`wiki:${sharedPage.slug}`);
    },
    SERVER_TEST_MS,
  );

  test(
    "officialPolicies keeps pinned official revision when diverged draft tip turns untrusted",
    async () => {
      const f = await setupWorkspace();
      const draft = await createPage(server.deps, {
        workspaceId: f.workspaceId,
        title: `DivergedPolicy ${++n}`,
        body: "Pinned official max discount 10%.",
        author: { type: "person", id: f.admin.user.id },
        doc: { docKind: "policy", policySpec: { version: 1, rules: [] } },
      });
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

      const diverged = await savePage(server.deps, {
        row: promoted.page,
        author: { type: "person", id: f.admin.user.id },
        canBypassLock: true,
        body: "Untrusted draft edit max discount 90%.",
        untrusted: true,
        untrustedReason: "email:spoof",
      });
      expect(diverged.docStatus).toBe("draft");
      expect(diverged.officialVersion).toBe(promoted.page.version);
      expect(diverged.untrusted).toBe(true);

      const loadPolicies = officialPolicies(server.deps.db);
      const active = await loadPolicies({
        workspaceId: f.workspaceId,
        sectorIds: [],
        actor: { type: "agent", id: f.agent.id },
      });
      const found = active.find((p) => p.id === draft.id);
      expect(found?.body).toBe("Pinned official max discount 10%.");
    },
    SERVER_TEST_MS,
  );

  test(
    "update_wiki_page raises Flag A even when failing on propose-only or stale untrusted pages",
    async () => {
      const f = await setupWorkspace();
      const proposePage = await createPage(server.deps, {
        workspaceId: f.workspaceId,
        title: `ProposeUntrusted ${++n}`,
        body: "Original untrusted body",
        author: { type: "agent", id: f.agent.id },
        untrusted: true,
        untrustedReason: "desk:conv_propose",
      });
      await server.deps.db
        .update(knowledgePages)
        .set({ agentEdits: "propose" })
        .where(eq(knowledgePages.id, proposePage.id));

      const stalePage = await createPage(server.deps, {
        workspaceId: f.workspaceId,
        title: `StaleUntrusted ${++n}`,
        body: "Version one body",
        author: { type: "agent", id: f.agent.id },
        untrusted: true,
        untrustedReason: "desk:conv_stale",
      });
      await savePage(server.deps, {
        row: stalePage,
        author: { type: "person", id: f.admin.user.id },
        canBypassLock: true,
        body: "Version two body",
      });

      const run = await toolRun(server, {
        workspaceId: f.workspaceId,
        agent: f.agent,
        channelId: f.general,
        asker: f.admin,
      });

      const proposeRisk = new RiskTracker();
      const proposeOut = await run.call(
        "update_wiki_page",
        { slug: proposePage.slug, parent_version: proposePage.version, mode: "append", text: "X" },
        { risk: proposeRisk },
      );
      expect(proposeOut.isError).toBe(true);
      expect(proposeRisk.flags.has("A")).toBe(true);
      expect(proposeRisk.reasons.some((r) => r.source === `wiki:${proposePage.slug}`)).toBe(true);

      const staleRisk = new RiskTracker();
      const staleOut = await run.call(
        "update_wiki_page",
        { slug: stalePage.slug, parent_version: stalePage.version, mode: "replace", text: "Overwrite" },
        { risk: staleRisk },
      );
      expect(staleOut.isError).toBe(true);
      expect(staleRisk.flags.has("A")).toBe(true);
      expect(staleRisk.reasons.some((r) => r.source === `wiki:${stalePage.slug}`)).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "restoreWikiPageVersion preserves untrusted provenance, keeps trusted revisions trusted, and fails closed without events",
    async () => {
      const f = await setupWorkspace();
      const untrustedV1 = await createPage(server.deps, {
        workspaceId: f.workspaceId,
        title: `RestoreUntrusted ${++n}`,
        body: "v1 untrusted text",
        author: { type: "agent", id: f.agent.id },
        untrusted: true,
        untrustedReason: "email:restore-src",
      });
      const promoRes = await f.admin.browser.json(
        `${W(f.workspaceId)}/wiki/pages/${encodeURIComponent(untrustedV1.slug)}/promote-trust`,
        "POST",
        { parentVersion: untrustedV1.version },
      );
      expect(promoRes.status).toBe(200);
      const promoted = (await promoRes.json()) as { version: number; untrusted?: boolean };
      expect(promoted.untrusted).toBe(false);

      const restoredUntrusted = await f.wiki.restoreWikiPageVersion(
        f.workspaceId,
        untrustedV1.slug,
        1,
        promoted.version,
      );
      expect(restoredUntrusted.untrusted).toBe(true);
      expect(restoredUntrusted.untrustedReason).toBe("email:restore-src");

      const trustedV1 = await createPage(server.deps, {
        workspaceId: f.workspaceId,
        title: `RestoreTrusted ${++n}`,
        body: "v1 trusted text",
        author: { type: "person", id: f.admin.user.id },
      });
      const trustedV2 = await f.wiki.replaceWikiPage(f.workspaceId, trustedV1.slug, {
        body: "v2 trusted text",
        parentVersion: trustedV1.version,
      });
      const restoredTrusted = await f.wiki.restoreWikiPageVersion(
        f.workspaceId,
        trustedV1.slug,
        1,
        trustedV2.version,
      );
      expect(restoredTrusted.untrusted).toBe(false);

      const orphanV1 = await createPage(server.deps, {
        workspaceId: f.workspaceId,
        title: `RestoreOrphan ${++n}`,
        body: "v1 orphan text",
        author: { type: "person", id: f.admin.user.id },
      });
      const orphanV2 = await f.wiki.replaceWikiPage(f.workspaceId, orphanV1.slug, {
        body: "v2 orphan text",
        parentVersion: orphanV1.version,
      });
      await server.deps.db
        .delete(domainEvents)
        .where(
          and(
            eq(domainEvents.workspaceId, f.workspaceId),
            eq(domainEvents.subjectId, orphanV1.id),
            eq(domainEvents.dedupeKey, `wiki.page_updated:${orphanV1.id}:v1`),
          ),
        );
      const restoredOrphan = await f.wiki.restoreWikiPageVersion(
        f.workspaceId,
        orphanV1.slug,
        1,
        orphanV2.version,
      );
      expect(restoredOrphan.untrusted).toBe(true);
      expect(restoredOrphan.untrustedReason).toBe(`wiki:${orphanV1.slug}`);

      expect(promoteTrustInputSchema.safeParse({ parentVersion: 1, note: "bad\uD800note" }).success).toBe(
        false,
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "coordinator promote_wiki_page raises Flag A on K0 refusal and execution revalidation of untrusted drafts",
    async () => {
      const f = await setupWorkspace();
      const dmId = await openDm(server.deps.db, {
        workspaceId: f.workspaceId,
        userId: f.admin.user.id,
        other: { type: "agent", id: f.agent.id },
      });
      const promoTool = promoteWikiPage();
      const run = await toolRun(server, {
        workspaceId: f.workspaceId,
        agent: f.agent,
        channelId: dmId,
        asker: f.admin,
        tools: [promoTool],
      });

      const brokenDraft = await createPage(server.deps, {
        workspaceId: f.workspaceId,
        title: `UntrustedBroken ${++n}`,
        body: "See [[missing-untrusted-link]] for details.",
        author: { type: "agent", id: f.agent.id },
        untrusted: true,
        untrustedReason: "email:promo-broken",
      });
      const refuseRisk = new RiskTracker();
      const refused = await run.call("promote_wiki_page", { page: brokenDraft.slug }, { risk: refuseRisk });
      expect(refused.isError).toBe(true);
      expect(refused.content).toContain("was not promoted");
      expect(refused.content).toContain("missing-untrusted-link");
      expect(refuseRisk.flags.has("A")).toBe(true);
      expect(refuseRisk.reasons.some((r) => r.source === `wiki:${brokenDraft.slug}`)).toBe(true);

      const cleanDraft = await createPage(server.deps, {
        workspaceId: f.workspaceId,
        title: `UntrustedClean ${++n}`,
        body: "Policy body with no broken links.",
        author: { type: "agent", id: f.agent.id },
        untrusted: true,
        untrustedReason: "email:promo-clean",
      });
      const planRisk = new RiskTracker();
      const planCtx = run.ctx({ risk: planRisk });
      const planned = await promoTool.plan?.(planCtx, { page: cleanDraft.slug });
      expect(planRisk.flags.has("A")).toBe(true);
      expect(planRisk.reasons.some((r) => r.source === `wiki:${cleanDraft.slug}`)).toBe(true);
      expect(planned?.reads?.some((r) => r.source === `wiki:${cleanDraft.slug}`)).toBe(true);

      const execRisk = new RiskTracker();
      const execCtx = run.ctx({ risk: execRisk });
      const execOut = await promoTool.run(
        execCtx,
        { page: cleanDraft.slug },
        { payload: planned?.payload, approved: true },
      );
      expect(execRisk.flags.has("A")).toBe(true);
      expect(execRisk.reasons.some((r) => r.source === `wiki:${cleanDraft.slug}`)).toBe(true);
      expect(typeof execOut === "string" ? execOut : execOut.content).toContain("is official now");

      const [after] = await server.deps.db
        .select()
        .from(knowledgePages)
        .where(eq(knowledgePages.id, cleanDraft.id));
      expect(after?.untrusted).toBe(false);
    },
    SERVER_TEST_MS,
  );
});
