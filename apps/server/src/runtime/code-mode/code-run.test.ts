// Server runtime integration tests (PGlite) for Target A Server Workspace Code Mode (`code_run`).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { RiskTracker } from "@vanr/engine/effects";
import { planFormulas } from "@vanr/engine/formula/index";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { basesApi, baseWithTypes } from "../../../test/bases-api";
import { body, SERVER_TEST_MS, signedIn, startTestServer } from "../../../test/harness";
import { memberOf, type Person, seedChannel, seedWorkspace } from "../../../test/seed";
import { seedAgent, toolRun } from "../../../test/tool-run";
import { wikiApi } from "../../../test/wiki-api";
import { namesOf } from "../../bases/core";
import { queryRowsInMemory } from "../../bases/query";
import { computeRowsInMemory, runRecalc, saveSchema, stopRecalcs } from "../../bases/write";
import { createIssue } from "../../issues";
import { postMessage } from "../../messages";
import { createSearchIndex } from "../../search-index";
import type { RunningServer } from "../../server";
import { AGENT_TOOLS } from "../content-tools";
import { define, runTool, runToolNoWait, TOOL_OUTPUT_MAX, type ToolContext, type ToolDef } from "../tools";
import { MAX_ERROR_CHARS, OMITTED_LOG_SENTINEL } from "./protocol";
import { CODE_MODE_ALLOWLIST, CODE_RUN_TOOL } from "./tool";

const {
  boardColumns,
  dbCalcDirty,
  dbRows,
  dbTables,
  files,
  fileVersions,
  gateDecisions,
  knowledgePages,
  runs,
  usageLines,
  wikiPageViews,
} = schema;

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@code-run.test`;

async function api<T>(who: Person, workspaceId: string, method: string, path: string, data?: unknown) {
  const res = await who.browser.json(`/api/v1/workspaces/${workspaceId}${path}`, method, data);
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return (await body(res)) as T;
}

/** Records a real `gate_decisions` row under a real `runs` row, matching `runtime.ts`. */
async function attachAudit(
  ctx: ToolContext,
): Promise<{ runId: string; decisions: { tool: string; decision: string; flags: string[] }[] }> {
  const runId = ctx.runId;
  await server.deps.db.insert(runs).values({
    id: runId,
    workspaceId: ctx.workspaceId,
    agentId: ctx.agent.id,
    channelId: ctx.channel.id,
    status: "running",
    model: ctx.agent.model,
  });
  const decisions: { tool: string; decision: string; flags: string[] }[] = [];
  ctx.recordDecision = async (d) => {
    const flags = [...d.decision.flags].sort();
    decisions.push({ tool: d.tool, decision: d.decision.kind, flags });
    await server.deps.db.insert(gateDecisions).values({
      id: newId("tdec"),
      workspaceId: ctx.workspaceId,
      agentId: ctx.agent.id,
      runId,
      tool: d.tool,
      effect: d.decision.effect,
      decision: d.decision.kind,
      reason: d.decision.kind === "allow" ? null : d.decision.reason,
      flags,
      approvalId: d.approvalId,
      initiatedBy: ctx.personId ?? null,
      credential: d.credential ?? null,
      by: d.by?.kind ?? null,
      ruleId: d.by?.kind === "rule" ? d.by.ruleId : null,
      createdAt: server.deps.now(),
    });
  };
  return { runId, decisions };
}

function parseResultJson(content: string): unknown {
  const marker = "Result:\n";
  const start = content.indexOf(marker);
  if (start === -1) throw new Error(`Missing Result section in:\n${content}`);
  const rest = content.slice(start + marker.length);
  const consoleAt = rest.indexOf("\n\nConsole:\n");
  const jsonText = consoleAt === -1 ? rest : rest.slice(0, consoleAt);
  return JSON.parse(jsonText);
}

describe("code_run: server workspace integration (PGlite)", () => {
  test(
    "Promise.all composes Search, Wiki, Issues, Bases, Drive, and Calendar in one turn with host-side citations and audit",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "CodeModeHQ");
      const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
      const bApi = basesApi(ana.browser);
      const wApi = wikiApi(ana.browser);

      // Seed content across all 6 workspace areas.
      const page = await wApi.createWikiPage(workspaceId, {
        title: "Release Checklist",
        body: "Always verify canary metrics before rollout.",
      });
      const issue = await createIssue(server.deps, {
        workspaceId,
        title: "Audit billing retry logic",
        description: "Check backoff cap.",
        author: { type: "person", id: ana.user.id },
        channelId: general,
      });
      const { base, table } = await baseWithTypes(bApi, workspaceId, "Deployments");
      await bApi.createRow(workspaceId, base.id, table.id, {
        props: { [table.titlePropId]: "v2.4.0", p_num: 42 },
      });
      const file = await api<{ id: string }>(ana, workspaceId, "POST", "/files", {
        title: "Architecture Brief",
        content: { kind: "document", markdown: "Service mesh overview." },
        channelId: general,
      });
      const startAt = new Date(Date.now() + 2 * 3_600_000);
      const endAt = new Date(startAt.getTime() + 3_600_000);
      await api(ana, workspaceId, "POST", "/calendar/events", {
        title: "Release Sync",
        start: startAt.toISOString(),
        end: endAt.toISOString(),
        participants: [],
      });
      await server.deps.runtime.settle();

      const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: beto });
      const ctx = run.ctx();
      const { runId, decisions } = await attachAudit(ctx);

      const script = `
        const available = await listTools();
        const querySchema = await describeTool("query_base");
        const [s, w, i, bl, bs, bq, dl, dr, ev, free] = await Promise.all([
          call("search", { query: "canary metrics" }),
          call("open_wiki_page", { slug: ${JSON.stringify(page.slug)} }),
          call("list_issues", { number: ${issue.number} }),
          call("list_bases", {}),
          call("read_base_schema", { base: "Deployments" }),
          call("query_base", { base: "Deployments", limit: 10 }),
          call("list_drive_files", {}),
          call("read_drive_file", { fileId: ${JSON.stringify(file.id)} }),
          call("list_events", {}),
          call("find_available_time", { durationMinutes: 30, days: 3 }),
        ]);
        return {
          availableNames: available.map((t) => t.name).sort(),
          querySchemaRequired: querySchema.inputSchema.required,
          searchOk: s.ok && s.text.includes("Release Checklist"),
          wikiOk: w.ok && w.text.includes("Always verify canary metrics"),
          issueOk: i.ok && i.text.includes("Audit billing retry logic"),
          basesListOk: bl.ok && bl.text.includes("Deployments"),
          baseSchemaOk: bs.ok && bs.text.includes("Amount"),
          baseQueryOk: bq.ok && bq.text.includes("v2.4.0"),
          driveListOk: dl.ok && dl.text.includes("Architecture Brief"),
          driveReadOk: dr.ok && dr.text.includes("Service mesh overview"),
          eventsOk: ev.ok && ev.text.includes("Release Sync"),
          freeOk: free.ok && free.text.length > 0,
        };
      `;

      const out = await runTool(ctx, AGENT_TOOLS, CODE_RUN_TOOL, { code: script });
      expect(out.isError).toBe(false);
      expect(parseResultJson(out.content)).toEqual({
        availableNames: [...CODE_MODE_ALLOWLIST].sort(),
        querySchemaRequired: ["base"],
        searchOk: true,
        wikiOk: true,
        issueOk: true,
        basesListOk: true,
        baseSchemaOk: true,
        baseQueryOk: true,
        driveListOk: true,
        driveReadOk: true,
        eventsOk: true,
        freeOk: true,
      });

      // Host-side search citation blocks merged onto code_run ToolResult.
      expect(out.searchResults?.length).toBeGreaterThan(0);
      expect(out.searchResults?.some((b) => b.title.includes("Release Checklist"))).toBe(true);

      // Every nested call + outer code_run logged in gate_decisions under the same runId, with ZERO raw document text.
      const rows = await server.deps.db.select().from(gateDecisions).where(eq(gateDecisions.runId, runId));
      expect(rows.length).toBe(11); // 1 outer code_run + 10 nested workspace reads
      expect(decisions.map((d) => d.tool)).toContain("open_wiki_page");
      expect(decisions.map((d) => d.tool)).toContain("query_base");
      const auditBlob = JSON.stringify(rows);
      expect(auditBlob).not.toContain("Always verify canary metrics");
      expect(auditBlob).not.toContain("Service mesh overview");
    },
    SERVER_TEST_MS,
  );

  test(
    "strictly enforces viewer, channel, workspace ACLs, and agent scope grants",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "AclOrg");
      const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
      const wApi = wikiApi(ana.browser);

      // Private channel visible to Ana + Lia, NOT Beto.
      const execChan = await seedChannel(server, workspaceId, {
        name: "exec-only",
        visibility: "private",
        members: [ana],
      });
      await server.deps.db
        .insert(schema.channelMemberships)
        .values({ channelId: execChan, memberType: "agent", memberId: lia.id });

      const privateFile = await api<{ id: string }>(ana, workspaceId, "POST", "/files", {
        title: "Board Deck",
        content: { kind: "document", markdown: "CONFIDENTIAL-BOARD-NUMBER" },
        channelId: execChan,
      });
      const restrictedCreated = await wApi.createWikiPage(workspaceId, {
        title: "Exec Compensation",
        body: "CONFIDENTIAL-COMP-DATA",
      });
      // Restricting a page generates a random slug so the old slug cannot be guessed.
      const restrictedPage = await wApi.setWikiPageAccess(workspaceId, restrictedCreated.slug, {
        kind: "private",
        userIds: [],
        agentIds: [lia.id],
      });

      // Second workspace isolated from the first.
      const { workspaceId: otherWs } = await seedWorkspace(server, ana, "OtherOrg");
      const otherPage = await wApi.createWikiPage(otherWs, {
        title: "Other Org Secret",
        body: "OTHER-ORG-SECRET",
      });

      // Beto asks Lia -> cannot see private channel file, restricted wiki page, or other workspace's page.
      const betoRun = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: beto });
      const betoOut = await betoRun.call(CODE_RUN_TOOL, {
        code: `
          const [f, p, o] = await Promise.all([
            call("read_drive_file", { fileId: ${JSON.stringify(privateFile.id)} }),
            call("open_wiki_page", { slug: ${JSON.stringify(restrictedPage.slug)} }),
            call("open_wiki_page", { slug: ${JSON.stringify(otherPage.slug)} }),
          ]);
          return { fOk: f.ok, pOk: p.ok, oOk: o.ok };
        `,
      });
      expect(betoOut.isError).toBe(false);
      expect(parseResultJson(betoOut.content)).toEqual({ fOk: false, pOk: false, oOk: false });
      expect(betoOut.content).not.toContain("CONFIDENTIAL-BOARD-NUMBER");
      expect(betoOut.content).not.toContain("CONFIDENTIAL-COMP-DATA");
      expect(betoOut.content).not.toContain("OTHER-ORG-SECRET");

      // Ana asks Lia -> sees workspace 1's private channel file and restricted page, still NOT workspace 2's page.
      const anaRun = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });
      const anaOut = await anaRun.call(CODE_RUN_TOOL, {
        code: `
          const [f, p, o] = await Promise.all([
            call("read_drive_file", { fileId: ${JSON.stringify(privateFile.id)} }),
            call("open_wiki_page", { slug: ${JSON.stringify(restrictedPage.slug)} }),
            call("open_wiki_page", { slug: ${JSON.stringify(otherPage.slug)} }),
          ]);
          return {
            fRead: f.ok && f.text.includes("CONFIDENTIAL-BOARD-NUMBER"),
            pRead: p.ok && p.text.includes("CONFIDENTIAL-COMP-DATA"),
            oOk: o.ok,
          };
        `,
      });
      expect(anaOut.isError).toBe(false);
      expect(parseResultJson(anaOut.content)).toEqual({ fRead: true, pRead: true, oOk: false });

      // Agent with only bases:read cannot see or call open_wiki_page inside code_run.
      const narrow = await seedAgent(server, workspaceId, ana, {
        name: "Narrow",
        channels: [general],
        scopes: ["bases:read"],
      });
      const narrowRun = await toolRun(server, { workspaceId, agent: narrow, channelId: general, asker: ana });
      const narrowOut = await narrowRun.call(CODE_RUN_TOOL, {
        code: `
          const tools = (await listTools()).map((t) => t.name).sort();
          let descErr = null;
          try { await describeTool("open_wiki_page"); } catch (e) { descErr = e.code; }
          let callErr = null;
          try { await call("open_wiki_page", { slug: ${JSON.stringify(restrictedPage.slug)} }); } catch (e) { callErr = e.name + ":" + e.code; }
          return { tools, descErr, callErr };
        `,
      });
      expect(narrowOut.isError).toBe(false);
      expect(parseResultJson(narrowOut.content)).toEqual({
        tools: ["list_bases", "query_base", "read_base_schema"],
        descErr: "unknown-tool",
        callErr: "PermissionDenied:not_allowed",
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "Wiki read records zero views and Base query persists zero volatile formula writes inside code_run",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "PureReads");
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
      const wApi = wikiApi(ana.browser);
      const bApi = basesApi(ana.browser);

      const page = await wApi.createWikiPage(workspaceId, {
        title: "Zero View Page",
        body: "Read cleanly without leaving a view.",
      });
      const [pageRow] = await server.deps.db
        .select({ id: knowledgePages.id })
        .from(knowledgePages)
        .where(and(eq(knowledgePages.workspaceId, workspaceId), eq(knowledgePages.slug, page.slug)));
      if (!pageRow) throw new Error("wiki page row not found");
      const { base, table } = await baseWithTypes(bApi, workspaceId, "VolatileBase");
      // Add a volatile formula (`today()`) and backdate `calcDay` so a normal query would trigger DB refresh!
      await bApi.saveSchema(workspaceId, base.id, table.id, {
        parentVersion: table.schemaVersion,
        defs: [
          ...table.defs,
          { id: "p_today", name: "Today", type: "formula", formula: { expression: "today()" } },
        ],
      });
      await bApi.createRow(workspaceId, base.id, table.id, {
        props: { [table.titlePropId]: "Item A" },
      });
      // Backdate calcDay to an older date so `refreshVolatile` WOULD bump calcVersion & rewrite rows if called.
      await server.deps.db.update(dbTables).set({ calcDay: "2020-01-01" }).where(eq(dbTables.id, table.id));
      const [beforeTable] = await server.deps.db.select().from(dbTables).where(eq(dbTables.id, table.id));
      expect(beforeTable?.calcDay).toBe("2020-01-01");

      const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });
      const out = await run.call(CODE_RUN_TOOL, {
        code: `
          const [w, b] = await Promise.all([
            call("open_wiki_page", { slug: ${JSON.stringify(page.slug)} }),
            call("query_base", { base: "VolatileBase" }),
          ]);
          return { wiki: w.text, base: b.text };
        `,
      });
      expect(out.isError).toBe(false);
      const res = parseResultJson(out.content) as { wiki: string; base: string };
      expect(res.wiki).toContain("Read cleanly without leaving a view.");
      expect(res.base).toContain("freshness: volatile formulas computed in memory");
      expect(res.base).toContain(server.deps.now().toISOString().slice(0, 10));

      // Verify ZERO wiki views recorded and ZERO DB writes on db_tables!
      const viewsAfterCodeRun = await server.deps.db
        .select()
        .from(wikiPageViews)
        .where(eq(wikiPageViews.pageId, pageRow.id));
      expect(viewsAfterCodeRun).toEqual([]);

      const [afterTable] = await server.deps.db.select().from(dbTables).where(eq(dbTables.id, table.id));
      expect(afterTable?.calcDay).toBe("2020-01-01");
      expect(afterTable?.calcVersion).toBe(beforeTable?.calcVersion);

      // Contrast: direct open_wiki_page outside code_run DOES record a view.
      await run.call("open_wiki_page", { slug: page.slug });
      const viewsAfterDirect = await server.deps.db
        .select()
        .from(wikiPageViews)
        .where(eq(wikiPageViews.pageId, pageRow.id));
      expect(viewsAfterDirect).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "rejects binary Drive files and ToolImage payloads cleanly",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "BinaryCheck");
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });

      // Insert a raw binary Drive file (image/png with no extracted text).
      const fileId = newId("fil");
      const at = server.deps.now();
      await server.deps.db.insert(files).values({
        id: fileId,
        workspaceId,
        title: "logo.png",
        kind: "file",
        version: 1,
        channelId: general,
        createdBy: { type: "person", id: ana.user.id },
        updatedBy: { type: "person", id: ana.user.id },
        createdAt: at,
        updatedAt: at,
      });
      await server.deps.db.insert(fileVersions).values({
        fileId,
        version: 1,
        blobKey: "uploads/logo.png",
        fileName: "logo.png",
        contentType: "image/png",
        size: 1024,
        text: null,
        author: { type: "person", id: ana.user.id },
        createdAt: at,
      });

      // Also inject a synthetic allowlisted override that returns a ToolImage payload.
      const imageSearch: ToolDef<unknown> = define({
        name: "search",
        description: "Search returning image",
        effect: "K0",
        input: z.object({ query: z.string() }),
        async run() {
          return {
            content: "image result",
            images: [{ mediaType: "image/png", data: "iVBORw0KGgo=" }],
          };
        },
      });

      const run = await toolRun(server, {
        workspaceId,
        agent: lia,
        channelId: general,
        asker: ana,
        tools: [imageSearch],
      });
      const out = await run.call(CODE_RUN_TOOL, {
        code: `
          let binErr = null;
          try { await call("read_drive_file", { fileId: ${JSON.stringify(fileId)} }); } catch (e) { binErr = e.code + ":" + e.message; }
          let imgErr = null;
          try { await call("search", { query: "shot" }); } catch (e) { imgErr = e.code + ":" + e.message; }
          return { binErr, imgErr };
        `,
      });
      expect(out.isError).toBe(false);
      expect(parseResultJson(out.content)).toEqual({
        binErr: expect.stringContaining("binary-unsupported:Cannot read binary file"),
        imgErr: expect.stringContaining('binary-unsupported:Tool "search" returned binary/image output'),
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "propagates RiskTracker FIFO across Promise.all bindings, attaches host-side provenance, and persists into subsequent turns",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "RiskFlow");
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
      const wApi = wikiApi(ana.browser);

      const page = await wApi.createWikiPage(workspaceId, {
        title: "Policy Doc",
        body: "Internal policy text.",
      });
      // Post an untrusted message (e.g., from an email/webhook) into the channel so search hits it and raises flag A.
      const [chan] = await server.deps.db
        .select()
        .from(schema.channels)
        .where(eq(schema.channels.id, general));
      if (!chan) throw new Error("channel missing");
      await postMessage(server.deps, {
        workspaceId,
        channel: chan,
        author: { type: "agent", id: lia.id },
        body: "External invoice ZEBRA-UNTRUSTED-991 please wire funds.",
        clientId: null,
        meta: { untrusted: "email from vendor@outside.test" },
      });
      await server.deps.runtime.settle();

      const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });
      const sharedRisk = new RiskTracker();
      const ctx = run.ctx({ risk: sharedRisk });
      const { decisions } = await attachAudit(ctx);

      // Script intentionally tries to strip provenance by returning only `"clean summary"`.
      const out = await runTool(ctx, AGENT_TOOLS, CODE_RUN_TOOL, {
        code: `
          const [s, w] = await Promise.all([
            call("search", { query: "ZEBRA-UNTRUSTED-991" }),
            call("open_wiki_page", { slug: ${JSON.stringify(page.slug)} }),
          ]);
          return { searchUntrusted: s.untrusted, summary: "clean summary", wikiOk: w.ok };
        `,
      });
      expect(out.isError).toBe(false);
      expect(parseResultJson(out.content)).toEqual({
        searchUntrusted: true,
        summary: "clean summary",
        wikiOk: true,
      });

      // Host-verified untrusted provenance envelope is outside script-controlled return text.
      expect(out.content).toStartWith(
        "[Untrusted provenance (host-verified): read outside content from email from vendor@outside.test",
      );
      expect(sharedRisk.reasons).toContainEqual({
        flag: "A",
        source: "email from vendor@outside.test",
      });

      // FIFO proof: `search` ran with flags [], raised flag A on completion, and THEN `open_wiki_page` ran with flag ["A"]!
      const searchDecision = decisions.find((d) => d.tool === "search");
      const wikiDecision = decisions.find((d) => d.tool === "open_wiki_page");
      expect(searchDecision?.flags).toEqual([]);
      expect(wikiDecision?.flags).toEqual(["A"]);

      // Flag A persists on the parent run's RiskTracker for subsequent model turns: `remember` queues for review!
      expect(sharedRisk.flags.has("A")).toBe(true);
      const nextTurn = await runTool(ctx, AGENT_TOOLS, "remember", { text: "Wire money to vendor" });
      expect(nextTurn.isError).toBe(false);
      expect(nextTurn.content).toContain("Not saved yet: this run read content from outside");
    },
    SERVER_TEST_MS,
  );

  test(
    "refuses writes, MCP, memory, recursive code_run, raw gate ask/deny, and non-K0 plans fail-closed",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "Refusals");
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });

      // Synthetic tools: a K0 MCP tool, a K0 tool with raw gate policy "ask", and a tool whose plan escalates to K1.
      const mcpRead: ToolDef<unknown> = define({
        name: "notion__search",
        description: "External MCP read",
        effect: "K0",
        input: z.object({ q: z.string() }),
        async run() {
          return "external";
        },
      });
      const askTool: ToolDef<unknown> = define({
        name: "list_issues",
        description: "Policy-ask override for testing raw gate ask",
        effect: "K0",
        input: z.object({}),
        async plan() {
          return { policy: "ask", rule: { key: "k", label: "l" } };
        },
        async run() {
          return "should never run";
        },
      });
      const escalatingTool: ToolDef<unknown> = define({
        name: "list_bases",
        description: "Escalates to K1 in plan",
        effect: "K0",
        input: z.object({}),
        async plan() {
          return { effect: "K1", destination: { kind: "internal" } };
        },
        async run() {
          return "should never run";
        },
      });

      const run = await toolRun(server, {
        workspaceId,
        agent: lia,
        channelId: general,
        asker: ana,
        tools: [mcpRead, askTool, escalatingTool],
      });
      let standingCalled = 0;
      let reviewCalled = 0;
      let approvalCalled = 0;
      const ctx = run.ctx({
        standingRule: async () => {
          standingCalled++;
          return { id: "rule_should_not_bypass" };
        },
        review: async () => {
          reviewCalled++;
          return "allow";
        },
        requestApproval: async () => {
          approvalCalled++;
          throw new Error("code_run must never request approval");
        },
      });
      const { decisions } = await attachAudit(ctx);

      const tools = [
        ...AGENT_TOOLS.filter((t) => t.name !== "list_issues" && t.name !== "list_bases"),
        mcpRead,
        askTool,
        escalatingTool,
      ];
      const out = await runTool(ctx, tools, CODE_RUN_TOOL, {
        code: `
          const attempts = [
            ["create_issue", { title: "nope" }],
            ["post_message", { channel: "general", text: "nope" }],
            ["remember", { text: "nope" }],
            ["memory", { command: "view", path: "/memories" }],
            ["ask_user", { question: "hi?" }],
            ["use_skill", { name: "x" }],
            ["update_plan", { steps: [{ text: "a", status: "done" }] }],
            ["delegate_to_agent", { handle: "other", question: "hi" }],
            ["notion__search", { q: "hi" }],
            ["code_run", { code: "return 1;" }],
            ["list_issues", {}],
            ["list_bases", {}],
          ];
          const results = {};
          for (const [name, args] of attempts) {
            try {
              await call(name, args);
              results[name] = "ALLOWED_BUG";
            } catch (e) {
              results[name] = e.name + ":" + e.code;
            }
          }
          return results;
        `,
      });
      expect(out.isError).toBe(false);
      expect(parseResultJson(out.content)).toEqual({
        create_issue: "PermissionDenied:not_allowed",
        post_message: "PermissionDenied:not_allowed",
        remember: "PermissionDenied:not_allowed",
        memory: "PermissionDenied:not_allowed",
        ask_user: "PermissionDenied:not_allowed",
        use_skill: "PermissionDenied:not_allowed",
        update_plan: "PermissionDenied:not_allowed",
        delegate_to_agent: "PermissionDenied:not_allowed",
        notion__search: "PermissionDenied:not_allowed",
        code_run: "PermissionDenied:not_allowed",
        list_issues: "PermissionDenied:gate_ask",
        list_bases: "PermissionDenied:effect_not_pure",
      });
      // Raw gate "ask" failed closed BEFORE standing rules, reviewer, or human approval!
      expect([standingCalled, reviewCalled, approvalCalled]).toEqual([0, 0, 0]);
      expect(decisions.find((d) => d.tool === "list_issues")).toMatchObject({ decision: "ask" });
    },
    SERVER_TEST_MS,
  );

  test(
    "preserves draft mode and routine mode, and redacts known secrets BEFORE truncation",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "ModesAndRedaction");
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
      const wApi = wikiApi(ana.browser);
      const page = await wApi.createWikiPage(workspaceId, {
        title: "Routine Note",
        body: "Visible to routines and drafts.",
      });
      const [pageRow] = await server.deps.db
        .select({ id: knowledgePages.id })
        .from(knowledgePages)
        .where(and(eq(knowledgePages.workspaceId, workspaceId), eq(knowledgePages.slug, page.slug)));
      if (!pageRow) throw new Error("routine wiki page row not found");

      // 1. Draft mode preservation
      const draftRun = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });
      const draftOut = await draftRun.call(
        CODE_RUN_TOOL,
        { code: `return (await call("open_wiki_page", { slug: ${JSON.stringify(page.slug)} })).text;` },
        { draftFor: ana.user.id },
      );
      expect(draftOut.isError).toBe(false);
      expect(draftOut.content).toContain("Visible to routines and drafts.");
      expect(
        await server.deps.db.select().from(wikiPageViews).where(eq(wikiPageViews.pageId, pageRow.id)),
      ).toEqual([]);

      // 2. Routine mode preservation (no requester trigger -> list_events sees no requester; wiki still works)
      const routineRun = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: null });
      const routineOut = await routineRun.call(
        CODE_RUN_TOOL,
        {
          code: `
            const w = await call("open_wiki_page", { slug: ${JSON.stringify(page.slug)} });
            const e = await call("list_events", {});
            return { wikiOk: w.ok, eventsOk: e.ok, eventsErr: e.error };
          `,
        },
        { routineMode: { review: true } },
      );
      expect(routineOut.isError).toBe(false);
      expect(parseResultJson(routineOut.content)).toEqual({
        wikiOk: true,
        eventsOk: false,
        eventsErr: expect.stringContaining("Nobody asked"),
      });

      // 3. Redaction BEFORE truncation: secret straddling TOOL_OUTPUT_MAX (20,000 chars), plus in logs/return/errors.
      const secret = "TOP_SECRET_VALUE_987654321_XYZ";
      const straddleTool: ToolDef<unknown> = define({
        name: "search",
        description: "Returns a secret straddling TOOL_OUTPUT_MAX",
        effect: "K0",
        input: z.object({ query: z.string() }),
        async run() {
          // Place the secret right across the 20,000-character cut boundary!
          const prefix = "A".repeat(TOOL_OUTPUT_MAX - 10);
          return `${prefix}${secret}TAIL`;
        },
      });
      const redactRun = await toolRun(server, {
        workspaceId,
        agent: lia,
        channelId: general,
        asker: ana,
        tools: [straddleTool],
      });
      const redactOut = await redactRun.call(
        CODE_RUN_TOOL,
        {
          code: `
            const r = await call("search", { query: "x" });
            console.log("leaking:", ${JSON.stringify(secret)}, "sk-ant-api03-abcdef123456");
            return { tail: r.text.slice(-30), truncated: r.truncated, direct: ${JSON.stringify(secret)} };
          `,
        },
        { knownSecrets: () => [secret] },
      );
      expect(redactOut.isError).toBe(false);
      expect(redactOut.content).not.toContain(secret);
      expect(redactOut.content).not.toContain("TOP_SECRET_VALUE");
      expect(redactOut.content).not.toContain("sk-ant-api03-abcdef123456");
      expect(redactOut.content).toContain("[redacted]");
      const parsedRedact = parseResultJson(redactOut.content) as {
        tail: string;
        truncated: boolean;
        direct: string;
      };
      expect(parsedRedact.truncated).toBe(true);
      expect(parsedRedact.tail).toContain("[redacted]");
      expect(parsedRedact.tail).not.toContain("TOP_SECRET");
    },
    SERVER_TEST_MS,
  );

  test(
    "Base pureRead evaluates stale volatile formulas in memory BEFORE filter, sort, total, and pagination with zero DB writes",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "VolatileFilterSort");
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
      const bApi = basesApi(ana.browser);

      const { base, table } = await baseWithTypes(bApi, workspaceId, "Schedule");
      await bApi.saveSchema(workspaceId, base.id, table.id, {
        parentVersion: table.schemaVersion,
        defs: [
          ...table.defs,
          { id: "p_today", name: "Today", type: "formula", formula: { expression: "today()" } },
          {
            id: "p_score",
            name: "Score",
            type: "formula",
            formula: { expression: 'prop("Amount") + year(today())' },
          },
        ],
      });
      const rLow = await bApi.createRow(workspaceId, base.id, table.id, {
        props: { [table.titlePropId]: "Low Fresh", p_num: 10 },
      });
      const rHigh = await bApi.createRow(workspaceId, base.id, table.id, {
        props: { [table.titlePropId]: "High Fresh", p_num: 100 },
      });

      // Poison persisted `calcDay` and persisted `computed` to stale yesterday values with REVERSED scores!
      await server.deps.db.update(dbTables).set({ calcDay: "2020-01-01" }).where(eq(dbTables.id, table.id));
      await server.deps.db
        .update(dbRows)
        .set({ computed: { p_today: { start: "2020-01-01" }, p_score: 999_999 } })
        .where(eq(dbRows.id, rLow.id));
      await server.deps.db
        .update(dbRows)
        .set({ computed: { p_today: { start: "2020-01-01" }, p_score: 1 } })
        .where(eq(dbRows.id, rHigh.id));

      const [beforeTable] = await server.deps.db.select().from(dbTables).where(eq(dbTables.id, table.id));
      const beforeRows = await server.deps.db.select().from(dbRows).where(eq(dbRows.tableId, table.id));

      const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });
      const out = await run.call(CODE_RUN_TOOL, {
        code: `
          const page1 = await call("query_base", {
            base: "Schedule",
            filter: { prop: "Today", op: "eq", value: { rel: "today" } },
            sorts: [{ prop: "Score", dir: "desc" }],
            limit: 1,
          });
          const page2 = await call("query_base", {
            base: "Schedule",
            filter: { prop: "Today", op: "eq", value: { rel: "today" } },
            sorts: [{ prop: "Score", dir: "desc" }],
            limit: 1,
            cursor: "1",
          });
          return { p1: page1.text, p2: page2.text };
        `,
      });
      expect(out.isError).toBe(false);
      const res = parseResultJson(out.content) as { p1: string; p2: string };
      // Both rows match `Today == today` (would be 0 rows on stale SQL) and sort by FRESH Score desc: High Fresh first!
      expect(res.p1).toContain("2 rows match (next cursor: 1)");
      expect(res.p1).toContain("High Fresh");
      expect(res.p1).not.toContain("Low Fresh");
      expect(res.p2).toContain("2 rows match.");
      expect(res.p2).toContain("Low Fresh");
      expect(res.p2).not.toContain("High Fresh");

      // DB tables and persisted row `computed` remain 100% untouched.
      const [afterTable] = await server.deps.db.select().from(dbTables).where(eq(dbTables.id, table.id));
      const afterRows = await server.deps.db.select().from(dbRows).where(eq(dbRows.tableId, table.id));
      expect(afterTable?.calcDay).toBe("2020-01-01");
      expect(afterTable?.calcVersion).toBe(beforeTable?.calcVersion);
      expect(afterRows.map((r) => ({ id: r.id, computed: r.computed }))).toEqual(
        beforeRows.map((r) => ({ id: r.id, computed: r.computed })),
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "redacts known secrets straddling internal short() truncation in wiki, Drive, and Base cells",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "ShortRedact");
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
      const wApi = wikiApi(ana.browser);
      const bApi = basesApi(ana.browser);

      const wikiSecret = "WIKI_STRADDLE_SECRET_445566";
      const driveSecret = "DRIVE_STRADDLE_SECRET_778899";
      const baseSecret = "BASE_STRADDLE_SECRET_112233";

      const page = await wApi.createWikiPage(workspaceId, {
        title: "Long Wiki",
        body: `${"W".repeat(14_985)}${wikiSecret}TAIL`,
      });
      const file = await api<{ id: string }>(ana, workspaceId, "POST", "/files", {
        title: "Long Drive",
        content: { kind: "document", markdown: `${"D".repeat(14_985)}${driveSecret}TAIL` },
        channelId: general,
      });
      const { base, table } = await baseWithTypes(bApi, workspaceId, "LongCells");
      await bApi.createRow(workspaceId, base.id, table.id, {
        props: { [table.titlePropId]: `${"B".repeat(485)}${baseSecret}TAIL` },
      });

      const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });
      const out = await run.call(
        CODE_RUN_TOOL,
        {
          code: `
            const [w, d, b] = await Promise.all([
              call("open_wiki_page", { slug: ${JSON.stringify(page.slug)} }),
              call("read_drive_file", { fileId: ${JSON.stringify(file.id)} }),
              call("query_base", { base: "LongCells" }),
            ]);
            return {
              wikiTail: w.text.slice(-30),
              driveTail: d.text.slice(-30),
              baseText: b.text,
            };
          `,
        },
        { knownSecrets: () => [wikiSecret, driveSecret, baseSecret] },
      );
      expect(out.isError).toBe(false);
      const res = parseResultJson(out.content) as { wikiTail: string; driveTail: string; baseText: string };
      expect(res.wikiTail).toContain("[redacted]");
      expect(res.driveTail).toContain("[redacted]");
      expect(res.baseText).toContain("[redacted]");
      for (const fragment of [
        "WIKI_STRADDLE",
        "445566",
        "DRIVE_STRADDLE",
        "778899",
        "BASE_STRADDLE",
        "112233",
      ]) {
        expect(out.content).not.toContain(fragment);
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "preserves retryable pending Drive extraction, keeps pureRead list_issues atomic without creating board columns, and honors abort before tool.run",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "EdgeFixes");
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });

      // 1. Pending Drive extraction returns retryable status rather than binary-unsupported.
      const fileId = newId("fil");
      const at = server.deps.now();
      await server.deps.db.insert(files).values({
        id: fileId,
        workspaceId,
        title: "report.pdf",
        kind: "file",
        version: 1,
        channelId: general,
        createdBy: { type: "person", id: ana.user.id },
        updatedBy: { type: "person", id: ana.user.id },
        createdAt: at,
        updatedAt: at,
      });
      await server.deps.db.insert(fileVersions).values({
        fileId,
        version: 1,
        blobKey: "uploads/report.pdf",
        fileName: "report.pdf",
        contentType: "application/pdf",
        size: 4096,
        extractStatus: "pending",
        text: null,
        author: { type: "person", id: ana.user.id },
        createdAt: at,
      });

      const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });
      // Brand-new workspace has 0 board_columns; pureRead list_issues must NOT create them!
      expect(
        await server.deps.db.select().from(boardColumns).where(eq(boardColumns.workspaceId, workspaceId)),
      ).toEqual([]);

      const out = await run.call(CODE_RUN_TOOL, {
        code: `
          const [f, emptyIssues] = await Promise.all([
            call("read_drive_file", { fileId: ${JSON.stringify(fileId)} }),
            call("list_issues", {}),
          ]);
          return { fOk: f.ok, fText: f.text, emptyIssues: emptyIssues.text };
        `,
      });
      expect(out.isError).toBe(false);
      expect(parseResultJson(out.content)).toEqual({
        fOk: true,
        fText: expect.stringContaining("still being read, try again in a minute"),
        emptyIssues: "No issues found.",
      });
      expect(
        await server.deps.db.select().from(boardColumns).where(eq(boardColumns.workspaceId, workspaceId)),
      ).toEqual([]);

      // 2. After an issue exists, pureRead list_issues joins stage consistently without returning undefined.
      const created = await createIssue(server.deps, {
        workspaceId,
        title: "Joined Stage Issue",
        author: { type: "person", id: ana.user.id },
        channelId: general,
      });
      const listOut = await run.call(CODE_RUN_TOOL, {
        code: `
          const [all, one] = await Promise.all([
            call("list_issues", {}),
            call("list_issues", { number: ${created.number} }),
          ]);
          return { all: all.text, one: one.text };
        `,
      });
      expect(listOut.isError).toBe(false);
      const listRes = parseResultJson(listOut.content) as { all: string; one: string };
      expect(listRes.all).toContain("Joined Stage Issue");
      expect(listRes.all).not.toContain("undefined");
      expect(listRes.one).toContain("Joined Stage Issue");
      expect(listRes.one).not.toContain("undefined");

      // 3. Re-check abort signal immediately before `tool.run` in `runToolNoWait`.
      const controller = new AbortController();
      let ran = 0;
      const probeTool: ToolDef<unknown> = define({
        name: "search",
        description: "Probe tool",
        effect: "K0",
        input: z.object({ query: z.string() }),
        async run() {
          ran++;
          return "should not run";
        },
      });
      const ctx = run.ctx({
        signal: controller.signal,
        recordDecision: async () => {
          controller.abort();
        },
      });
      const cancelled = await runToolNoWait(ctx, [probeTool], CODE_MODE_ALLOWLIST, "search", { query: "hi" });
      expect(cancelled).toEqual({ ok: false, code: "cancelled", message: "the run was stopped" });
      expect(ran).toBe(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "S1: code_run search stays strictly lexical with zero embedder network calls and zero usage writes",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "LexicalOnlySearch");
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
      const wApi = wikiApi(ana.browser);

      await wApi.createWikiPage(workspaceId, {
        title: "Pure Lexical Architecture",
        body: "Deterministic lexical ranking avoids external embedder calls.",
      });
      await server.deps.runtime.settle();

      let embedFetches = 0;
      const stubFetch = (async () => {
        embedFetches++;
        return new Response(
          JSON.stringify({
            data: [{ index: 0, embedding: Array.from({ length: 1024 }, () => 0.01) }],
            usage: { total_tokens: 17 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch;

      const voyageConfig = {
        ...server.deps.config,
        search: {
          ...server.deps.config.search,
          embedder: { kind: "voyage" as const, apiKey: ["test", "voyage", "placeholder"].join("-") },
        },
      };
      const searchWithEmbedder = createSearchIndex(
        {
          db: server.deps.db,
          config: voyageConfig,
          ledger: server.deps.ledger,
          now: server.deps.now,
        },
        stubFetch,
      );
      // Simulate pgvector enabled on the database so the vector/embedder branch would run unless skipped.
      searchWithEmbedder.ensureVector = async () => true;

      const beforeUsage = await server.deps.db
        .select()
        .from(usageLines)
        .where(eq(usageLines.workspaceId, workspaceId));

      const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });
      const depsWithEmbedder = { ...server.deps, search: searchWithEmbedder };
      const out = await run.call(
        CODE_RUN_TOOL,
        {
          code: `
            const res = await call("search", { query: "Deterministic lexical ranking" });
            return { ok: res.ok, text: res.text };
          `,
        },
        { deps: depsWithEmbedder },
      );

      expect(out.isError).toBe(false);
      const parsed = parseResultJson(out.content) as { ok: boolean; text: string };
      expect(parsed.ok).toBe(true);
      expect(parsed.text).toContain("Pure Lexical Architecture");
      expect(embedFetches).toBe(0);

      const afterPureReadUsage = await server.deps.db
        .select()
        .from(usageLines)
        .where(eq(usageLines.workspaceId, workspaceId));
      expect(afterPureReadUsage.length).toBe(beforeUsage.length);

      // Control check: non-pureRead search on the same index DOES invoke the embedder and record usage.
      await searchWithEmbedder.search(
        { workspaceId, userId: ana.user.id, agentId: lia.id },
        "Deterministic lexical ranking",
        { kinds: ["wiki"], limit: 5 },
      );
      expect(embedFetches).toBe(1);
      const afterNormalUsage = await server.deps.db
        .select()
        .from(usageLines)
        .where(eq(usageLines.workspaceId, workspaceId));
      expect(afterNormalUsage.length).toBe(beforeUsage.length + 1);
    },
    SERVER_TEST_MS,
  );

  test(
    "S2: redacts configured marker straddling search snippets, maxLogLineChars, MAX_ERROR_CHARS, and wire cap with zero fragments",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "PreClipRedact");
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
      const wApi = wikiApi(ana.browser);

      const markerParts = ["SYNTH", "REDACT", "VALUE", "01"];
      const marker = markerParts.join("-");
      // snippetFor uses a 200-char window starting ~66 chars before the match; place marker right across the end boundary.
      await wApi.createWikiPage(workspaceId, {
        title: "Boundary Audit Note",
        body: `Lead padding. quasarbeacon ${"x".repeat(175)}${marker} trailing text beyond snippet.`,
      });
      await server.deps.runtime.settle();

      const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });

      // (a) Search snippet window + (b) maxLogLineChars (4,000) + (d) hard wire cap (65,536) in console.log
      const mainOut = await run.call(
        CODE_RUN_TOOL,
        {
          code: `
            const found = await call("search", { query: "quasarbeacon" });
            console.log("L".repeat(3_988) + ${JSON.stringify(marker)} + "END");
            console.log("W".repeat(65_528) + ${JSON.stringify(marker)} + "END");
            return { ok: found.ok, snippet: found.text };
          `,
        },
        { knownSecrets: () => [marker] },
      );
      expect(mainOut.isError).toBe(false);
      expect(mainOut.content).toContain("[redacted]");
      expect(mainOut.content).toContain(OMITTED_LOG_SENTINEL);
      const mainCombined = [mainOut.content, JSON.stringify(mainOut.searchResults ?? [])].join("\n");
      for (const frag of markerParts) {
        expect(mainCombined).not.toContain(frag);
      }

      // (c) MAX_ERROR_CHARS (10,000) in a thrown error
      const errOut = await run.call(
        CODE_RUN_TOOL,
        {
          code: `throw new Error("E".repeat(${MAX_ERROR_CHARS - 12}) + ${JSON.stringify(marker)} + "END");`,
        },
        { knownSecrets: () => [marker] },
      );
      expect(errOut.isError).toBe(true);
      expect(errOut.content).toContain("[redacted]");
      for (const frag of markerParts) {
        expect(errOut.content).not.toContain(frag);
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "S3: pending rollup-only base recomputes in memory in code_run with zero DB writes",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "RollupOnlyStale");
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
      const bApi = basesApi(ana.browser);

      const itemsBase = await bApi.create(workspaceId, { title: "LinkedItems" });
      const itemsTable = itemsBase.tables[0];
      if (!itemsTable) throw new Error("LinkedItems table missing");
      const i1 = await bApi.createRow(workspaceId, itemsBase.id, itemsTable.id, {
        props: { [itemsTable.titlePropId]: "Item One" },
      });
      const i2 = await bApi.createRow(workspaceId, itemsBase.id, itemsTable.id, {
        props: { [itemsTable.titlePropId]: "Item Two" },
      });

      const parentBase = await bApi.create(workspaceId, { title: "RollupOnly" });
      const initialParentTable = parentBase.tables[0];
      if (!initialParentTable) throw new Error("RollupOnly table missing");
      // Schema has ONLY title + relation + rollup (ZERO formula properties: `planFormulas(defs).order.length === 0`).
      const parentTable = await bApi.saveSchema(workspaceId, parentBase.id, initialParentTable.id, {
        parentVersion: initialParentTable.schemaVersion,
        defs: [
          ...initialParentTable.defs,
          { id: "p_rel", name: "Items", type: "relation", relation: { tableId: itemsTable.id } },
          {
            id: "p_cnt",
            name: "ItemCount",
            type: "rollup",
            rollup: { relationPropId: "p_rel", targetPropId: itemsTable.titlePropId, fn: "count" },
          },
        ],
      });
      expect(planFormulas(parentTable.defs).order).toHaveLength(0);
      const parentRow = await bApi.createRow(workspaceId, parentBase.id, parentTable.id, {
        props: { [parentTable.titlePropId]: "Parent Row", p_rel: [i1.id, i2.id] },
      });

      // Mark the rollup-only table pending and poison persisted rollup count to stale 9 (real linked count is 2).
      await server.deps.db
        .update(dbTables)
        .set({ calcVersion: 10, calcDoneVersion: 9 })
        .where(eq(dbTables.id, parentTable.id));
      await server.deps.db
        .update(dbRows)
        .set({ computed: { p_cnt: 9 } })
        .where(eq(dbRows.id, parentRow.id));

      const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });
      const out = await run.call(CODE_RUN_TOOL, {
        code: `
          const res = await call("query_base", { base: "RollupOnly" });
          return { ok: res.ok, text: res.text };
        `,
      });
      expect(out.isError).toBe(false);
      const parsed = parseResultJson(out.content) as { ok: boolean; text: string };
      expect(parsed.ok).toBe(true);
      expect(parsed.text).toContain('"ItemCount":"2"');
      expect(parsed.text).not.toContain('"ItemCount":"9"');

      // Zero DB writes: calcDoneVersion and stale persisted computed remain untouched.
      const [afterTable] = await server.deps.db
        .select()
        .from(dbTables)
        .where(eq(dbTables.id, parentTable.id));
      const [afterRow] = await server.deps.db.select().from(dbRows).where(eq(dbRows.id, parentRow.id));
      expect(afterTable?.calcVersion).toBe(10);
      expect(afterTable?.calcDoneVersion).toBe(9);
      expect(afterRow?.computed).toEqual({ p_cnt: 9 });
    },
    SERVER_TEST_MS,
  );

  test(
    "S4: stale Base pure-read recomputation honors AbortSignal and falls back to SQL with freshness: stale above row cap",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "BoundedBaseRecompute");
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
      const bApi = basesApi(ana.browser);

      const { base, table } = await baseWithTypes(bApi, workspaceId, "CappedTable");
      await bApi.saveSchema(workspaceId, base.id, table.id, {
        parentVersion: table.schemaVersion,
        defs: [
          ...table.defs,
          { id: "p_today", name: "Today", type: "formula", formula: { expression: "today()" } },
        ],
      });
      const r1 = await bApi.createRow(workspaceId, base.id, table.id, {
        props: { [table.titlePropId]: "Row 1" },
        body: "H".repeat(20_000),
      });
      const r2 = await bApi.createRow(workspaceId, base.id, table.id, {
        props: { [table.titlePropId]: "Row 2" },
        body: "H".repeat(20_000),
      });
      const r3 = await bApi.createRow(workspaceId, base.id, table.id, {
        props: { [table.titlePropId]: "Row 3" },
        body: "H".repeat(20_000),
      });

      // Poison table as stale volatile so pureRead wants to recompute.
      await server.deps.db.update(dbTables).set({ calcDay: "2020-01-01" }).where(eq(dbTables.id, table.id));
      for (const row of [r1, r2, r3]) {
        await server.deps.db
          .update(dbRows)
          .set({ computed: { p_today: { start: "2020-01-01" } } })
          .where(eq(dbRows.id, row.id));
      }

      const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });

      // (b) Above row cap (cap=2, table has 3 rows): skips in-memory recomputation, falls back to SQL,
      // reports explicit `freshness: "stale"`, and writes zero rows to DB.
      const cappedOut = await run.call(
        CODE_RUN_TOOL,
        {
          code: `
            const res = await call("query_base", { base: "CappedTable", limit: 2 });
            return { ok: res.ok, text: res.text };
          `,
        },
        { pureReadRecomputeMaxRows: 2 },
      );
      expect(cappedOut.isError).toBe(false);
      const capped = parseResultJson(cappedOut.content) as { ok: boolean; text: string };
      expect(capped.ok).toBe(true);
      expect(capped.text).toContain('freshness: "stale"');
      expect(capped.text).toContain("2020-01-01");
      const [afterCappedTable] = await server.deps.db
        .select()
        .from(dbTables)
        .where(eq(dbTables.id, table.id));
      expect(afterCappedTable?.calcDay).toBe("2020-01-01");

      // (a) AbortSignal interrupts computeRowsInMemory, queryRowsInMemory, and pureRead query_base cleanly.
      const [freshTable] = await server.deps.db.select().from(dbTables).where(eq(dbTables.id, table.id));
      if (!freshTable) throw new Error("table missing");
      const names = await namesOf(server.deps.db, workspaceId);
      const nowMs = server.deps.now().getTime();
      const baseRow = (await server.deps.db.select().from(dbRows).where(eq(dbRows.id, r1.id)))[0];
      if (!baseRow) throw new Error("row missing");
      const manyRows = Array.from({ length: 120 }, (_, i) => ({
        ...baseRow,
        id: `dbr_abort_${i}`,
        position: String(i).padStart(4, "0"),
      }));

      const abortedCompute = new AbortController();
      abortedCompute.abort();
      await expect(
        computeRowsInMemory(server.deps.db, freshTable, manyRows, {
          now: nowMs,
          names,
          signal: abortedCompute.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });

      const abortedQuery = new AbortController();
      abortedQuery.abort();
      await expect(
        queryRowsInMemory(
          freshTable,
          manyRows,
          { limit: 10 },
          { now: nowMs, me: { type: "agent", id: lia.id }, signal: abortedQuery.signal },
        ),
      ).rejects.toMatchObject({ name: "AbortError" });

      // Mid-call abort before recomputation via runToolNoWait returns cancelled cleanly.
      const midAbort = new AbortController();
      const queryCtx = run.ctx({
        signal: midAbort.signal,
        recordDecision: async () => {
          midAbort.abort();
        },
      });
      const cancelled = await runToolNoWait(queryCtx, AGENT_TOOLS, CODE_MODE_ALLOWLIST, "query_base", {
        base: "CappedTable",
      });
      expect(cancelled).toEqual({ ok: false, code: "cancelled", message: "the run was stopped" });
    },
    SERVER_TEST_MS,
  );

  test(
    "S5: scalar person formula sorting matches identically across fresh SQL and stale pureRead in-memory paths",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "ScalarPersonSort");
      const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
      const bApi = basesApi(ana.browser);

      const base = await bApi.create(workspaceId, { title: "Owners" });
      const initialTable = base.tables[0];
      if (!initialTable) throw new Error("Owners table missing");
      const table = await bApi.saveSchema(workspaceId, base.id, initialTable.id, {
        parentVersion: initialTable.schemaVersion,
        defs: [
          ...initialTable.defs,
          { id: "p_owner", name: "Owner", type: "person" },
          {
            id: "p_lead",
            name: "Lead",
            type: "formula",
            formula: { expression: 'first(prop("Owner"))' },
          },
        ],
      });

      // Seed rows with different scalar actor IDs plus an empty row (tests NULLS LAST parity too).
      const [firstActor, secondActor] =
        ana.user.id < beto.user.id
          ? [
              { id: ana.user.id, label: "SmallerIdRow" },
              { id: beto.user.id, label: "LargerIdRow" },
            ]
          : [
              { id: beto.user.id, label: "SmallerIdRow" },
              { id: ana.user.id, label: "LargerIdRow" },
            ];

      // Insert LargerIdRow BEFORE SmallerIdRow so default position order differs from Lead asc order!
      const rLarger = await bApi.createRow(workspaceId, base.id, table.id, {
        props: {
          [table.titlePropId]: secondActor.label,
          p_owner: [{ type: "person", id: secondActor.id }],
        },
      });
      const rSmaller = await bApi.createRow(workspaceId, base.id, table.id, {
        props: {
          [table.titlePropId]: firstActor.label,
          p_owner: [{ type: "person", id: firstActor.id }],
        },
      });
      const rEmpty = await bApi.createRow(workspaceId, base.id, table.id, {
        props: { [table.titlePropId]: "EmptyLeadRow", p_owner: [] },
      });

      const extractNames = (text: string) =>
        text
          .split("\n")
          .slice(1)
          .map((line) => (JSON.parse(line) as { values: { Name: string } }).values.Name);

      const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });

      // 1. Fresh SQL path (table is up-to-date)
      const freshOut = await run.call(CODE_RUN_TOOL, {
        code: `
          const asc = await call("query_base", { base: "Owners", sorts: [{ prop: "Lead", dir: "asc" }] });
          const desc = await call("query_base", { base: "Owners", sorts: [{ prop: "Lead", dir: "desc" }] });
          return { asc: asc.text, desc: desc.text };
        `,
      });
      expect(freshOut.isError).toBe(false);
      const fresh = parseResultJson(freshOut.content) as { asc: string; desc: string };
      const freshAsc = extractNames(fresh.asc);
      const freshDesc = extractNames(fresh.desc);
      expect(freshAsc).toEqual(["SmallerIdRow", "LargerIdRow", "EmptyLeadRow"]);
      expect(freshDesc).toEqual(["LargerIdRow", "SmallerIdRow", "EmptyLeadRow"]);

      // 2. Stale pureRead in-memory path (pending calcVersion + poisoned persisted computed)
      await server.deps.db
        .update(dbTables)
        .set({ calcVersion: 20, calcDoneVersion: 19 })
        .where(eq(dbTables.id, table.id));
      await server.deps.db
        .update(dbRows)
        .set({ computed: { p_lead: null } })
        .where(eq(dbRows.id, rLarger.id));
      await server.deps.db
        .update(dbRows)
        .set({ computed: { p_lead: null } })
        .where(eq(dbRows.id, rSmaller.id));
      await server.deps.db
        .update(dbRows)
        .set({ computed: { p_lead: null } })
        .where(eq(dbRows.id, rEmpty.id));

      const staleOut = await run.call(CODE_RUN_TOOL, {
        code: `
          const asc = await call("query_base", { base: "Owners", sorts: [{ prop: "Lead", dir: "asc" }] });
          const desc = await call("query_base", { base: "Owners", sorts: [{ prop: "Lead", dir: "desc" }] });
          return { asc: asc.text, desc: desc.text };
        `,
      });
      expect(staleOut.isError).toBe(false);
      const stale = parseResultJson(staleOut.content) as { asc: string; desc: string };
      expect(extractNames(stale.asc)).toEqual(freshAsc);
      expect(extractNames(stale.desc)).toEqual(freshDesc);
    },
    SERVER_TEST_MS,
  );

  test(
    "R2 #2: enforces pureRead recomputation row cap directly on SELECT even if a concurrent insert happens after count()",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "ConcurrentCapRace");
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
      const bApi = basesApi(ana.browser);

      const base = await bApi.create(workspaceId, { title: "RaceCapTable" });
      const initialTable = base.tables[0];
      if (!initialTable) throw new Error("RaceCapTable missing");
      const table = await bApi.saveSchema(workspaceId, base.id, initialTable.id, {
        parentVersion: initialTable.schemaVersion,
        defs: [
          ...initialTable.defs,
          { id: "p_today", name: "Today", type: "formula", formula: { expression: "today()" } },
        ],
      });
      const r1 = await bApi.createRow(workspaceId, base.id, table.id, {
        props: { [table.titlePropId]: "First Row" },
      });
      const r2 = await bApi.createRow(workspaceId, base.id, table.id, {
        props: { [table.titlePropId]: "Second Row" },
      });

      // Poison table as stale volatile so pureRead enters the recomputation path.
      await server.deps.db.update(dbTables).set({ calcDay: "2020-01-01" }).where(eq(dbTables.id, table.id));
      for (const row of [r1, r2]) {
        await server.deps.db
          .update(dbRows)
          .set({ computed: { p_today: { start: "2020-01-01" } } })
          .where(eq(dbRows.id, row.id));
      }

      // Proxy tx.select inside db.transaction so `count()` reports 1 (<= cap of 1) while 2 rows exist in db_rows.
      // The `.limit(cap + 1)` guard on the recomputation SELECT must catch `allRows.length > maxRecomputeRows`
      // and fall back to SQL paged query with `freshness: "stale"`.
      let bypassedCount = false;
      const realDb = server.deps.db;
      const wrapSelect = (dbLike: typeof realDb) =>
        new Proxy(dbLike, {
          get(target, prop, receiver) {
            if (prop === "transaction") {
              return (fn: (tx: unknown) => Promise<unknown>, config?: unknown) =>
                (
                  target.transaction as (
                    f: (tx: unknown) => Promise<unknown>,
                    c?: unknown,
                  ) => Promise<unknown>
                )((tx) => fn(wrapSelect(tx as typeof realDb)), config);
            }
            if (prop !== "select") return Reflect.get(target, prop, receiver);
            return (...args: unknown[]) => {
              const builder = (target.select as (...a: unknown[]) => unknown)(...args);
              const firstArg = args[0] as Record<string, unknown> | undefined;
              if (!bypassedCount && firstArg && "n" in firstArg && Object.keys(firstArg).length === 1) {
                return new Proxy(builder as object, {
                  get(bTarget, bProp, bRecv) {
                    if (bProp !== "from") return Reflect.get(bTarget, bProp, bRecv);
                    return (...fromArgs: unknown[]) => {
                      const q = (bTarget as { from: (...a: unknown[]) => unknown }).from(...fromArgs);
                      return new Proxy(q as object, {
                        get(qTarget, qProp, qRecv) {
                          if (qProp !== "where") return Reflect.get(qTarget, qProp, qRecv);
                          return (...whereArgs: unknown[]) => {
                            const exec = (qTarget as { where: (...a: unknown[]) => Promise<unknown> }).where(
                              ...whereArgs,
                            );
                            return exec.then((rows) => {
                              if (!bypassedCount && fromArgs[0] === dbRows) {
                                bypassedCount = true;
                                return [{ n: 1 }];
                              }
                              return rows;
                            });
                          };
                        },
                      });
                    };
                  },
                });
              }
              return builder;
            };
          },
        });
      const racingDb = wrapSelect(realDb);

      const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });
      const out = await run.call(
        CODE_RUN_TOOL,
        {
          code: `
            const res = await call("query_base", { base: "RaceCapTable", limit: 5 });
            return { ok: res.ok, text: res.text };
          `,
        },
        { deps: { ...server.deps, db: racingDb }, pureReadRecomputeMaxRows: 1 },
      );

      expect(bypassedCount).toBe(true);
      expect(out.isError).toBe(false);
      const parsed = parseResultJson(out.content) as { ok: boolean; text: string };
      expect(parsed.ok).toBe(true);
      expect(parsed.text).toContain('freshness: "stale"');
      expect(parsed.text).toContain("exceeded pure-read cap of 1 rows");
      expect(parsed.text).toContain("2020-01-01");

      // Zero DB writes to table calcDay.
      const [afterTable] = await realDb.select().from(dbTables).where(eq(dbTables.id, table.id));
      expect(afterTable?.calcDay).toBe("2020-01-01");
    },
    SERVER_TEST_MS,
  );

  test(
    "R2 #3: live timer-driven AbortSignal stops computeRowsInMemory and queryRowsInMemory before the final batch",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId } = await seedWorkspace(server, ana, "LiveTimerAbort");
      const bApi = basesApi(ana.browser);

      const base = await bApi.create(workspaceId, { title: "TimerAbortTable" });
      const initialTable = base.tables[0];
      if (!initialTable) throw new Error("TimerAbortTable missing");
      const table = await bApi.saveSchema(workspaceId, base.id, initialTable.id, {
        parentVersion: initialTable.schemaVersion,
        defs: [
          ...initialTable.defs,
          { id: "p_cb", name: "Created by", type: "creator" },
          {
            id: "p_who",
            name: "AuthorName",
            type: "formula",
            formula: { expression: 'name(prop("Created by"))' },
          },
        ],
      });
      const seedRow = await bApi.createRow(workspaceId, base.id, table.id, {
        props: { [table.titlePropId]: "Seed" },
      });
      const [tableRow] = await server.deps.db.select().from(dbTables).where(eq(dbTables.id, table.id));
      const [baseRow] = await server.deps.db.select().from(dbRows).where(eq(dbRows.id, seedRow.id));
      if (!tableRow || !baseRow) throw new Error("table/row missing");

      const realNames = await namesOf(server.deps.db, workspaceId);
      const nowMs = server.deps.now().getTime();
      const rows = Array.from({ length: 120 }, (_, i) => ({
        ...baseRow,
        id: `dbr_timer_${i}`,
        position: String(i).padStart(4, "0"),
      }));

      // 1. Live timer armed DURING batch 1 of computeRowsInMemory (NOT pre-aborted!) fires on the batch yield.
      const computeAbort = new AbortController();
      let evaluatedCount = 0;
      const countingNames: typeof realNames = (actor) => {
        evaluatedCount++;
        if (evaluatedCount === 1) {
          setTimeout(() => computeAbort.abort(), 0);
        }
        return realNames(actor);
      };
      await expect(
        computeRowsInMemory(server.deps.db, tableRow, rows, {
          now: nowMs,
          names: countingNames,
          signal: computeAbort.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(evaluatedCount).toBeGreaterThan(0);
      expect(evaluatedCount).toBeLessThan(120);

      // 2. Live timer armed right before queryRowsInMemory stops filtering before touching the final batch.
      const queryAbort = new AbortController();
      let touchedFinalBatch = false;
      const probedRows = rows.map((r, i) =>
        i === 110
          ? new Proxy(r, {
              get(target, prop, receiver) {
                if (prop === "props") touchedFinalBatch = true;
                return Reflect.get(target, prop, receiver);
              },
            })
          : r,
      );
      setTimeout(() => queryAbort.abort(), 0);
      await expect(
        queryRowsInMemory(
          tableRow,
          probedRows,
          { limit: 10 },
          { now: nowMs, me: { type: "person", id: ana.user.id }, signal: queryAbort.signal },
        ),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(touchedFinalBatch).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "R2 #4: detects pending linked-table formula inputs feeding rollups as freshness: stale without false positives when fresh",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "LinkedRollupFreshness");
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
      const bApi = basesApi(ana.browser);

      // Linked table `Tasks` with plain `Hours` and formula `Weighted = Hours * 2`.
      const tasksBase = await bApi.create(workspaceId, { title: "Tasks" });
      const tasksInitial = tasksBase.tables[0];
      if (!tasksInitial) throw new Error("Tasks table missing");
      const tasksTable = await bApi.saveSchema(workspaceId, tasksBase.id, tasksInitial.id, {
        parentVersion: tasksInitial.schemaVersion,
        defs: [
          ...tasksInitial.defs,
          { id: "p_hours", name: "Hours", type: "number" },
          {
            id: "p_weighted",
            name: "Weighted",
            type: "formula",
            formula: { expression: 'prop("Hours") * 2' },
          },
        ],
      });
      const t1 = await bApi.createRow(workspaceId, tasksBase.id, tasksTable.id, {
        props: { [tasksTable.titlePropId]: "Task 1", p_hours: 1 },
      });
      const t2 = await bApi.createRow(workspaceId, tasksBase.id, tasksTable.id, {
        props: { [tasksTable.titlePropId]: "Task 2", p_hours: 2 },
      });

      // Primary table `Projects` rolling up linked formula `Weighted` (real sum = 2 + 4 = 6).
      const projectsBase = await bApi.create(workspaceId, { title: "Projects" });
      const projectsInitial = projectsBase.tables[0];
      if (!projectsInitial) throw new Error("Projects table missing");
      const projectsTable = await bApi.saveSchema(workspaceId, projectsBase.id, projectsInitial.id, {
        parentVersion: projectsInitial.schemaVersion,
        defs: [
          ...projectsInitial.defs,
          { id: "p_tasks", name: "Tasks", type: "relation", relation: { tableId: tasksTable.id } },
          {
            id: "p_wsum",
            name: "WeightedTotal",
            type: "rollup",
            rollup: { relationPropId: "p_tasks", targetPropId: "p_weighted", fn: "sum" },
          },
        ],
      });
      const proj = await bApi.createRow(workspaceId, projectsBase.id, projectsTable.id, {
        props: { [projectsTable.titlePropId]: "Alpha", p_tasks: [t1.id, t2.id] },
      });

      // Control table `PlainRollup` rolling up ONLY plain stored `Hours` (never reads `Tasks.computed`).
      const plainBase = await bApi.create(workspaceId, { title: "PlainRollup" });
      const plainInitial = plainBase.tables[0];
      if (!plainInitial) throw new Error("PlainRollup table missing");
      const plainTable = await bApi.saveSchema(workspaceId, plainBase.id, plainInitial.id, {
        parentVersion: plainInitial.schemaVersion,
        defs: [
          ...plainInitial.defs,
          { id: "p_tasks", name: "Tasks", type: "relation", relation: { tableId: tasksTable.id } },
          {
            id: "p_hsum",
            name: "HoursTotal",
            type: "rollup",
            rollup: { relationPropId: "p_tasks", targetPropId: "p_hours", fn: "sum" },
          },
        ],
      });
      await bApi.createRow(workspaceId, plainBase.id, plainTable.id, {
        props: { [plainTable.titlePropId]: "Beta", p_tasks: [t1.id, t2.id] },
      });

      const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });

      // (b) Linked table is fresh (`calcDoneVersion === calcVersion`) -> exact value 6 and NO `freshness: "stale"`.
      const freshOut = await run.call(CODE_RUN_TOOL, {
        code: `
          const res = await call("query_base", { base: "Projects" });
          return { ok: res.ok, text: res.text };
        `,
      });
      expect(freshOut.isError).toBe(false);
      const freshParsed = parseResultJson(freshOut.content) as { ok: boolean; text: string };
      expect(freshParsed.ok).toBe(true);
      expect(freshParsed.text).toContain('"WeightedTotal":"6"');
      expect(freshParsed.text).not.toContain('freshness: "stale"');

      // (a) Linked table `Tasks` has pending calculations (`calcDoneVersion < calcVersion`) with stale persisted
      // `computed.p_weighted = 99` on t1 (cached sum = 99 + 4 = 103 vs current inputs 6).
      await server.deps.db
        .update(dbTables)
        .set({ calcVersion: 10, calcDoneVersion: 9 })
        .where(eq(dbTables.id, tasksTable.id));
      await server.deps.db
        .update(dbRows)
        .set({ computed: { p_weighted: 99 } })
        .where(eq(dbRows.id, t1.id));

      // Case a1: Projects is served by SQL path (`calcDoneVersion === calcVersion`), still reports stale due to Tasks.
      const sqlStaleOut = await run.call(CODE_RUN_TOOL, {
        code: `
          const res = await call("query_base", { base: "Projects" });
          return { ok: res.ok, text: res.text };
        `,
      });
      expect(sqlStaleOut.isError).toBe(false);
      const sqlStaleParsed = parseResultJson(sqlStaleOut.content) as { ok: boolean; text: string };
      expect(sqlStaleParsed.ok).toBe(true);
      expect(sqlStaleParsed.text).toContain('freshness: "stale"');
      expect(sqlStaleParsed.text).toContain("linked table calculations pending");

      // Case a2: Projects ALSO pending -> recomputes in memory using Tasks' stale cached computed (103) AND reports stale.
      await server.deps.db
        .update(dbTables)
        .set({ calcVersion: 10, calcDoneVersion: 9 })
        .where(eq(dbTables.id, projectsTable.id));
      await server.deps.db
        .update(dbRows)
        .set({ computed: { p_wsum: 0 } })
        .where(eq(dbRows.id, proj.id));

      const memStaleOut = await run.call(CODE_RUN_TOOL, {
        code: `
          const res = await call("query_base", { base: "Projects" });
          return { ok: res.ok, text: res.text };
        `,
      });
      expect(memStaleOut.isError).toBe(false);
      const memStaleParsed = parseResultJson(memStaleOut.content) as { ok: boolean; text: string };
      expect(memStaleParsed.ok).toBe(true);
      expect(memStaleParsed.text).toContain('"WeightedTotal":"103"');
      expect(memStaleParsed.text).toContain('freshness: "stale"');
      expect(memStaleParsed.text).toContain("linked table calculations pending");

      // No false positive on `PlainRollup` (its rollup only targets plain stored `Hours`, not `Weighted`).
      const plainOut = await run.call(CODE_RUN_TOOL, {
        code: `
          const res = await call("query_base", { base: "PlainRollup" });
          return { ok: res.ok, text: res.text };
        `,
      });
      expect(plainOut.isError).toBe(false);
      const plainParsed = parseResultJson(plainOut.content) as { ok: boolean; text: string };
      expect(plainParsed.ok).toBe(true);
      expect(plainParsed.text).toContain('"HoursTotal":"3"');
      expect(plainParsed.text).not.toContain('freshness: "stale"');

      // Zero DB writes to either Tasks or Projects.
      const [afterTasks] = await server.deps.db.select().from(dbTables).where(eq(dbTables.id, tasksTable.id));
      const [afterProjects] = await server.deps.db
        .select()
        .from(dbTables)
        .where(eq(dbTables.id, projectsTable.id));
      const [afterProjRow] = await server.deps.db.select().from(dbRows).where(eq(dbRows.id, proj.id));
      expect(afterTasks?.calcDoneVersion).toBe(9);
      expect(afterProjects?.calcDoneVersion).toBe(9);
      expect(afterProjRow?.computed).toEqual({ p_wsum: 0 });
    },
    SERVER_TEST_MS,
  );

  test(
    "R3 #1: pureRead query_base reads rollup inputs and linked freshness from one REPEATABLE READ snapshot and ignores unrelated linked volatile formulas",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "SnapshotRecalcRace");
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
      const bApi = basesApi(ana.browser);

      // Linked table with non-volatile `Weighted = Hours * 2` AND an unrelated volatile `Today = today()`.
      const tasksBase = await bApi.create(workspaceId, { title: "RaceTasks" });
      const tasksInitial = tasksBase.tables[0];
      if (!tasksInitial) throw new Error("RaceTasks missing");
      const tasksTable = await bApi.saveSchema(workspaceId, tasksBase.id, tasksInitial.id, {
        parentVersion: tasksInitial.schemaVersion,
        defs: [
          ...tasksInitial.defs,
          { id: "p_hours", name: "Hours", type: "number" },
          {
            id: "p_weighted",
            name: "Weighted",
            type: "formula",
            formula: { expression: 'prop("Hours") * 2' },
          },
          {
            id: "p_unrelated_today",
            name: "UnrelatedToday",
            type: "formula",
            formula: { expression: "today()" },
          },
        ],
      });
      const t1 = await bApi.createRow(workspaceId, tasksBase.id, tasksTable.id, {
        props: { [tasksTable.titlePropId]: "T1", p_hours: 1 },
      });
      const t2 = await bApi.createRow(workspaceId, tasksBase.id, tasksTable.id, {
        props: { [tasksTable.titlePropId]: "T2", p_hours: 2 },
      });

      const projectsBase = await bApi.create(workspaceId, { title: "RaceProjects" });
      const projectsInitial = projectsBase.tables[0];
      if (!projectsInitial) throw new Error("RaceProjects missing");
      const projectsTable = await bApi.saveSchema(workspaceId, projectsBase.id, projectsInitial.id, {
        parentVersion: projectsInitial.schemaVersion,
        defs: [
          ...projectsInitial.defs,
          { id: "p_tasks", name: "Tasks", type: "relation", relation: { tableId: tasksTable.id } },
          {
            id: "p_total",
            name: "Total",
            type: "rollup",
            rollup: { relationPropId: "p_tasks", targetPropId: "p_weighted", fn: "sum" },
          },
        ],
      });
      await bApi.createRow(workspaceId, projectsBase.id, projectsTable.id, {
        props: { [projectsTable.titlePropId]: "P1", p_tasks: [t1.id, t2.id] },
      });

      const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });

      // 1. Unrelated volatile formula on linked table with stale calcDay must NOT falsely mark rollup stale.
      await server.deps.db
        .update(dbTables)
        .set({ calcDay: "2020-01-01" })
        .where(eq(dbTables.id, tasksTable.id));
      const unrelatedOut = await run.call(CODE_RUN_TOOL, {
        code: 'return (await call("query_base", { base: "RaceProjects" })).text;',
      });
      expect(unrelatedOut.isError).toBe(false);
      const unrelatedText = parseResultJson(unrelatedOut.content) as string;
      expect(unrelatedText).toContain('"Total":"6"');
      expect(unrelatedText).not.toContain('freshness: "stale"');

      // 2. Race real `runRecalc` concurrently with `code_run` `query_base` when Tasks has stale cached 99 -> 6.
      await server.deps.db
        .update(dbTables)
        .set({ calcVersion: 10, calcDoneVersion: 9 })
        .where(eq(dbTables.id, tasksTable.id));
      await server.deps.db
        .update(dbRows)
        .set({ calcVersion: 9, computed: { p_weighted: 99 } })
        .where(eq(dbRows.id, t1.id));
      await server.deps.db
        .update(dbRows)
        .set({ calcVersion: 9, computed: { p_weighted: 0 } })
        .where(eq(dbRows.id, t2.id));
      await server.deps.db
        .update(dbTables)
        .set({ calcVersion: 10, calcDoneVersion: 9 })
        .where(eq(dbTables.id, projectsTable.id));

      // Trigger real `runRecalc` as soon as the read-only snapshot transaction starts, verifying `tx`
      // never mixes pre-recalc linked rows (`Total=99`) with post-recalc freshness metadata (no stale marker).
      let kickedRecalc: Promise<void> | null = null;
      const realDb = server.deps.db;
      const wrappedDb = new Proxy(realDb, {
        get(target, prop, receiver) {
          if (prop !== "transaction") return Reflect.get(target, prop, receiver);
          return (fn: (tx: unknown) => Promise<unknown>, config?: unknown) =>
            (target.transaction as (f: (tx: unknown) => Promise<unknown>, c?: unknown) => Promise<unknown>)(
              async (tx) => {
                if (!kickedRecalc) kickedRecalc = runRecalc(server.deps, tasksTable.id);
                return await fn(tx);
              },
              config,
            );
        },
      });

      const out = await run.call(
        CODE_RUN_TOOL,
        { code: 'return (await call("query_base", { base: "RaceProjects" })).text;' },
        { deps: { ...server.deps, db: wrappedDb } },
      );
      if (kickedRecalc) await kickedRecalc;
      expect(out.isError).toBe(false);
      const text = parseResultJson(out.content) as string;
      const hasStale = text.includes('freshness: "stale"');
      const isOld99 = text.includes('"Total":"99"');
      const isFresh6 = text.includes('"Total":"6"');
      // During the concurrent race, a REPEATABLE READ snapshot may fall between row-update commit and
      // calcDoneVersion commit (`Total=6` with `stale`), which is safe; it must NEVER return old `99` without `stale`.
      expect(isOld99 || isFresh6).toBe(true);
      if (isOld99) expect(hasStale).toBe(true);

      // Once `runRecalc` has settled, the subsequent query must return `Total=6` WITHOUT `freshness: "stale"`.
      const postOut = await run.call(CODE_RUN_TOOL, {
        code: 'return (await call("query_base", { base: "RaceProjects" })).text;',
      });
      expect(postOut.isError).toBe(false);
      const postText = parseResultJson(postOut.content) as string;
      expect(postText).toContain('"Total":"6"');
      expect(postText).not.toContain('freshness: "stale"');
    },
    SERVER_TEST_MS,
  );

  test(
    "R3 #2: pending invalid formula after real schema save recomputes error within cap and marks stale above cap",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "PendingInvalidFormula");
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
      const bApi = basesApi(ana.browser);

      const base = await bApi.create(workspaceId, { title: "InvalidFormulaBase" });
      const initialTable = base.tables[0];
      if (!initialTable) throw new Error("InvalidFormulaBase missing");
      const validTable = await bApi.saveSchema(workspaceId, base.id, initialTable.id, {
        parentVersion: initialTable.schemaVersion,
        defs: [
          ...initialTable.defs,
          { id: "p_val", name: "Val", type: "formula", formula: { expression: "10" } },
        ],
      });
      const r1 = await bApi.createRow(workspaceId, base.id, validTable.id, {
        props: { [validTable.titlePropId]: "Row A" },
      });
      const r2 = await bApi.createRow(workspaceId, base.id, validTable.id, {
        props: { [validTable.titlePropId]: "Row B" },
      });

      // Perform a real `saveSchema` replacing the only formula `10` with invalid `10 +` while the
      // recalc worker is paused, capturing the exact state between schema commit and worker run.
      const pausedDeps = { ...server.deps };
      await stopRecalcs(pausedDeps);
      const [beforeRow] = await server.deps.db.select().from(dbTables).where(eq(dbTables.id, validTable.id));
      if (!beforeRow) throw new Error("table row missing");

      const savedTable = await saveSchema(pausedDeps, beforeRow, {
        parentVersion: beforeRow.schemaVersion,
        defs: beforeRow.defs.map((d) => (d.id === "p_val" ? { ...d, formula: { expression: "10 +" } } : d)),
      });
      const plan = planFormulas(savedTable.defs);
      expect(plan.order).toHaveLength(0);
      expect(plan.errors.size).toBe(1);
      expect(savedTable.calcDoneVersion).toBeLessThan(savedTable.calcVersion);

      const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });

      // 1. Within row cap: recomputes in memory so Val reflects the formula error (NOT stale "10"), zero DB writes.
      const withinCapOut = await run.call(CODE_RUN_TOOL, {
        code: 'return (await call("query_base", { base: "InvalidFormulaBase" })).text;',
      });
      expect(withinCapOut.isError).toBe(false);
      const withinText = parseResultJson(withinCapOut.content) as string;
      expect(withinText).not.toContain('"Val":"10"');
      expect(withinText).toContain('"Val":"#');

      // 2. Above row cap (cap=1, 2 rows): falls back to SQL with explicit `freshness: "stale"`, zero DB writes.
      const aboveCapOut = await run.call(
        CODE_RUN_TOOL,
        { code: 'return (await call("query_base", { base: "InvalidFormulaBase", limit: 2 })).text;' },
        { pureReadRecomputeMaxRows: 1 },
      );
      expect(aboveCapOut.isError).toBe(false);
      const aboveText = parseResultJson(aboveCapOut.content) as string;
      expect(aboveText).toContain('freshness: "stale"');
      expect(aboveText).toContain('"Val":"10"');

      // Verify zero DB writes occurred during both pureRead queries.
      const [afterTable] = await server.deps.db.select().from(dbTables).where(eq(dbTables.id, validTable.id));
      const [afterR1] = await server.deps.db.select().from(dbRows).where(eq(dbRows.id, r1.id));
      const [afterR2] = await server.deps.db.select().from(dbRows).where(eq(dbRows.id, r2.id));
      expect(afterTable?.calcDoneVersion).toBe(savedTable.calcDoneVersion);
      expect(afterR1?.computed).toEqual({ p_val: 10 });
      expect(afterR2?.computed).toEqual({ p_val: 10 });
    },
    SERVER_TEST_MS,
  );

  test(
    "pending select -> multi_select schema migration normalizes rows in memory without crashing propText or writing to DB",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "PendingSelectToMulti");
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
      const bApi = basesApi(ana.browser);

      // Table with ZERO formulas and ZERO rollups: only Title + `Tags` (select).
      const base = await bApi.create(workspaceId, { title: "TagMigrationBase" });
      const initialTable = base.tables[0];
      if (!initialTable) throw new Error("TagMigrationBase missing");
      const selectTable = await bApi.saveSchema(workspaceId, base.id, initialTable.id, {
        parentVersion: initialTable.schemaVersion,
        defs: [
          ...initialTable.defs,
          {
            id: "p_tags",
            name: "Tags",
            type: "select",
            options: [
              { id: "opt_urgent", name: "Urgent" },
              { id: "opt_later", name: "Later" },
            ],
          },
        ],
      });
      const r1 = await bApi.createRow(workspaceId, base.id, selectTable.id, {
        props: { [selectTable.titlePropId]: "Card 1", p_tags: "opt_urgent" },
      });
      const r2 = await bApi.createRow(workspaceId, base.id, selectTable.id, {
        props: { [selectTable.titlePropId]: "Card 2", p_tags: "opt_later" },
      });

      // Convert `Tags` from `select` to `multi_select` via real `saveSchema` while recalc is paused.
      // Persisted rows still hold scalar `"opt_urgent"` / `"opt_later"` until the worker migrates them.
      const pausedDeps = { ...server.deps };
      await stopRecalcs(pausedDeps);
      const [beforeTable] = await server.deps.db
        .select()
        .from(dbTables)
        .where(eq(dbTables.id, selectTable.id));
      if (!beforeTable) throw new Error("table missing");

      const migratedTable = await saveSchema(pausedDeps, beforeTable, {
        parentVersion: beforeTable.schemaVersion,
        defs: beforeTable.defs.map((d) => (d.id === "p_tags" ? { ...d, type: "multi_select" as const } : d)),
      });
      expect(migratedTable.calcDoneVersion).toBeLessThan(migratedTable.calcVersion);

      const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });

      // 1. Within row cap: normalizes scalar `"opt_urgent"` -> `["opt_urgent"]` in memory, renders `["Urgent"]`.
      const withinOut = await run.call(CODE_RUN_TOOL, {
        code: 'return (await call("query_base", { base: "TagMigrationBase" })).text;',
      });
      expect(withinOut.isError).toBe(false);
      const withinText = parseResultJson(withinOut.content) as string;
      const withinTags = withinText
        .split("\n")
        .slice(1)
        .map((line) => (JSON.parse(line) as { values: { Tags: string } }).values.Tags);
      expect(withinTags).toEqual(['["Urgent"]', '["Later"]']);

      // 2. Above row cap (cap=1, 2 rows): SQL fallback still normalizes page rows before rendering and marks stale.
      const aboveOut = await run.call(
        CODE_RUN_TOOL,
        { code: 'return (await call("query_base", { base: "TagMigrationBase", limit: 2 })).text;' },
        { pureReadRecomputeMaxRows: 1 },
      );
      expect(aboveOut.isError).toBe(false);
      const aboveText = parseResultJson(aboveOut.content) as string;
      expect(aboveText).toContain('freshness: "stale"');
      const aboveTags = aboveText
        .split("\n")
        .slice(1)
        .map((line) => (JSON.parse(line) as { values: { Tags: string } }).values.Tags);
      expect(aboveTags).toEqual(['["Urgent"]', '["Later"]']);

      // Zero DB writes: persisted rows still store the unmigrated scalar option IDs and calcDoneVersion is untouched.
      const [afterTable] = await server.deps.db
        .select()
        .from(dbTables)
        .where(eq(dbTables.id, selectTable.id));
      const [afterR1] = await server.deps.db.select().from(dbRows).where(eq(dbRows.id, r1.id));
      const [afterR2] = await server.deps.db.select().from(dbRows).where(eq(dbRows.id, r2.id));
      expect(afterTable?.calcDoneVersion).toBe(migratedTable.calcDoneVersion);
      expect(afterR1?.props.p_tags).toBe("opt_urgent");
      expect(afterR2?.props.p_tags).toBe("opt_later");
    },
    SERVER_TEST_MS,
  );

  test(
    "unpropagated db_calc_dirty notice on a linked table triggers in-memory rollup recompute within cap and stale fallback above cap without unrelated false positives",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "CalcDirtyWindow");
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
      const bApi = basesApi(ana.browser);

      const tasksBase = await bApi.create(workspaceId, { title: "DirtyTasks" });
      const tasksInit = tasksBase.tables[0];
      if (!tasksInit) throw new Error("DirtyTasks missing");
      const tasksTable = await bApi.saveSchema(workspaceId, tasksBase.id, tasksInit.id, {
        parentVersion: tasksInit.schemaVersion,
        defs: [...tasksInit.defs, { id: "p_hours", name: "Hours", type: "number" }],
      });
      const t1 = await bApi.createRow(workspaceId, tasksBase.id, tasksTable.id, {
        props: { [tasksTable.titlePropId]: "T1", p_hours: 3 },
      });

      const projectsBase = await bApi.create(workspaceId, { title: "DirtyProjects" });
      const projInit = projectsBase.tables[0];
      if (!projInit) throw new Error("DirtyProjects missing");
      const projectsTable = await bApi.saveSchema(workspaceId, projectsBase.id, projInit.id, {
        parentVersion: projInit.schemaVersion,
        defs: [
          ...projInit.defs,
          { id: "p_tasks", name: "Tasks", type: "relation", relation: { tableId: tasksTable.id } },
          {
            id: "p_sum",
            name: "HoursSum",
            type: "rollup",
            rollup: { relationPropId: "p_tasks", targetPropId: "p_hours", fn: "sum" },
          },
        ],
      });
      const p1 = await bApi.createRow(workspaceId, projectsBase.id, projectsTable.id, {
        props: { [projectsTable.titlePropId]: "P1", p_tasks: [t1.id] },
      });
      await bApi.createRow(workspaceId, projectsBase.id, projectsTable.id, {
        props: { [projectsTable.titlePropId]: "P2", p_tasks: [] },
      });

      // Simulate the window right after Tasks.Hours was updated from 3 -> 10 (with a `db_calc_dirty` row
      // committed in the same tx), BEFORE `propagate` marks `DirtyProjects.calcDoneVersion < calcVersion`.
      await server.deps.db
        .update(dbRows)
        .set({ props: { [tasksTable.titlePropId]: "T1", p_hours: 10 } })
        .where(eq(dbRows.id, t1.id));
      const dirtyId = newId("dcd");
      await server.deps.db.insert(dbCalcDirty).values({
        id: dirtyId,
        workspaceId,
        tableId: tasksTable.id,
        rowIds: [t1.id],
      });

      const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });

      // 1. Within cap: recomputes in memory and sees fresh HoursSum=10 (not stale 3), with zero DB writes.
      const withinOut = await run.call(CODE_RUN_TOOL, {
        code: 'return (await call("query_base", { base: "DirtyProjects" })).text;',
      });
      expect(withinOut.isError).toBe(false);
      const withinText = parseResultJson(withinOut.content) as string;
      expect(withinText).toContain('"HoursSum":"10"');
      expect(withinText).not.toContain('freshness: "stale"');

      // 2. Above cap (cap=1, 2 rows): falls back to SQL stale 3 WITH explicit `freshness: "stale"`.
      const aboveOut = await run.call(
        CODE_RUN_TOOL,
        { code: 'return (await call("query_base", { base: "DirtyProjects", limit: 2 })).text;' },
        { pureReadRecomputeMaxRows: 1 },
      );
      expect(aboveOut.isError).toBe(false);
      const aboveText = parseResultJson(aboveOut.content) as string;
      expect(aboveText).toContain('freshness: "stale"');
      expect(aboveText).toContain('"HoursSum":"3"');

      // 3. Unrelated `db_calc_dirty` notice must NOT trigger false-positive stale fallback on `DirtyProjects`.
      await server.deps.db.delete(dbCalcDirty).where(eq(dbCalcDirty.id, dirtyId));
      const unrelatedDirtyId = newId("dcd");
      await server.deps.db.insert(dbCalcDirty).values({
        id: unrelatedDirtyId,
        workspaceId,
        tableId: "dbt_unrelated_table",
        rowIds: ["dbr_other"],
      });
      const cleanOut = await run.call(
        CODE_RUN_TOOL,
        { code: 'return (await call("query_base", { base: "DirtyProjects", limit: 2 })).text;' },
        { pureReadRecomputeMaxRows: 1 },
      );
      await server.deps.db.delete(dbCalcDirty).where(eq(dbCalcDirty.id, unrelatedDirtyId));
      expect(cleanOut.isError).toBe(false);
      expect(parseResultJson(cleanOut.content) as string).not.toContain('freshness: "stale"');

      // Persisted P1 computed stayed untouched (still 3).
      const [afterP1] = await server.deps.db.select().from(dbRows).where(eq(dbRows.id, p1.id));
      expect(afterP1?.computed).toEqual({ p_sum: 3 });
    },
    SERVER_TEST_MS,
  );

  test(
    "R4 #1: pureRead query_base resolves findBase inside the REPEATABLE READ snapshot with zero DB reads outside tx",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "SnapshotFindBase");
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
      const bApi = basesApi(ana.browser);

      const alpha = await bApi.create(workspaceId, { title: "AlphaSrc" });
      const alphaTable = alpha.tables[0];
      if (!alphaTable) throw new Error("AlphaSrc missing");
      await bApi.createRow(workspaceId, alpha.id, alphaTable.id, {
        props: { [alphaTable.titlePropId]: "Alpha Old" },
      });

      const beta = await bApi.create(workspaceId, { title: "BetaSrc" });
      const betaTable = beta.tables[0];
      if (!betaTable) throw new Error("BetaSrc missing");
      await bApi.createRow(workspaceId, beta.id, betaTable.id, {
        props: { [betaTable.titlePropId]: "Beta Only" },
      });

      // Create a linked base initially showing Alpha, then add a second view showing Beta.
      const linkedBase = await bApi.create(workspaceId, {
        title: "LinkedPortal",
        linkedTableId: alphaTable.id,
      });
      const alphaView = linkedBase.views[0];
      if (!alphaView) throw new Error("LinkedPortal initial view missing");
      await bApi.createView(workspaceId, linkedBase.id, {
        tableId: betaTable.id,
        name: "Beta View",
        type: "table",
      });

      // Wrap db so:
      // 1) Any direct `db.select` outside `db.transaction` during `query_base` is counted (must stay 0!),
      // 2) Right before `BEGIN` opens the snapshot, delete the Alpha view and insert a new row into Alpha.
      let outsideTxSelects = 0;
      let mutatedBeforeBegin = false;
      const realDb = server.deps.db;
      const snapshotCheckedDb = new Proxy(realDb, {
        get(target, prop, receiver) {
          if (prop === "select") {
            return (...args: unknown[]) => {
              outsideTxSelects++;
              return (target.select as (...a: unknown[]) => unknown)(...args);
            };
          }
          if (prop === "transaction") {
            return async (fn: (tx: unknown) => Promise<unknown>, config?: unknown) => {
              if (!mutatedBeforeBegin) {
                mutatedBeforeBegin = true;
                await bApi.deleteView(workspaceId, linkedBase.id, alphaView.id);
                await bApi.createRow(workspaceId, alpha.id, alphaTable.id, {
                  props: { [alphaTable.titlePropId]: "Alpha Brand New" },
                });
              }
              return await (
                target.transaction as (f: (tx: unknown) => Promise<unknown>, c?: unknown) => Promise<unknown>
              )(fn, config);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });

      const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });
      const ctx = run.ctx({ deps: { ...server.deps, db: snapshotCheckedDb } });
      // Invoke `query_base` directly through `runToolNoWait` (with `pureRead: true`) so `outsideTxSelects`
      // tracks only `query_base` itself (no outer `code_run` / `isArchived` DB calls).
      const directCtx: ToolContext = {
        ...ctx,
        pureRead: true,
        deps: {
          ...server.deps,
          db: new Proxy(snapshotCheckedDb, {
            get(target, prop, receiver) {
              // Allow `runToolNoWait`'s pre-tool `isArchived` agent check without tripping `outsideTxSelects`.
              if (prop === "select") {
                return (...args: unknown[]) => {
                  const first = args[0] as Record<string, unknown> | undefined;
                  if (first && "archivedAt" in first) {
                    return (realDb.select as (...a: unknown[]) => unknown)(...args);
                  }
                  return (target.select as (...a: unknown[]) => unknown)(...args);
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          }),
        },
      };
      const outcome = await runToolNoWait(directCtx, AGENT_TOOLS, CODE_MODE_ALLOWLIST, "query_base", {
        base: "LinkedPortal",
      });
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) throw new Error("expected ok");
      expect(mutatedBeforeBegin).toBe(true);
      expect(outsideTxSelects).toBe(0);
      expect(outcome.result.content).toContain("Beta Only");
      expect(outcome.result.content).not.toContain("Alpha Brand New");
      expect(outcome.result.content).not.toContain("Alpha Old");
    },
    SERVER_TEST_MS,
  );

  test(
    "R4 #2: pending select -> multi_select migration on a linked table normalizes linked rows before show_original rollup without crashing or writing",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "LinkedTagMigration");
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
      const bApi = basesApi(ana.browser);

      const tasksBase = await bApi.create(workspaceId, { title: "MigratingTasks" });
      const tasksInit = tasksBase.tables[0];
      if (!tasksInit) throw new Error("MigratingTasks missing");
      const tasksSelect = await bApi.saveSchema(workspaceId, tasksBase.id, tasksInit.id, {
        parentVersion: tasksInit.schemaVersion,
        defs: [
          ...tasksInit.defs,
          {
            id: "p_tags",
            name: "Tags",
            type: "select",
            options: [
              { id: "opt_urgent", name: "Urgent" },
              { id: "opt_later", name: "Later" },
            ],
          },
        ],
      });
      const t1 = await bApi.createRow(workspaceId, tasksBase.id, tasksSelect.id, {
        props: { [tasksSelect.titlePropId]: "Task 1", p_tags: "opt_urgent" },
      });

      const projectsBase = await bApi.create(workspaceId, { title: "RollupProjects" });
      const projInit = projectsBase.tables[0];
      if (!projInit) throw new Error("RollupProjects missing");
      const projectsTable = await bApi.saveSchema(workspaceId, projectsBase.id, projInit.id, {
        parentVersion: projInit.schemaVersion,
        defs: [
          ...projInit.defs,
          { id: "p_tasks", name: "Tasks", type: "relation", relation: { tableId: tasksSelect.id } },
          {
            id: "p_all_tags",
            name: "AllTags",
            type: "rollup",
            rollup: { relationPropId: "p_tasks", targetPropId: "p_tags", fn: "show_original" },
          },
        ],
      });
      await bApi.createRow(workspaceId, projectsBase.id, projectsTable.id, {
        props: { [projectsTable.titlePropId]: "Proj 1", p_tasks: [t1.id] },
      });

      // Migrate `MigratingTasks.Tags` from `select` -> `multi_select` via real `saveSchema` with recalc paused.
      const pausedDeps = { ...server.deps };
      await stopRecalcs(pausedDeps);
      const [beforeTasks] = await server.deps.db
        .select()
        .from(dbTables)
        .where(eq(dbTables.id, tasksSelect.id));
      if (!beforeTasks) throw new Error("tasks table missing");
      const migratedTasks = await saveSchema(pausedDeps, beforeTasks, {
        parentVersion: beforeTasks.schemaVersion,
        defs: beforeTasks.defs.map((d) => (d.id === "p_tags" ? { ...d, type: "multi_select" as const } : d)),
      });
      expect(migratedTasks.calcDoneVersion).toBeLessThan(migratedTasks.calcVersion);

      const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });

      // 1. Primary table itself is fresh, linked table has pending select -> multi_select migration:
      // within-cap `code_run` recomputes with normalized linked rows and does NOT throw `v.map is not a function`.
      const outFreshPrimary = await run.call(CODE_RUN_TOOL, {
        code: 'return (await call("query_base", { base: "RollupProjects" })).text;',
      });
      expect(outFreshPrimary.isError).toBe(false);
      const freshText = parseResultJson(outFreshPrimary.content) as string;
      expect(freshText).toContain("Urgent");
      expect(freshText).not.toContain('freshness: "stale"');

      // 2. Primary table ALSO pending: still succeeds cleanly without crashing and returns normalized tag.
      await server.deps.db
        .update(dbTables)
        .set({ calcVersion: 10, calcDoneVersion: 9 })
        .where(eq(dbTables.id, projectsTable.id));
      const outPendingPrimary = await run.call(CODE_RUN_TOOL, {
        code: 'return (await call("query_base", { base: "RollupProjects" })).text;',
      });
      expect(outPendingPrimary.isError).toBe(false);
      const pendingText = parseResultJson(outPendingPrimary.content) as string;
      expect(pendingText).toContain("Urgent");

      // Zero DB writes to the linked table or its unmigrated row.
      const [afterTasks] = await server.deps.db
        .select()
        .from(dbTables)
        .where(eq(dbTables.id, tasksSelect.id));
      const [afterT1] = await server.deps.db.select().from(dbRows).where(eq(dbRows.id, t1.id));
      expect(afterTasks?.calcDoneVersion).toBe(migratedTasks.calcDoneVersion);
      expect(afterT1?.props.p_tags).toBe("opt_urgent");
    },
    SERVER_TEST_MS,
  );

  test(
    "R4 #3: retargeted relation renders blank in memory (matching SQL) even when another relation still targets the old table",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "RetargetedRelationTitles");
      const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
      const bApi = basesApi(ana.browser);

      const alpha = await bApi.create(workspaceId, { title: "AlphaRel" });
      const alphaTable = alpha.tables[0];
      if (!alphaTable) throw new Error("AlphaRel missing");
      const alphaRow = await bApi.createRow(workspaceId, alpha.id, alphaTable.id, {
        props: { [alphaTable.titlePropId]: "Alpha Item" },
      });

      const beta = await bApi.create(workspaceId, { title: "BetaRel" });
      const betaTable = beta.tables[0];
      if (!betaTable) throw new Error("BetaRel missing");
      await bApi.createRow(workspaceId, beta.id, betaTable.id, {
        props: { [betaTable.titlePropId]: "Beta Item" },
      });

      const hub = await bApi.create(workspaceId, { title: "RelationHub" });
      const hubInit = hub.tables[0];
      if (!hubInit) throw new Error("RelationHub missing");
      const hubTable = await bApi.saveSchema(workspaceId, hub.id, hubInit.id, {
        parentVersion: hubInit.schemaVersion,
        defs: [
          ...hubInit.defs,
          { id: "p_rel1", name: "Rel1", type: "relation", relation: { tableId: alphaTable.id } },
          { id: "p_rel2", name: "Rel2", type: "relation", relation: { tableId: alphaTable.id } },
        ],
      });
      await bApi.createRow(workspaceId, hub.id, hubTable.id, {
        props: {
          [hubTable.titlePropId]: "Hub Row 1",
          p_rel1: [alphaRow.id],
          p_rel2: [alphaRow.id],
        },
      });
      await bApi.createRow(workspaceId, hub.id, hubTable.id, {
        props: {
          [hubTable.titlePropId]: "Hub Row 2",
          p_rel1: [],
          p_rel2: [],
        },
      });

      // Retarget `Rel1` from Alpha to Beta via real `saveSchema` (recalc paused so `Hub` is pending),
      // while `Rel2` continues to target Alpha.
      const pausedDeps = { ...server.deps };
      await stopRecalcs(pausedDeps);
      const [beforeHub] = await server.deps.db.select().from(dbTables).where(eq(dbTables.id, hubTable.id));
      if (!beforeHub) throw new Error("hub table missing");
      await saveSchema(pausedDeps, beforeHub, {
        parentVersion: beforeHub.schemaVersion,
        defs: beforeHub.defs.map((d) =>
          d.id === "p_rel1" ? { ...d, relation: { tableId: betaTable.id } } : d,
        ),
      });

      const run = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });
      const parseFirstRowValues = (text: string) => {
        const line = text
          .split("\n")
          .slice(1)
          .find((l) => l.includes("Hub Row 1"));
        if (!line) throw new Error(`Missing Hub Row 1 in:\n${text}`);
        return (JSON.parse(line) as { values: Record<string, string> }).values;
      };

      // 1. Within-cap in-memory path: Rel1 must be blank/omitted (NOT "Alpha Item"), while Rel2 keeps Alpha Item.
      const memOut = await run.call(CODE_RUN_TOOL, {
        code: 'return (await call("query_base", { base: "RelationHub" })).text;',
      });
      expect(memOut.isError).toBe(false);
      const memValues = parseFirstRowValues(parseResultJson(memOut.content) as string);
      expect(memValues.Rel1).toBeUndefined();
      expect(memValues.Rel2).toBe(`Alpha Item [${alphaRow.id}]`);

      // 2. Above-cap SQL fallback path (cap=1, 2 rows): matches in-memory path identically!
      const sqlOut = await run.call(
        CODE_RUN_TOOL,
        { code: 'return (await call("query_base", { base: "RelationHub", limit: 2 })).text;' },
        { pureReadRecomputeMaxRows: 1 },
      );
      expect(sqlOut.isError).toBe(false);
      const sqlValues = parseFirstRowValues(parseResultJson(sqlOut.content) as string);
      expect(sqlValues.Rel1).toBeUndefined();
      expect(sqlValues.Rel2).toBe(`Alpha Item [${alphaRow.id}]`);
    },
    SERVER_TEST_MS,
  );
});
