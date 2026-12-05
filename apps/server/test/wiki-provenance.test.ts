// Server route, Hocuspocus live-origin, and ACL tests for Human vs Agent Wiki Provenance.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { WikiPageProvenance } from "@vanr/contract";
import type { BlobStore } from "@vanr/engine/blobs";
import { provenanceBlockHash, splitMarkdownBlocks } from "@vanr/engine/wiki/provenance";
import type { RunningServer } from "../src/server";
import {
  pageBySlug,
  provenanceOf,
  purgePage,
  savePage,
  trashPage,
  wikiProvDraftKey,
  wikiProvenanceHooks,
  wikiProvIndexKey,
  wikiProvRevKey,
  writeProvenanceSidecar,
} from "../src/wiki";
import { wikiMarkdown } from "../src/wiki-md";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { call, seedAgent, ws } from "./route-calls";
import { memberOf, type Person, seedChannel, seedWorkspace } from "./seed";
import { wikiApi } from "./wiki-api";
import { connect, until } from "./wiki-live";

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer({ wikiDebounceMs: 50 });
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let seq = 0;
const email = (who: string) => `${who}${++seq}@wiki-prov.test`;
const withApi = (p: Person) => ({ ...p, api: { wiki: wikiApi(p.browser) } });

async function team() {
  const ana = withApi(await signedIn(server, "Ana", email("ana")));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Provenance");
  const beto = withApi(await memberOf(server, workspaceId, "Beto", email("beto")));
  const scout = await seedAgent(server, workspaceId, ana, "scout", [general]);
  return { workspaceId, general, ana, beto, scout };
}

describe("wiki provenance route & Hocuspocus live tracking", () => {
  test(
    "derives mixed human and agent per-block/per-line provenance from page_revisions and live Hocuspocus edits",
    async () => {
      const { workspaceId, ana, beto, scout } = await team();
      const created = await ana.api.wiki.createWikiPage(workspaceId, {
        title: "Architecture",
        body: "# Overview\n\nWritten by Ana.\n\n## Notes\n\nInitial note.\n",
      });

      // Agent updates the Notes section directly via server savePage (creating version 2).
      const row = await pageBySlug(server.deps.db, { workspaceId, system: true }, created.slug);
      await savePage(server.deps, {
        row,
        author: { type: "agent", id: scout.id, actingFor: ana.user.id },
        canBypassLock: false,
        parentVersion: 1,
        body: "# Overview\n\nWritten by Ana.\n\n## Notes\n\nUpdated by Scout agent.\n",
        note: "agent update",
      });

      const res = await call(ana, "GET", `${ws(workspaceId)}/wiki/pages/${created.slug}/provenance`);
      expect(res.status).toBe(200);
      const prov = res.body as WikiPageProvenance;
      expect(prov.version).toBe(2);
      expect(prov.hasLiveEdits).toBe(false);
      expect(prov.blocks.map((b) => [b.blockIndex, b.authorKind, b.version, b.source])).toEqual([
        [0, "person", 1, "revision"],
        [1, "person", 1, "revision"],
        [2, "person", 1, "revision"],
        [3, "agent", 2, "revision"],
      ]);
      expect(prov.blocks[3]?.author).toEqual({ type: "agent", id: scout.id, actingFor: ana.user.id });

      // Live Hocuspocus edit by Beto overlays as source="live", authorKind="person".
      const docKey = `wiki/${workspaceId}/${created.slug}`;
      const liveBeto = connect(server, beto.browser, workspaceId, docKey);
      try {
        await liveBeto.synced;
        await liveBeto.edit((md) => md.replace("Written by Ana.", "Written by Ana and edited live by Beto."));
        await until(async () => {
          const liveRes = await call(ana, "GET", `${ws(workspaceId)}/wiki/pages/${created.slug}/provenance`);
          return (liveRes.body as WikiPageProvenance).hasLiveEdits === true;
        });

        const liveRes = await call(ana, "GET", `${ws(workspaceId)}/wiki/pages/${created.slug}/provenance`);
        expect(liveRes.status).toBe(200);
        const liveProv = liveRes.body as WikiPageProvenance;
        expect(liveProv.hasLiveEdits).toBe(true);
        expect(liveProv.blocks[1]).toMatchObject({
          authorKind: "person",
          author: { type: "person", id: beto.user.id },
          source: "live",
          version: null,
        });
        // Untouched agent block remains attributed to the agent revision.
        expect(liveProv.blocks[3]).toMatchObject({
          authorKind: "agent",
          version: 2,
          source: "revision",
        });

        // Publish draft -> live edit becomes committed version 3 by Beto.
        await beto.api.wiki.publishWikiPageDraft(workspaceId, created.slug);
        const publishedRes = await call(
          ana,
          "GET",
          `${ws(workspaceId)}/wiki/pages/${created.slug}/provenance`,
        );
        const pubProv = publishedRes.body as WikiPageProvenance;
        expect(pubProv.version).toBe(3);
        expect(pubProv.hasLiveEdits).toBe(false);
        expect(pubProv.blocks[1]).toMatchObject({
          authorKind: "person",
          author: { type: "person", id: beto.user.id },
          version: 3,
          source: "revision",
        });
        expect(pubProv.blocks[3]).toMatchObject({
          authorKind: "agent",
          version: 2,
          source: "revision",
        });
      } finally {
        liveBeto.close();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "enforces page read ACLs and never exposes private, channel-restricted, or trashed revisions",
    async () => {
      const { workspaceId, ana, beto } = await team();

      // Private page visible only to Ana.
      const secretPage = await ana.api.wiki.createWikiPage(workspaceId, {
        title: "Board Compensation",
        body: "Confidential salary bands.\n",
      });
      const restricted = await ana.api.wiki.setWikiPageAccess(workspaceId, secretPage.slug, {
        kind: "private",
        userIds: [ana.user.id],
        agentIds: [],
      });

      expect(
        (await call(ana, "GET", `${ws(workspaceId)}/wiki/pages/${restricted.slug}/provenance`)).status,
      ).toBe(200);
      const deniedPrivate = await call(
        beto,
        "GET",
        `${ws(workspaceId)}/wiki/pages/${restricted.slug}/provenance`,
      );
      expect(deniedPrivate.status).toBe(404);
      expect(JSON.stringify(deniedPrivate.body)).not.toContain("Confidential");

      // Channel-restricted page visible only to private channel members.
      const privChan = await seedChannel(server, workspaceId, {
        name: "exec-only",
        visibility: "private",
        members: [ana],
      });
      const chanPage = await ana.api.wiki.createWikiPage(workspaceId, {
        title: "Exec Memo",
        body: "Private channel notes.\n",
      });
      const chanRestricted = await ana.api.wiki.setWikiPageAccess(workspaceId, chanPage.slug, {
        kind: "channel",
        channelId: privChan,
      });
      expect(
        (await call(ana, "GET", `${ws(workspaceId)}/wiki/pages/${chanRestricted.slug}/provenance`)).status,
      ).toBe(200);
      expect(
        (await call(beto, "GET", `${ws(workspaceId)}/wiki/pages/${chanRestricted.slug}/provenance`)).status,
      ).toBe(404);

      // Trashed page returns 404 even to its creator (never exposes deleted revision provenance).
      const doomed = await ana.api.wiki.createWikiPage(workspaceId, {
        title: "Deleted Notes",
        body: "Will be trashed.\n",
      });
      await ana.api.wiki.deleteWikiPage(workspaceId, doomed.slug);
      expect((await call(ana, "GET", `${ws(workspaceId)}/wiki/pages/${doomed.slug}/provenance`)).status).toBe(
        404,
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "preserves multi-author live attribution across overlapping edits, rebase onto agent save, offline reload, and publish",
    async () => {
      const { workspaceId, ana, beto, scout } = await team();
      const created = await ana.api.wiki.createWikiPage(workspaceId, {
        title: "Collab Spec",
        body: "# Spec\n\nSection A.\n\nSection B.\n\nSection C.\n",
      });

      const docKey = `wiki/${workspaceId}/${created.slug}`;
      const liveAna = connect(server, ana.browser, workspaceId, docKey);
      const liveBeto = connect(server, beto.browser, workspaceId, docKey);
      try {
        await Promise.all([liveAna.synced, liveBeto.synced]);

        // Overlapping edits by Ana (Section A) and Beto (Section B).
        await liveAna.edit((md) => md.replace("Section A.", "Section A edited by Ana."));
        await until(async () => (await liveBeto.md()).includes("Section A edited by Ana."));
        await liveBeto.edit((md) => md.replace("Section B.", "Section B edited by Beto."));
        await until(async () => (await liveAna.md()).includes("Section B edited by Beto."));

        // Wait for debounced draft persistence so provenance sidecar is written to storage.
        await until(async () => {
          const r = await call(ana, "GET", `${ws(workspaceId)}/wiki/pages/${created.slug}/provenance`);
          const p = r.body as WikiPageProvenance;
          return (
            p.hasLiveEdits &&
            p.blocks[1]?.author.id === ana.user.id &&
            p.blocks[2]?.author.id === beto.user.id
          );
        });

        // External agent save on disjoint Section C triggers live rebase (`reconcile`).
        const row = await pageBySlug(server.deps.db, { workspaceId, system: true }, created.slug);
        await savePage(server.deps, {
          row,
          author: { type: "agent", id: scout.id, actingFor: ana.user.id },
          canBypassLock: false,
          parentVersion: 1,
          body: "# Spec\n\nSection A.\n\nSection B.\n\nSection C authored by Scout.\n",
          note: "agent section c",
        });

        await until(async () => (await liveAna.md()).includes("Section C authored by Scout."));

        // After rebase, Ana's block stays Ana, Beto's stays Beto, and Section C is Agent!
        const afterRebase = (
          await call(ana, "GET", `${ws(workspaceId)}/wiki/pages/${created.slug}/provenance`)
        ).body as WikiPageProvenance;
        expect(afterRebase.version).toBe(2);
        expect(afterRebase.hasLiveEdits).toBe(true);
        expect(afterRebase.blocks[1]).toMatchObject({
          authorKind: "person",
          author: { type: "person", id: ana.user.id },
          source: "live",
        });
        expect(afterRebase.blocks[2]).toMatchObject({
          authorKind: "person",
          author: { type: "person", id: beto.user.id },
          source: "live",
        });
        expect(afterRebase.blocks[3]).toMatchObject({
          authorKind: "agent",
          author: { type: "agent", id: scout.id },
          version: 2,
          source: "revision",
        });

        // Publish multi-author collaborative draft as Ana -> Beto's block MUST retain Beto's attribution!
        await ana.api.wiki.publishWikiPageDraft(workspaceId, created.slug);
        const afterPublish = (
          await call(ana, "GET", `${ws(workspaceId)}/wiki/pages/${created.slug}/provenance`)
        ).body as WikiPageProvenance;
        expect(afterPublish.version).toBe(3);
        expect(afterPublish.hasLiveEdits).toBe(false);
        expect(afterPublish.blocks[1]).toMatchObject({
          authorKind: "person",
          author: { type: "person", id: ana.user.id },
          version: 3,
          source: "revision",
        });
        expect(afterPublish.blocks[2]).toMatchObject({
          authorKind: "person",
          author: { type: "person", id: beto.user.id },
          version: 3,
          source: "revision",
        });
        expect(afterPublish.blocks[3]).toMatchObject({
          authorKind: "agent",
          author: { type: "agent", id: scout.id },
          version: 2,
          source: "revision",
        });

        // Now verify offline draft sidecar survives unload when a dirty draft cannot auto-publish (conflict):
        // Ana edits Section A and Beto edits Section B; Scout saves a conflicting change to Section A.
        await liveAna.edit((md) => md.replace("Section A edited by Ana.", "Section A round 2 by Ana."));
        await until(async () => (await liveBeto.md()).includes("Section A round 2 by Ana."));
        await liveBeto.edit((md) => md.replace("Section B edited by Beto.", "Section B round 2 by Beto."));
        await until(async () => (await liveAna.md()).includes("Section B round 2 by Beto."));
        const rowV3 = await pageBySlug(server.deps.db, { workspaceId, system: true }, created.slug);
        await savePage(server.deps, {
          row: rowV3,
          author: { type: "agent", id: scout.id, actingFor: ana.user.id },
          canBypassLock: false,
          parentVersion: 3,
          body: "# Spec\n\nSection A conflicting edit by Scout.\n\nSection B edited by Beto.\n\nSection C authored by Scout.\n",
          note: "agent conflict",
        });
        // Close both sockets: because the draft has a conflict, beforeUnloadDocument leaves it dirty on disk!
        liveAna.close();
        liveBeto.close();
        // Wait for unload + persisted offline read:
        await Bun.sleep(150);
        const offlineDraft = (
          await call(ana, "GET", `${ws(workspaceId)}/wiki/pages/${created.slug}/provenance`)
        ).body as WikiPageProvenance;
        expect(offlineDraft.version).toBe(4);
        expect(offlineDraft.hasLiveEdits).toBe(true);
        expect(offlineDraft.blocks[1]).toMatchObject({
          authorKind: "person",
          author: { type: "person", id: ana.user.id },
          source: "live",
        });
        expect(offlineDraft.blocks[2]).toMatchObject({
          authorKind: "person",
          author: { type: "person", id: beto.user.id },
          source: "live",
        });
      } finally {
        liveAna.close();
        liveBeto.close();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "P2 #10: splitMarkdownBlocks matches real Milkdown top-level blocks and normalized hashes 1-to-1",
    async () => {
      const md = [
        "Setext Release Title",
        "--------------------",
        "",
        "> Quoted line one",
        "lazy continuation line two",
        "",
        "> Multi-para quote first",
        ">",
        "> Multi-para quote second",
        "",
        "## Section Heading",
        "",
        "Paragraph with **bold**, `code`, and [[Target Page|Display Alias]].",
        "",
        "- bullet alpha",
        "- bullet beta",
        "",
        "1. ordered one",
        "2. ordered two",
        "",
        "```ts",
        "const x = 1;",
        "```",
        "",
        "| Col A | Col B |",
        "| --- | --- |",
        "| Cell 1 | Cell 2 |",
        "",
        "---",
      ].join("\n");

      const blocks = splitMarkdownBlocks(md);
      const parser = await wikiMarkdown();
      const doc = parser.parse(md);

      const proseTypeOf = (name: string) => {
        if (name === "heading") return "heading";
        if (name === "code_block" || name === "fence") return "code";
        if (name === "blockquote") return "blockquote";
        if (name === "bullet_list" || name === "ordered_list") return "list";
        if (name === "table") return "table";
        if (name === "hr" || name === "horizontal_rule") return "thematic_break";
        return "paragraph";
      };

      expect(doc.childCount).toBe(blocks.length);
      for (let i = 0; i < doc.childCount; i++) {
        const child = doc.child(i);
        const expectedType = proseTypeOf(child.type.name);
        const proseText =
          expectedType === "thematic_break"
            ? ""
            : child.textBetween(0, child.content.size, " ", (leaf) => {
                if (leaf.type.name === "wiki_link") {
                  const raw = String(leaf.attrs.raw ?? "");
                  const inner = raw.replace(/^!?\[\[/, "").replace(/\]\]$/, "");
                  const pipe = inner.indexOf("|");
                  return pipe >= 0 ? inner.slice(pipe + 1) : inner;
                }
                if (leaf.type.name === "wiki_raw") return String(leaf.attrs.raw ?? "");
                if (leaf.type.name === "hardbreak") return " ";
                if (leaf.type.name === "image") return String(leaf.attrs.alt ?? "");
                return "";
              });
        expect(blocks[i]?.blockType).toBe(expectedType);
        expect(blocks[i]?.textHash).toBe(provenanceBlockHash(proseText));
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "P2 #11: reads ONLY indexed sidecars with bounded concurrency (<= 8) and purges ALL sidecars on page purge",
    async () => {
      const { workspaceId, ana } = await team();
      const created = await ana.api.wiki.createWikiPage(workspaceId, {
        title: "Sidecar Cleanup Page",
        body: "Initial paragraph.\n",
      });
      let row = await pageBySlug(server.deps.db, { workspaceId, system: true }, created.slug);

      // Create 20 revisions, and write sidecars for ONLY 12 of them + a draft sidecar.
      for (let v = 2; v <= 20; v++) {
        row = await savePage(server.deps, {
          row,
          author: { type: "person", id: ana.user.id },
          canBypassLock: false,
          parentVersion: row.version,
          body: `Revision ${v} body.\n`,
          note: `rev ${v}`,
        });
      }
      for (let v = 2; v <= 13; v++) {
        await writeProvenanceSidecar(server.deps.blobs, wikiProvRevKey(workspaceId, row.id, v), {
          steps: [
            {
              body: `Revision ${v} body.\n`,
              author: { type: "person", id: ana.user.id },
              at: new Date().toISOString(),
            },
          ],
        });
      }
      await writeProvenanceSidecar(server.deps.blobs, wikiProvDraftKey(workspaceId, row.id), {
        parentVersion: row.version,
        steps: [
          {
            body: "Draft body.\n",
            author: { type: "person", id: ana.user.id },
            at: new Date().toISOString(),
          },
        ],
      });

      // Instrument blobs.get to verify ONLY indexed sidecars are read (13 gets: 1 index + 12 rev sidecars, NOT 20!)
      // and peak concurrency stays <= 8!
      let inFlight = 0;
      let maxInFlight = 0;
      const requestedKeys: string[] = [];
      const instrumentedBlobs: BlobStore = {
        ...server.deps.blobs,
        async get(key: string) {
          requestedKeys.push(key);
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            await Bun.sleep(5);
            return await server.deps.blobs.get(key);
          } finally {
            inFlight--;
          }
        },
      };

      await provenanceOf(server.deps.db, row, null, instrumentedBlobs);
      expect(requestedKeys).toHaveLength(13); // 1 index.json + 12 indexed rev-*.json (skipped 8 unindexed revisions!)
      expect(requestedKeys).not.toContain(wikiProvRevKey(workspaceId, row.id, 14));
      expect(requestedKeys).not.toContain(wikiProvRevKey(workspaceId, row.id, 20));
      expect(maxInFlight).toBeLessThanOrEqual(8);

      // Trash and permanently purge the page -> draft.json, index.json, and EVERY rev-*.json sidecar MUST be deleted!
      const member = { workspaceId, userId: ana.user.id, role: "owner" as const, handle: "ana" };
      const trashed = await trashPage(server.deps, row, member);
      expect(await purgePage(server.deps, trashed, member)).toBe(true);

      expect(await server.deps.blobs.get(wikiProvIndexKey(workspaceId, row.id))).toBeNull();
      expect(await server.deps.blobs.get(wikiProvDraftKey(workspaceId, row.id))).toBeNull();
      for (let v = 2; v <= 13; v++) {
        expect(await server.deps.blobs.get(wikiProvRevKey(workspaceId, row.id, v))).toBeNull();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "Round 3 P2 #5: matches real Milkdown editor 1-to-1 on indented code in blockquotes and headings after multi-digit lists",
    async () => {
      const md = [
        ">     indented code in quote",
        "unquoted paragraph after code in quote",
        "",
        "10. Tenth list item",
        "  ## Two-space heading after 10.",
        "",
        "10. Nested list item",
        "    ## Four-space heading inside 10.",
        "",
        "| A | B |",
        "| --- | --- |",
        "| [[Target|Alias]] | **bold** `code` |",
      ].join("\n");

      const wm = await wikiMarkdown();
      const doc = wm.parse(md);
      const blocks = splitMarkdownBlocks(md);

      expect(blocks).toHaveLength(doc.childCount);
      expect(blocks.map((b) => [b.blockType, b.startLine, b.endLine])).toEqual([
        ["blockquote", 1, 1],
        ["paragraph", 2, 2],
        ["list", 4, 4],
        ["heading", 5, 5],
        ["list", 7, 8],
        ["table", 10, 12],
      ]);

      const proseBlockType = (name: string) => {
        if (name === "heading") return "heading";
        if (name === "code_block" || name === "fence") return "code";
        if (name === "blockquote") return "blockquote";
        if (name === "bullet_list" || name === "ordered_list") return "list";
        if (name === "table") return "table";
        if (name === "hr" || name === "horizontal_rule") return "thematic_break";
        return "paragraph";
      };

      for (let i = 0; i < doc.childCount; i++) {
        const child = doc.child(i);
        expect(blocks[i]?.blockType).toBe(proseBlockType(child.type.name));
        const proseText = child.textBetween(0, child.content.size, " ", (leaf) => {
          if (leaf.type.name === "wiki_link") {
            const raw = String(leaf.attrs.raw ?? "");
            const inner = raw.replace(/^!?\[\[/, "").replace(/\]\]$/, "");
            const pipe = inner.indexOf("|");
            return pipe >= 0 ? inner.slice(pipe + 1) : inner;
          }
          if (leaf.type.name === "wiki_raw") return String(leaf.attrs.raw ?? "");
          if (leaf.type.name === "hardbreak") return " ";
          if (leaf.type.name === "image") return String(leaf.attrs.alt ?? "");
          return "";
        });
        expect(blocks[i]?.textHash).toBe(provenanceBlockHash(proseText));
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "Round 3 P2 #6: handles >2000 indexed sidecars without read cliff and purges ALL sidecars even when index.json is missing",
    async () => {
      const { workspaceId, ana } = await team();
      const member = { workspaceId, userId: ana.user.id, role: "owner" as const, handle: "ana" };

      // Case A: > 2,000 revision sidecars (2,005 entries in index.json) + draft.json ->
      // read/write past 2,000 works without failing index validation, and purgePage removes EVERY blob!
      const bigPage = await ana.api.wiki.createWikiPage(workspaceId, {
        title: "Huge History Sidecars",
        body: "Body v1.\n",
      });
      const bigRow = await pageBySlug(server.deps.db, { workspaceId, system: true }, bigPage.slug);
      const versions = Array.from({ length: 2005 }, (_, i) => i + 1);
      const payload = new TextEncoder().encode(
        JSON.stringify({
          steps: [
            { body: "Body.\n", author: { type: "person", id: ana.user.id }, at: new Date().toISOString() },
          ],
        }),
      );
      for (const v of versions) {
        await server.deps.blobs.put(wikiProvRevKey(workspaceId, bigRow.id, v), payload, "application/json");
      }
      await server.deps.blobs.put(
        wikiProvIndexKey(workspaceId, bigRow.id),
        new TextEncoder().encode(JSON.stringify({ versions, hasDraft: true })),
        "application/json",
      );
      await server.deps.blobs.put(wikiProvDraftKey(workspaceId, bigRow.id), payload, "application/json");

      // Adding sidecar #2006 via writeProvenanceSidecar MUST preserve all 2,005 prior versions (no 2,000-entry cliff!).
      await writeProvenanceSidecar(server.deps.blobs, wikiProvRevKey(workspaceId, bigRow.id, 2006), {
        steps: [
          {
            body: "Body v2006.\n",
            author: { type: "person", id: ana.user.id },
            at: new Date().toISOString(),
          },
        ],
      });
      const indexEntry = await server.deps.blobs.get(wikiProvIndexKey(workspaceId, bigRow.id));
      expect(indexEntry).not.toBeNull();
      const parsedIndex = JSON.parse(new TextDecoder().decode(indexEntry!.bytes)) as { versions: number[] };
      expect(parsedIndex.versions).toHaveLength(2006);

      // Purge page -> ALL 2,006 rev sidecars, draft.json, and index.json MUST be deleted!
      const bigTrashed = await trashPage(server.deps, bigRow, member);
      expect(await purgePage(server.deps, bigTrashed, member)).toBe(true);
      const remainingBig = (await server.deps.blobs.keys()).filter((k) =>
        k.startsWith(`wiki-prov/${workspaceId}/${bigRow.id}/`),
      );
      expect(remainingBig).toEqual([]);

      // Case B: Missing / corrupted index.json (partial write) -> purgePage STILL deletes ALL rev-*.json & draft.json!
      const missingIdxPage = await ana.api.wiki.createWikiPage(workspaceId, {
        title: "Missing Index Sidecars",
        body: "Initial.\n",
      });
      let missingRow = await pageBySlug(server.deps.db, { workspaceId, system: true }, missingIdxPage.slug);
      for (let v = 2; v <= 5; v++) {
        missingRow = await savePage(server.deps, {
          row: missingRow,
          author: { type: "person", id: ana.user.id },
          canBypassLock: false,
          parentVersion: missingRow.version,
          body: `Rev ${v}.\n`,
          note: `rev ${v}`,
        });
        await writeProvenanceSidecar(server.deps.blobs, wikiProvRevKey(workspaceId, missingRow.id, v), {
          steps: [
            {
              body: `Rev ${v}.\n`,
              author: { type: "person", id: ana.user.id },
              at: new Date().toISOString(),
            },
          ],
        });
      }
      // Also write an unindexed orphan rev-99 sidecar AND delete index.json to simulate partial write crash!
      await server.deps.blobs.put(
        wikiProvRevKey(workspaceId, missingRow.id, 99),
        payload,
        "application/json",
      );
      await server.deps.blobs.put(wikiProvDraftKey(workspaceId, missingRow.id), payload, "application/json");
      await server.deps.blobs.delete(wikiProvIndexKey(workspaceId, missingRow.id));

      const missingTrashed = await trashPage(server.deps, missingRow, member);
      expect(await purgePage(server.deps, missingTrashed, member)).toBe(true);
      const remainingMissing = (await server.deps.blobs.keys()).filter((k) =>
        k.startsWith(`wiki-prov/${workspaceId}/${missingRow.id}/`),
      );
      expect(remainingMissing).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "Round 4 P2 #3: delayed two-author publish sidecar write cannot recreate rev or index blobs after purgePage",
    async () => {
      const { workspaceId, ana, beto } = await team();
      const member = { workspaceId, userId: ana.user.id, role: "owner" as const, handle: "ana" };

      // Case A: Pause two-author publish right before `writeProvenanceSidecar` (after `savePage` committed v2),
      // trash & purge the page, then resume publish -> ZERO blobs (no rev-2.json, draft.json, or index.json)!
      const pageA = await ana.api.wiki.createWikiPage(workspaceId, {
        title: "Purge Race Before Lock",
        body: "# Intro\n\nLine A.\n\nLine B.\n",
      });
      const rowA = await pageBySlug(server.deps.db, { workspaceId, system: true }, pageA.slug);
      const docKeyA = `wiki/${workspaceId}/${pageA.slug}`;
      const liveAnaA = connect(server, ana.browser, workspaceId, docKeyA);
      const liveBetoA = connect(server, beto.browser, workspaceId, docKeyA);
      let hitBeforeWrite = () => {};
      const beforeWriteReached = new Promise<void>((resolve) => {
        hitBeforeWrite = resolve;
      });
      let resumeSidecarWrite = () => {};
      const sidecarGate = new Promise<void>((resolve) => {
        resumeSidecarWrite = resolve;
      });
      const origHook = wikiProvenanceHooks.beforeSidecarWrite;
      const revKeyA = wikiProvRevKey(workspaceId, rowA.id, 2);
      try {
        await Promise.all([liveAnaA.synced, liveBetoA.synced]);
        await liveAnaA.edit((md) => md.replace("Line A.", "Line A edited by Ana."));
        await until(async () => {
          const r = await call(ana, "GET", `${ws(workspaceId)}/wiki/pages/${pageA.slug}/provenance`);
          return (r.body as WikiPageProvenance).hasLiveEdits === true;
        });
        await liveBetoA.edit((md) => md.replace("Line B.", "Line B edited by Beto."));
        await until(async () => {
          const r = await call(ana, "GET", `${ws(workspaceId)}/wiki/pages/${pageA.slug}/provenance`);
          return (r.body as WikiPageProvenance).blocks.some(
            (b) => b.source === "live" && b.author.id === beto.user.id,
          );
        });

        wikiProvenanceHooks.beforeSidecarWrite = async (key: string) => {
          if (key === revKeyA) {
            hitBeforeWrite();
            await sidecarGate;
          }
        };

        const publishPromise = ana.api.wiki.publishWikiPageDraft(workspaceId, pageA.slug).catch(() => null);
        await beforeWriteReached;

        // Page is now at v2 in DB while publish is paused right before writing rev-2.json.
        // Trash and permanently purge the page!
        const latestA = await pageBySlug(server.deps.db, { workspaceId, system: true }, pageA.slug);
        const trashedA = await trashPage(server.deps, latestA, member);
        expect(await purgePage(server.deps, trashedA, member)).toBe(true);

        // Resume the delayed publish -> DB existence check inside `withPageSidecarLock` aborts!
        resumeSidecarWrite();
        await publishPromise;

        const leftoversA = (await server.deps.blobs.keys()).filter((k) =>
          k.startsWith(`wiki-prov/${workspaceId}/${rowA.id}/`),
        );
        expect(leftoversA).toEqual([]);
      } finally {
        wikiProvenanceHooks.beforeSidecarWrite = origHook;
        resumeSidecarWrite();
        liveAnaA.close();
        liveBetoA.close();
      }

      // Case B: Purge starts while two-author publish is ALREADY mid-write inside `blobs.put` (holding
      // `withPageSidecarLock`) -> purge waits for the lock and deletes both rev-2.json and index.json!
      const pageB = await ana.api.wiki.createWikiPage(workspaceId, {
        title: "Purge Race During Lock",
        body: "# Intro\n\nLine 1.\n\nLine 2.\n",
      });
      const rowB = await pageBySlug(server.deps.db, { workspaceId, system: true }, pageB.slug);
      const docKeyB = `wiki/${workspaceId}/${pageB.slug}`;
      const liveAnaB = connect(server, ana.browser, workspaceId, docKeyB);
      const liveBetoB = connect(server, beto.browser, workspaceId, docKeyB);
      const revKeyB = wikiProvRevKey(workspaceId, rowB.id, 2);
      const origPut = server.deps.blobs.put;
      let hitMidPut = () => {};
      const midPutReached = new Promise<void>((resolve) => {
        hitMidPut = resolve;
      });
      let resumePut = () => {};
      const putGate = new Promise<void>((resolve) => {
        resumePut = resolve;
      });
      try {
        await Promise.all([liveAnaB.synced, liveBetoB.synced]);
        await liveAnaB.edit((md) => md.replace("Line 1.", "Line 1 edited by Ana."));
        await until(async () => {
          const r = await call(ana, "GET", `${ws(workspaceId)}/wiki/pages/${pageB.slug}/provenance`);
          return (r.body as WikiPageProvenance).hasLiveEdits === true;
        });
        await liveBetoB.edit((md) => md.replace("Line 2.", "Line 2 edited by Beto."));
        await until(async () => {
          const r = await call(ana, "GET", `${ws(workspaceId)}/wiki/pages/${pageB.slug}/provenance`);
          return (r.body as WikiPageProvenance).blocks.some(
            (b) => b.source === "live" && b.author.id === beto.user.id,
          );
        });

        server.deps.blobs.put = async (key, data, contentType) => {
          if (key === revKeyB) {
            hitMidPut();
            await putGate;
          }
          return origPut.call(server.deps.blobs, key, data, contentType);
        };

        const publishPromise = ana.api.wiki.publishWikiPageDraft(workspaceId, pageB.slug).catch(() => null);
        await midPutReached;

        const latestB = await pageBySlug(server.deps.db, { workspaceId, system: true }, pageB.slug);
        const trashedB = await trashPage(server.deps, latestB, member);
        // Start purgePage concurrently while publish holds the per-page sidecar lock.
        const purgePromise = purgePage(server.deps, trashedB, member);
        await Bun.sleep(25);
        resumePut();

        expect(await purgePromise).toBe(true);
        await publishPromise;

        const leftoversB = (await server.deps.blobs.keys()).filter((k) =>
          k.startsWith(`wiki-prov/${workspaceId}/${rowB.id}/`),
        );
        expect(leftoversB).toEqual([]);
      } finally {
        server.deps.blobs.put = origPut;
        resumePut();
        liveAnaB.close();
        liveBetoB.close();
      }
    },
    SERVER_TEST_MS,
  );
});
