// Wiki mentions: search (`GET /wiki/mentions`), batch ACL resolution (`POST /wiki/mentions/resolve`),
// immediate revocation on channel/project removal, and opaque `.zip` export without leaking restricted titles.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type {
  ResolveWikiMentionsResult,
  WikiMentionsSearchResult,
  WikiResolvedMention,
} from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { formatWikiMention } from "@vanr/engine/wiki/mentions";
import { and, eq } from "drizzle-orm";
import { createDatabase, createRow } from "../src/bases/write";
import { createFile } from "../src/drive";
import { createIssue } from "../src/issues";
import { createProject } from "../src/projects";
import { createSector } from "../src/sectors";
import type { RunningServer } from "../src/server";
import { createPage, createPages } from "../src/wiki";
import { unzipVault } from "../src/wiki-vault";
import { body, SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { memberOf, type Person, principalIn, seedChannel, seedWorkspace } from "./seed";

const { agents, channelMemberships, issues, members, projectMembers, sectors } = schema;

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let seq = 0;
const email = (who: string) => `${who}${++seq}@wiki-mentions.test`;
const db = () => server.deps.db;
const enc = (value: string) => encodeURIComponent(value);

async function searchMentions(
  person: Person,
  workspaceId: string,
  params: Record<string, string | number | undefined> = {},
) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) qs.set(k, String(v));
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  const res = await person.browser.json(
    `/api/v1/workspaces/${enc(workspaceId)}/wiki/mentions${suffix}`,
    "GET",
  );
  return { status: res.status, data: (await body(res)) as WikiMentionsSearchResult };
}

async function resolveMentions(person: Person, workspaceId: string, payload: unknown) {
  const res = await person.browser.json(
    `/api/v1/workspaces/${enc(workspaceId)}/wiki/mentions/resolve`,
    "POST",
    payload,
  );
  return { status: res.status, data: (await body(res)) as ResolveWikiMentionsResult };
}

async function seedFileBackedBase(
  workspaceId: string,
  author: Person,
  opts: { title: string; channelId?: string | null; rowTitle: string },
) {
  const { row: file } = await createFile(server.deps, {
    workspaceId,
    title: `${opts.title} Source`,
    channelId: opts.channelId ?? null,
    author: { type: "person", id: author.user.id },
    content: { kind: "table", columns: ["Name"], rows: [[opts.rowTitle]] },
  });
  const base = await createDatabase(server.deps, {
    workspaceId,
    title: opts.title,
    actor: { type: "person", id: author.user.id },
    sourceFileId: file.id,
  });
  const [table] = await db().select().from(schema.dbTables).where(eq(schema.dbTables.databaseId, base.id));
  if (!table) throw new Error("Expected base table");
  const row = await createRow(server.deps, table, {
    actor: { type: "person", id: author.user.id },
    props: { [table.titlePropId]: opts.rowTitle },
  });
  return { file, base, table, row };
}

async function seedPageBackedBase(
  workspaceId: string,
  author: Person,
  opts: { pageSlug: string; title: string; rowTitle: string },
) {
  const base = await createDatabase(server.deps, {
    workspaceId,
    title: opts.title,
    pageSlug: opts.pageSlug,
    actor: { type: "person", id: author.user.id },
  });
  const [table] = await db().select().from(schema.dbTables).where(eq(schema.dbTables.databaseId, base.id));
  if (!table) throw new Error("Expected base table");
  const row = await createRow(server.deps, table, {
    actor: { type: "person", id: author.user.id },
    props: { [table.titlePropId]: opts.rowTitle },
  });
  return { base, table, row };
}

describe("wiki mentions search & ACL resolution", () => {
  test("GET /wiki/mentions searches by text and kind, escapes ILIKE chars, clamps limit, validates kind, and hides inactive entities", async () => {
    const ana = await signedIn(server, "Ana Silva", email("ana"));
    const { workspaceId } = await seedWorkspace(server, ana, "Mentions Search");
    const beto = await memberOf(server, workspaceId, "Beto Lima", email("beto"));
    const removed = await memberOf(server, workspaceId, "Ex Membro", email("removed"));
    const outsider = await signedIn(server, "Forasteiro", email("outsider"));
    await seedWorkspace(server, outsider, "Foreign Workspace");

    // Remove `removed` from workspace so they must never show up in person search.
    await db()
      .delete(members)
      .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, removed.user.id)));

    const principal = await principalIn(server, workspaceId);

    // Seed an active sector and an archived sector.
    const activeSector = await createSector(db(), {
      workspaceId,
      name: "Financeiro Ops",
      slug: "financeiro-ops",
      by: ana.user.id,
      at: server.deps.now(),
    });
    const archivedSector = await createSector(db(), {
      workspaceId,
      name: "Financeiro Antigo",
      slug: "financeiro-antigo",
      by: ana.user.id,
      at: server.deps.now(),
    });
    await db()
      .update(sectors)
      .set({ archivedAt: server.deps.now() })
      .where(eq(sectors.id, archivedSector.id));

    // Seed active, trashed, and ILIKE-special pages.
    const pubPage = await createPage(server.deps, {
      workspaceId,
      title: "Playbook Financeiro",
      folder: "Ops",
      body: "Guia geral.",
      author: { type: "person", id: ana.user.id },
    });
    const trashedPage = await createPage(server.deps, {
      workspaceId,
      title: "Playbook Lixeira",
      folder: "Ops",
      body: "Descartada.",
      author: { type: "person", id: ana.user.id },
    });
    await db()
      .update(schema.knowledgePages)
      .set({ deletedAt: server.deps.now() })
      .where(eq(schema.knowledgePages.id, trashedPage.id));

    const pctPage = await createPage(server.deps, {
      workspaceId,
      title: "Target 100% Bonus",
      body: "Percent literal.",
      author: { type: "person", id: ana.user.id },
    });
    await createPage(server.deps, {
      workspaceId,
      title: "Target 1000 Bonus",
      body: "Should not match 100%.",
      author: { type: "person", id: ana.user.id },
    });
    const underscorePage = await createPage(server.deps, {
      workspaceId,
      title: "Spec foo_bar",
      body: "Underscore literal.",
      author: { type: "person", id: ana.user.id },
    });
    await createPage(server.deps, {
      workspaceId,
      title: "Spec fooXbar",
      body: "Should not match foo_bar.",
      author: { type: "person", id: ana.user.id },
    });
    const slashPage = await createPage(server.deps, {
      workspaceId,
      title: "Path a\\b",
      body: "Backslash literal.",
      author: { type: "person", id: ana.user.id },
    });
    await createPage(server.deps, {
      workspaceId,
      title: "Path ab",
      body: "Should not match a\\b.",
      author: { type: "person", id: ana.user.id },
    });

    // Seed standalone Base + Row.
    const publicBase = await createDatabase(server.deps, {
      workspaceId,
      title: "Clientes Ativos",
      actor: { type: "person", id: ana.user.id },
    });
    const [publicTable] = await db()
      .select()
      .from(schema.dbTables)
      .where(eq(schema.dbTables.databaseId, publicBase.id));
    if (!publicTable) throw new Error("Expected public table");
    const publicRow = await createRow(server.deps, publicTable, {
      actor: { type: "person", id: ana.user.id },
      props: { [publicTable.titlePropId]: "Acme Corp" },
    });

    // Seed active issue and archived issue.
    const activeIssue = await createIssue(server.deps, {
      workspaceId,
      title: "Revisar contrato Acme",
      author: { type: "person", id: ana.user.id },
    });
    const archivedIssue = await createIssue(server.deps, {
      workspaceId,
      title: "Revisar contrato Arquivado",
      author: { type: "person", id: ana.user.id },
    });
    await db().update(issues).set({ archivedAt: server.deps.now() }).where(eq(issues.id, archivedIssue.id));

    // 1. Cross-kind search returns active items and excludes trashed/archived/removed/foreign items.
    const allRes = await searchMentions(beto, workspaceId, { limit: 50 });
    expect(allRes.status).toBe(200);
    const ids = new Set(allRes.data.items.map((i) => `${i.kind}:${i.id}`));
    expect(ids.has(`page:${pubPage.id}`)).toBe(true);
    expect(ids.has(`person:${ana.user.id}`)).toBe(true);
    expect(ids.has(`person:${beto.user.id}`)).toBe(true);
    expect(ids.has(`agent:${principal.id}`)).toBe(true);
    expect(ids.has(`sector:${activeSector.id}`)).toBe(true);
    expect(ids.has(`base:${publicBase.id}`)).toBe(true);
    expect(ids.has(`row:${publicRow.id}`)).toBe(true);
    expect(ids.has(`issue:${activeIssue.id}`)).toBe(true);

    expect(ids.has(`page:${trashedPage.id}`)).toBe(false);
    expect(ids.has(`person:${removed.user.id}`)).toBe(false);
    expect(ids.has(`person:${outsider.user.id}`)).toBe(false);
    expect(ids.has(`sector:${archivedSector.id}`)).toBe(false);
    expect(ids.has(`issue:${archivedIssue.id}`)).toBe(false);

    // 2. Kind filter works strictly for each kind.
    const issueByNum = await searchMentions(beto, workspaceId, {
      kind: "issue",
      q: `#${activeIssue.number}`,
    });
    expect(issueByNum.status).toBe(200);
    expect(issueByNum.data.items).toEqual([
      {
        kind: "issue",
        id: activeIssue.id,
        label: "Revisar contrato Acme",
        subtitle: `#${activeIssue.number}`,
        href: `/workspace/${enc(workspaceId)}/issues/${activeIssue.number}`,
      },
    ]);

    const rowSearch = await searchMentions(beto, workspaceId, { kind: "row", q: "Acme" });
    expect(rowSearch.status).toBe(200);
    expect(rowSearch.data.items).toEqual([
      {
        kind: "row",
        id: publicRow.id,
        label: "Acme Corp",
        subtitle: "Clientes Ativos",
        href: `/workspace/${enc(workspaceId)}/bases/${enc(publicBase.id)}/rows/${enc(publicRow.id)}`,
      },
    ]);

    // 3. Invalid `kind` is strictly rejected with 400.
    const badKind = await searchMentions(beto, workspaceId, { kind: "channel" });
    expect(badKind.status).toBe(400);
    const emptyKind = await searchMentions(beto, workspaceId, { kind: "" });
    expect(emptyKind.status).toBe(400);

    // 4. Special ILIKE characters (`%`, `_`, `\`) are escaped literally.
    const pctRes = await searchMentions(beto, workspaceId, { kind: "page", q: "100%" });
    expect(pctRes.status).toBe(200);
    expect(pctRes.data.items.map((i) => i.id)).toEqual([pctPage.id]);

    const underRes = await searchMentions(beto, workspaceId, { kind: "page", q: "foo_bar" });
    expect(underRes.status).toBe(200);
    expect(underRes.data.items.map((i) => i.id)).toEqual([underscorePage.id]);

    const slashRes = await searchMentions(beto, workspaceId, { kind: "page", q: "a\\b" });
    expect(slashRes.status).toBe(200);
    expect(slashRes.data.items.map((i) => i.id)).toEqual([slashPage.id]);

    // 5. Limit clamping: small limit respected, > 50 clamped to 50, default is 20.
    await createPages(
      server.deps,
      workspaceId,
      { type: "person", id: ana.user.id },
      Array.from({ length: 55 }, (_, i) => ({
        workspaceId,
        title: `Bulk Limit Page ${String(i).padStart(2, "0")}`,
        body: "bulk",
        author: { type: "person" as const, id: ana.user.id },
      })),
    );
    const defaultLim = await searchMentions(beto, workspaceId, { kind: "page", q: "Bulk Limit Page" });
    expect(defaultLim.status).toBe(200);
    expect(defaultLim.data.items).toHaveLength(20);

    const smallLim = await searchMentions(beto, workspaceId, {
      kind: "page",
      q: "Bulk Limit Page",
      limit: 5,
    });
    expect(smallLim.status).toBe(200);
    expect(smallLim.data.items).toHaveLength(5);

    const clampedLim = await searchMentions(beto, workspaceId, {
      kind: "page",
      q: "Bulk Limit Page",
      limit: 200,
    });
    expect(clampedLim.status).toBe(200);
    expect(clampedLim.data.items).toHaveLength(50);

    // 6. Outsider (non-member) gets 404.
    const foreignRes = await searchMentions(outsider, workspaceId, { q: "Playbook" });
    expect(foreignRes.status).toBe(404);
  });

  test("POST /wiki/mentions/resolve enforces reader ACL across all 6 kinds, deduplicates in batch, and handles immediate revocation", async () => {
    const ana = await signedIn(server, "Ana Dona", email("ana-acl"));
    const { workspaceId } = await seedWorkspace(server, ana, "Mentions ACL");
    const beto = await memberOf(server, workspaceId, "Beto Convidado", email("beto-acl"));
    const carol = await memberOf(server, workspaceId, "Carol SemAcesso", email("carol-acl"));

    // Second workspace for cross-workspace isolation tests.
    const davi = await signedIn(server, "Davi Outro", email("davi-acl"));
    const { workspaceId: otherWsId } = await seedWorkspace(server, davi, "Outro Workspace");
    const foreignIssue = await createIssue(server.deps, {
      workspaceId: otherWsId,
      title: "Segredo Outro Workspace",
      author: { type: "person", id: davi.user.id },
    });

    const principal = await principalIn(server, workspaceId);
    const sector = await createSector(db(), {
      workspaceId,
      name: "Engenharia",
      slug: "engenharia",
      by: ana.user.id,
      at: server.deps.now(),
    });

    // Private channel shared by Ana + Beto (Carol is NOT a member).
    const secretChannelId = await seedChannel(server, workspaceId, {
      name: "confidencial-m-a",
      visibility: "private",
      members: [ana, beto],
    });

    // 1. File-backed Base in the private channel + row.
    const fileBacked = await seedFileBackedBase(workspaceId, ana, {
      title: "Base Confidencial M&A",
      channelId: secretChannelId,
      rowTitle: "Alvo Projeto Orion",
    });

    // 2. Inline Base inside a wiki page restricted to the private channel + row.
    const secretHostPage = await createPage(server.deps, {
      workspaceId,
      title: "Dossie Privado",
      body: "Acesso restrito ao canal.",
      author: { type: "person", id: ana.user.id },
      access: { kind: "channel", channelId: secretChannelId },
    });
    const pageBacked = await seedPageBackedBase(workspaceId, ana, {
      pageSlug: secretHostPage.slug,
      title: "Base Inline Restrita",
      rowTitle: "Clausula Secreta 42",
    });

    // 3. Restricted private project shared by Ana + Beto (Carol is NOT a member) + issue.
    const { project: secretProject } = await createProject(
      server.deps,
      { workspaceId, userId: ana.user.id, role: "owner", handle: "ana" },
      { name: "Projeto Restrito", visibility: "private" },
    );
    await db().insert(projectMembers).values({
      workspaceId,
      projectId: secretProject.id,
      userId: beto.user.id,
      role: "viewer",
    });
    const secretIssue = await createIssue(server.deps, {
      workspaceId,
      title: "Demissao Confidencial",
      author: { type: "person", id: ana.user.id },
    });
    await db().update(issues).set({ projectId: secretProject.id }).where(eq(issues.id, secretIssue.id));

    // 4. Validate payload errors (400).
    expect((await resolveMentions(beto, workspaceId, { refs: [{ kind: "page", id: "pg_1" }] })).status).toBe(
      400,
    );
    expect((await resolveMentions(beto, workspaceId, { refs: [{ kind: "issue", id: "" }] })).status).toBe(
      400,
    );
    expect(
      (
        await resolveMentions(beto, workspaceId, {
          refs: Array.from({ length: 201 }, (_, i) => ({ kind: "issue", id: `iss_${i}` })),
        })
      ).status,
    ).toBe(400);
    expect((await resolveMentions(beto, workspaceId, { refs: [] })).data).toEqual({ mentions: [] });

    const refs = [
      { kind: "person" as const, id: ana.user.id },
      { kind: "agent" as const, id: principal.id },
      { kind: "sector" as const, id: sector.id },
      { kind: "base" as const, id: fileBacked.base.id },
      { kind: "row" as const, id: fileBacked.row.id },
      { kind: "base" as const, id: pageBacked.base.id },
      { kind: "row" as const, id: pageBacked.row.id },
      { kind: "issue" as const, id: secretIssue.id },
      // Duplicate ref to verify deduplication.
      { kind: "issue" as const, id: secretIssue.id },
      // Foreign-workspace and non-existent refs.
      { kind: "issue" as const, id: foreignIssue.id },
      { kind: "person" as const, id: davi.user.id },
      { kind: "row" as const, id: "dbr_missing" },
    ];

    // 5. Authorized reader (`beto`) sees all 6 kinds in workspaceId, and `accessible: false` for foreign/missing.
    const betoRes = await resolveMentions(beto, workspaceId, { refs });
    expect(betoRes.status).toBe(200);
    // 12 input refs -> 11 deduplicated results.
    expect(betoRes.data.mentions).toHaveLength(11);
    const betoByKey = new Map<string, WikiResolvedMention>(
      betoRes.data.mentions.map((m) => [`${m.kind}:${m.id}`, m]),
    );

    expect(betoByKey.get(`person:${ana.user.id}`)).toEqual({
      kind: "person",
      id: ana.user.id,
      accessible: true,
      label: "Ana Dona",
      subtitle: expect.stringMatching(/^@/),
      href: `/workspace/${enc(workspaceId)}/dm/person/${enc(ana.user.id)}`,
    });
    expect(betoByKey.get(`agent:${principal.id}`)).toEqual({
      kind: "agent",
      id: principal.id,
      accessible: true,
      label: principal.name,
      subtitle: `@${principal.handle}`,
      href: `/workspace/${enc(workspaceId)}/agents/${enc(principal.id)}`,
    });
    expect(betoByKey.get(`sector:${sector.id}`)).toEqual({
      kind: "sector",
      id: sector.id,
      accessible: true,
      label: "Engenharia",
      subtitle: "engenharia",
      href: `/workspace/${enc(workspaceId)}/sectors/${enc(sector.id)}`,
    });
    expect(betoByKey.get(`base:${fileBacked.base.id}`)).toEqual({
      kind: "base",
      id: fileBacked.base.id,
      accessible: true,
      label: "Base Confidencial M&A",
      subtitle: null,
      href: `/workspace/${enc(workspaceId)}/bases/${enc(fileBacked.base.id)}`,
    });
    expect(betoByKey.get(`row:${fileBacked.row.id}`)).toEqual({
      kind: "row",
      id: fileBacked.row.id,
      accessible: true,
      label: "Alvo Projeto Orion",
      subtitle: "Base Confidencial M&A",
      href: `/workspace/${enc(workspaceId)}/bases/${enc(fileBacked.base.id)}/rows/${enc(fileBacked.row.id)}`,
    });
    expect(betoByKey.get(`base:${pageBacked.base.id}`)).toEqual({
      kind: "base",
      id: pageBacked.base.id,
      accessible: true,
      label: "Base Inline Restrita",
      subtitle: null,
      href: `/workspace/${enc(workspaceId)}/bases/${enc(pageBacked.base.id)}`,
    });
    expect(betoByKey.get(`row:${pageBacked.row.id}`)).toEqual({
      kind: "row",
      id: pageBacked.row.id,
      accessible: true,
      label: "Clausula Secreta 42",
      subtitle: "Base Inline Restrita",
      href: `/workspace/${enc(workspaceId)}/bases/${enc(pageBacked.base.id)}/rows/${enc(pageBacked.row.id)}`,
    });
    expect(betoByKey.get(`issue:${secretIssue.id}`)).toEqual({
      kind: "issue",
      id: secretIssue.id,
      accessible: true,
      label: "Demissao Confidencial",
      subtitle: `#${secretIssue.number}`,
      href: `/workspace/${enc(workspaceId)}/issues/${secretIssue.number}`,
    });
    expect(betoByKey.get(`issue:${foreignIssue.id}`)).toEqual({
      kind: "issue",
      id: foreignIssue.id,
      accessible: false,
      label: null,
      subtitle: null,
      href: null,
    });
    expect(betoByKey.get(`person:${davi.user.id}`)).toEqual({
      kind: "person",
      id: davi.user.id,
      accessible: false,
      label: null,
      subtitle: null,
      href: null,
    });
    expect(betoByKey.get("row:dbr_missing")).toEqual({
      kind: "row",
      id: "dbr_missing",
      accessible: false,
      label: null,
      subtitle: null,
      href: null,
    });

    // 6. Third reader (`carol`) without access to the private channel or private project sees zero metadata.
    const carolRes = await resolveMentions(carol, workspaceId, { refs });
    expect(carolRes.status).toBe(200);
    const carolByKey = new Map(carolRes.data.mentions.map((m) => [`${m.kind}:${m.id}`, m]));
    expect(carolByKey.get(`person:${ana.user.id}`)?.accessible).toBe(true);
    expect(carolByKey.get(`sector:${sector.id}`)?.accessible).toBe(true);
    for (const deniedKey of [
      `base:${fileBacked.base.id}`,
      `row:${fileBacked.row.id}`,
      `base:${pageBacked.base.id}`,
      `row:${pageBacked.row.id}`,
      `issue:${secretIssue.id}`,
      `issue:${foreignIssue.id}`,
      `person:${davi.user.id}`,
    ]) {
      const m = carolByKey.get(deniedKey);
      expect(m?.accessible).toBe(false);
      expect(m?.label).toBeNull();
      expect(m?.subtitle).toBeNull();
      expect(m?.href).toBeNull();
    }
    const carolSerialized = JSON.stringify(carolRes.data);
    for (const secretText of [
      "Base Confidencial M&A",
      "Alvo Projeto Orion",
      "Base Inline Restrita",
      "Clausula Secreta 42",
      "Demissao Confidencial",
      "Segredo Outro Workspace",
    ]) {
      expect(carolSerialized).not.toContain(secretText);
    }

    // Carol's GET /wiki/mentions also excludes all restricted items.
    const carolSearch = await searchMentions(carol, workspaceId, { limit: 50 });
    const carolSearchSerialized = JSON.stringify(carolSearch.data);
    for (const secretText of [
      "Base Confidencial M&A",
      "Alvo Projeto Orion",
      "Base Inline Restrita",
      "Clausula Secreta 42",
      "Demissao Confidencial",
      "Dossie Privado",
    ]) {
      expect(carolSearchSerialized).not.toContain(secretText);
    }

    // 7. Agent visibility: restricting principal agent to owner hides it from Beto and Carol.
    await db()
      .update(agents)
      .set({ visibilityMode: "owner", audienceUserIds: [] })
      .where(eq(agents.id, principal.id));
    const anaAgentRes = await resolveMentions(ana, workspaceId, {
      refs: [{ kind: "agent", id: principal.id }],
    });
    expect(anaAgentRes.data.mentions[0]?.accessible).toBe(true);
    const betoAgentRes = await resolveMentions(beto, workspaceId, {
      refs: [{ kind: "agent", id: principal.id }],
    });
    expect(betoAgentRes.data.mentions[0]).toEqual({
      kind: "agent",
      id: principal.id,
      accessible: false,
      label: null,
      subtitle: null,
      href: null,
    });

    // 8. Immediate revocation: remove Beto from private channel and private project.
    await db()
      .delete(channelMemberships)
      .where(
        and(
          eq(channelMemberships.channelId, secretChannelId),
          eq(channelMemberships.memberType, "person"),
          eq(channelMemberships.memberId, beto.user.id),
        ),
      );
    await db()
      .delete(projectMembers)
      .where(
        and(
          eq(projectMembers.workspaceId, workspaceId),
          eq(projectMembers.projectId, secretProject.id),
          eq(projectMembers.userId, beto.user.id),
        ),
      );

    const revokedRes = await resolveMentions(beto, workspaceId, {
      refs: [
        { kind: "base", id: fileBacked.base.id },
        { kind: "row", id: fileBacked.row.id },
        { kind: "base", id: pageBacked.base.id },
        { kind: "row", id: pageBacked.row.id },
        { kind: "issue", id: secretIssue.id },
      ],
    });
    expect(revokedRes.status).toBe(200);
    for (const m of revokedRes.data.mentions) {
      expect(m.accessible).toBe(false);
      expect(m.label).toBeNull();
      expect(m.subtitle).toBeNull();
      expect(m.href).toBeNull();
    }
    const revokedSearch = await searchMentions(beto, workspaceId, { limit: 50 });
    const revokedSearchText = JSON.stringify(revokedSearch.data);
    expect(revokedSearchText).not.toContain("Base Confidencial M&A");
    expect(revokedSearchText).not.toContain("Alvo Projeto Orion");
    expect(revokedSearchText).not.toContain("Base Inline Restrita");
    expect(revokedSearchText).not.toContain("Clausula Secreta 42");
    expect(revokedSearchText).not.toContain("Demissao Confidencial");

    // 9. Trashing a base's backing source file hides the base and its rows even for the owner.
    await db()
      .update(schema.files)
      .set({ deletedAt: server.deps.now() })
      .where(eq(schema.files.id, fileBacked.file.id));
    const afterTrash = await resolveMentions(ana, workspaceId, {
      refs: [
        { kind: "base", id: fileBacked.base.id },
        { kind: "row", id: fileBacked.row.id },
      ],
    });
    expect(afterTrash.data.mentions).toEqual([
      { kind: "base", id: fileBacked.base.id, accessible: false, label: null, subtitle: null, href: null },
      { kind: "row", id: fileBacked.row.id, accessible: false, label: null, subtitle: null, href: null },
    ]);
  });

  test("GET /wiki/export keeps @(vanr:...) mentions opaque and leaks zero restricted titles in .zip entries or metadata", async () => {
    const ana = await signedIn(server, "Ana Export", email("ana-zip"));
    const { workspaceId } = await seedWorkspace(server, ana, "Mentions Zip Export");
    const carol = await memberOf(server, workspaceId, "Carol Export", email("carol-zip"));

    const secretChannelId = await seedChannel(server, workspaceId, {
      name: "diretoria-sigilosa",
      visibility: "private",
      members: [ana],
    });
    const secretBase = await seedFileBackedBase(workspaceId, ana, {
      title: "TITULO_BASE_SIGILOSA_999",
      channelId: secretChannelId,
      rowTitle: "LINHA_SIGILOSA_888",
    });
    const { project: secretProject } = await createProject(
      server.deps,
      { workspaceId, userId: ana.user.id, role: "owner", handle: "ana" },
      { name: "PROJETO_SIGILOSO_777", visibility: "private" },
    );
    const secretIssue = await createIssue(server.deps, {
      workspaceId,
      title: "TAREFA_SIGILOSA_666",
      author: { type: "person", id: ana.user.id },
    });
    await db().update(issues).set({ projectId: secretProject.id }).where(eq(issues.id, secretIssue.id));

    // Restricted wiki page (must not appear in Carol's export at all).
    await createPage(server.deps, {
      workspaceId,
      title: "PAGINA_RESTRITA_555",
      body: "Conteudo privado.",
      author: { type: "person", id: ana.user.id },
      access: { kind: "private", principals: [`user:${ana.user.id}`] },
    });

    const baseMention = formatWikiMention({ kind: "base", id: secretBase.base.id });
    const rowMention = formatWikiMention({ kind: "row", id: secretBase.row.id });
    const issueMention = formatWikiMention({ kind: "issue", id: secretIssue.id });

    // Public page referencing restricted entities with opaque mentions.
    await createPage(server.deps, {
      workspaceId,
      title: "Resumo Publico",
      body: `Veja ${baseMention}, ${rowMention} e ${issueMention}.`,
      author: { type: "person", id: ana.user.id },
    });

    const decoder = new TextDecoder();
    for (const [who, expectRestrictedPage] of [
      [carol, false],
      [ana, true],
    ] as const) {
      const res = await who.browser.fetch(`/api/v1/workspaces/${enc(workspaceId)}/wiki/export`, {
        method: "GET",
      });
      expect(res.status).toBe(200);
      const bytes = new Uint8Array(await res.arrayBuffer());
      const { entries } = unzipVault(bytes);

      const publicEntry = entries.find((e) => e.path.endsWith("Resumo Publico.md"));
      expect(publicEntry).toBeDefined();
      const publicText = decoder.decode(publicEntry?.bytes);

      // Opaque mentions stay untouched in exported Markdown.
      expect(publicText).toContain(baseMention);
      expect(publicText).toContain(rowMention);
      expect(publicText).toContain(issueMention);

      // No restricted entity title is interpolated anywhere in the archive.
      const allPathsAndContents = entries.map((e) => `${e.path}\n${decoder.decode(e.bytes)}`).join("\n---\n");
      expect(allPathsAndContents).not.toContain("TITULO_BASE_SIGILOSA_999");
      expect(allPathsAndContents).not.toContain("LINHA_SIGILOSA_888");
      expect(allPathsAndContents).not.toContain("PROJETO_SIGILOSO_777");
      expect(allPathsAndContents).not.toContain("TAREFA_SIGILOSA_666");
      expect(allPathsAndContents.includes("PAGINA_RESTRITA_555")).toBe(expectRestrictedPage);
    }
  });

  test("GET /wiki/mentions interleaves all 7 kinds within each relevance tier when q is non-empty (S1)", async () => {
    const ana = await signedIn(server, "Ana Interleave", email("ana-s1"));
    const { workspaceId } = await seedWorkspace(server, ana, "Mentions S1");
    const acmePerson = await memberOf(server, workspaceId, "Acme Pessoa", email("acme-person"));

    const principal = await principalIn(server, workspaceId);
    await db()
      .update(agents)
      .set({ name: "Acme Agente", handle: "acme-agente" })
      .where(eq(agents.id, principal.id));

    const acmeSector = await createSector(db(), {
      workspaceId,
      name: "Acme Setor",
      slug: "acme-setor",
      by: ana.user.id,
      at: server.deps.now(),
    });

    const acmeBase = await createDatabase(server.deps, {
      workspaceId,
      title: "Acme Base",
      actor: { type: "person", id: ana.user.id },
    });
    const [acmeTable] = await db()
      .select()
      .from(schema.dbTables)
      .where(eq(schema.dbTables.databaseId, acmeBase.id));
    if (!acmeTable) throw new Error("Expected acme table");
    const acmeRow = await createRow(server.deps, acmeTable, {
      actor: { type: "person", id: ana.user.id },
      props: { [acmeTable.titlePropId]: "Acme Registro" },
    });

    const acmeIssue = await createIssue(server.deps, {
      workspaceId,
      title: "Acme Tarefa",
      author: { type: "person", id: ana.user.id },
    });

    await createPages(
      server.deps,
      workspaceId,
      { type: "person", id: ana.user.id },
      Array.from({ length: 53 }, (_, i) => ({
        workspaceId,
        title: `Acme Page ${String(i + 1).padStart(2, "0")}`,
        body: "acme",
        author: { type: "person" as const, id: ana.user.id },
      })),
    );

    const expectedKinds = ["page", "person", "agent", "sector", "base", "row", "issue"] as const;
    for (const lim of [undefined, 50] as const) {
      const res = await searchMentions(ana, workspaceId, { q: "Acme", limit: lim });
      expect(res.status).toBe(200);
      expect(res.data.items).toHaveLength(lim ?? 20);
      const foundKinds = new Set(res.data.items.map((item) => item.kind));
      for (const kind of expectedKinds) {
        expect(foundKinds.has(kind)).toBe(true);
      }
      const foundIds = new Set(res.data.items.map((item) => `${item.kind}:${item.id}`));
      expect(foundIds.has(`person:${acmePerson.user.id}`)).toBe(true);
      expect(foundIds.has(`agent:${principal.id}`)).toBe(true);
      expect(foundIds.has(`sector:${acmeSector.id}`)).toBe(true);
      expect(foundIds.has(`base:${acmeBase.id}`)).toBe(true);
      expect(foundIds.has(`row:${acmeRow.id}`)).toBe(true);
      expect(foundIds.has(`issue:${acmeIssue.id}`)).toBe(true);
    }
  });

  test("GET /wiki/mentions ranks exact matches in SQL before LIMIT for pages and issues (S2)", async () => {
    const ana = await signedIn(server, "Ana Rank", email("ana-s2"));
    const { workspaceId } = await seedWorkspace(server, ana, "Mentions S2");

    // (a) 1 older exact page "Delta" + 52 newer substring pages "Acme Delta NN".
    const exactDelta = await createPage(server.deps, {
      workspaceId,
      title: "Delta",
      body: "exact match",
      author: { type: "person", id: ana.user.id },
    });
    const olderAt = new Date(server.deps.now().getTime() - 60_000);
    await db()
      .update(schema.knowledgePages)
      .set({ updatedAt: olderAt })
      .where(eq(schema.knowledgePages.id, exactDelta.id));

    await createPages(
      server.deps,
      workspaceId,
      { type: "person", id: ana.user.id },
      Array.from({ length: 52 }, (_, i) => ({
        workspaceId,
        title: `Acme Delta ${String(i + 1).padStart(2, "0")}`,
        body: "substring match",
        author: { type: "person" as const, id: ana.user.id },
      })),
    );

    const deltaCombined = await searchMentions(ana, workspaceId, { q: "Delta" });
    expect(deltaCombined.status).toBe(200);
    expect(deltaCombined.data.items[0]?.id).toBe(exactDelta.id);
    expect(deltaCombined.data.items[0]?.label).toBe("Delta");

    const deltaSingle = await searchMentions(ana, workspaceId, { q: "Delta", kind: "page", limit: 1 });
    expect(deltaSingle.status).toBe(200);
    expect(deltaSingle.data.items).toHaveLength(1);
    expect(deltaSingle.data.items[0]?.id).toBe(exactDelta.id);
    expect(deltaSingle.data.items[0]?.label).toBe("Delta");

    // (b) 101 issues (#1..#101) where #1 is oldest and #101 is newest.
    const firstIssue = await createIssue(server.deps, {
      workspaceId,
      title: "Primeira tarefa",
      author: { type: "person", id: ana.user.id },
    });
    expect(firstIssue.number).toBe(1);
    const baseMs = server.deps.now().getTime();
    await db()
      .update(issues)
      .set({ updatedAt: new Date(baseMs - 200_000) })
      .where(eq(issues.id, firstIssue.id));

    await db()
      .insert(issues)
      .values(
        Array.from({ length: 100 }, (_, idx) => {
          const num = idx + 2;
          const ts = new Date(baseMs + num * 1000);
          return {
            id: newId("iss"),
            workspaceId,
            number: num,
            title: `Tarefa ${num}`,
            columnId: firstIssue.columnId,
            boardPosition: num,
            createdBy: { type: "person" as const, id: ana.user.id },
            createdAt: ts,
            updatedAt: ts,
          };
        }),
      );

    const hashOneDefault = await searchMentions(ana, workspaceId, { q: "#1" });
    expect(hashOneDefault.status).toBe(200);
    expect(hashOneDefault.data.items[0]?.id).toBe(firstIssue.id);
    expect(hashOneDefault.data.items[0]?.subtitle).toBe("#1");

    const hashOneLimit1 = await searchMentions(ana, workspaceId, { q: "#1", kind: "issue", limit: 1 });
    expect(hashOneLimit1.status).toBe(200);
    expect(hashOneLimit1.data.items).toHaveLength(1);
    expect(hashOneLimit1.data.items[0]?.id).toBe(firstIssue.id);
    expect(hashOneLimit1.data.items[0]?.subtitle).toBe("#1");

    const bareOneLimit1 = await searchMentions(ana, workspaceId, { q: "1", kind: "issue", limit: 1 });
    expect(bareOneLimit1.status).toBe(200);
    expect(bareOneLimit1.data.items).toHaveLength(1);
    expect(bareOneLimit1.data.items[0]?.id).toBe(firstIssue.id);
    expect(bareOneLimit1.data.items[0]?.subtitle).toBe("#1");
  });
});
