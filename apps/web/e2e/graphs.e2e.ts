// End-to-end journeys for PR-2F Visual Graph Views and JSON Canvas 1.0 (.canvas) Drive preview:
// 1. Vault zip import -> open .canvas attachment in Drive preview -> preserved layout, accessible
//    wiki link resolution, neutral unavailable placeholder for missing/inaccessible files (no leak),
//    blocked javascript: URL, and computed WCAG contrast across light/dark + all 4 accents.
// 2. Assignment (with pending human decision amber rail), Routine, and Debate List <-> Graph toggle,
//    node inspection, and computed WCAG contrast across light/dark + all 4 accents with data-grain="off".
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

/** Builds a minimal valid store-only ZIP archive in memory (no compression, zero external deps). */
function makeStoreZip(entries: { name: string; content: string }[]): Buffer {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[i] = c >>> 0;
  }
  const crc32 = (data: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < data.length; i++) c = (crcTable[(c ^ (data[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };

  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const dataBuf = Buffer.from(entry.content, "utf8");
    const crc = crc32(dataBuf);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(0, 8); // store
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, dataBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central dir header
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + dataBuf.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralBuf, eocd]);
}

/** Verifies WCAG >= 4.5:1 text contrast, >= 3:1 edge/border contrast, and zero unexpected motion across all 8 theme/accent combinations with data-grain="off". */
async function assertGraphContrastAndMotion(page: Page) {
  const themes = ["light", "dark"] as const;
  const accents = ["default", "violet", "amber", "sage"] as const;

  for (const theme of themes) {
    await page.emulateMedia({ colorScheme: theme });
    for (const accent of accents) {
      await page.evaluate(
        ({ nextTheme, nextAccent }) => {
          const root = document.documentElement;
          root.dataset.theme = nextTheme;
          root.dataset.grain = "off";
          if (nextAccent === "default") delete root.dataset.accent;
          else root.dataset.accent = nextAccent;
        },
        { nextTheme: theme, nextAccent: accent },
      );

      const metrics = await page.evaluate(() => {
        const parseColor = (raw: string): [number, number, number, number] => {
          const nums = (raw.match(/[\d.]+/g) ?? []).map(Number);
          if (raw.startsWith("color(srgb")) {
            return [(nums[0] ?? 0) * 255, (nums[1] ?? 0) * 255, (nums[2] ?? 0) * 255, nums[3] ?? 1];
          }
          return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0, nums[3] ?? 1];
        };
        const lum = (raw: string) => {
          const [r, g, b] = parseColor(raw).map((c) => {
            const part = c / 255;
            return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
        };
        const ratio = (a: string, b: string) => {
          const l1 = lum(a);
          const l2 = lum(b);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        };
        const paintedBg = (el: Element): string => {
          let cur: Element | null = el;
          while (cur !== null) {
            const bg = getComputedStyle(cur).backgroundColor;
            if (parseColor(bg)[3] > 0) return bg;
            cur = cur.parentElement;
          }
          return getComputedStyle(document.body).backgroundColor;
        };

        const frame = document.querySelector(".work-graph__frame");
        if (!frame) return { ok: false, reason: "no frame" };
        const trayBg = paintedBg(frame);

        const textEls = [
          ...frame.querySelectorAll(
            ".work-graph__title, .work-graph__eyebrow, .work-graph__subtitle, .work-graph__group-label",
          ),
        ];
        const minText = Math.min(...textEls.map((el) => ratio(getComputedStyle(el).color, paintedBg(el))));

        const nodeEls = [...frame.querySelectorAll(".work-graph__node")];
        const minBorder = Math.min(
          ...nodeEls.map((el) => ratio(getComputedStyle(el).borderTopColor, trayBg)),
        );

        const edgePaths = [...frame.querySelectorAll(".react-flow__edge-path")];
        const minEdge =
          edgePaths.length > 0
            ? Math.min(...edgePaths.map((el) => ratio(getComputedStyle(el).stroke, trayBg)))
            : 21;

        const animatedNodes = nodeEls.filter((el) => getComputedStyle(el).animationName !== "none").length;
        const animatedEdges = edgePaths.filter((el) => getComputedStyle(el).animationName !== "none").length;

        return {
          ok: true,
          textCount: textEls.length,
          nodeCount: nodeEls.length,
          edgeCount: edgePaths.length,
          minText,
          minBorder,
          minEdge,
          animatedNodes,
          animatedEdges,
        };
      });

      expect(metrics.ok, `${theme}/${accent}`).toBe(true);
      if (!metrics.ok) continue;
      expect(metrics.textCount, `${theme}/${accent} text count`).toBeGreaterThan(0);
      expect(metrics.nodeCount, `${theme}/${accent} node count`).toBeGreaterThan(0);
      expect(metrics.minText, `${theme}/${accent} text contrast`).toBeGreaterThanOrEqual(4.5);
      expect(metrics.minBorder, `${theme}/${accent} border contrast`).toBeGreaterThanOrEqual(3);
      expect(metrics.minEdge, `${theme}/${accent} edge contrast`).toBeGreaterThanOrEqual(3);
      expect(metrics.animatedNodes, `${theme}/${accent} node animations`).toBe(0);
      expect(metrics.animatedEdges, `${theme}/${accent} edge animations`).toBe(0);
    }
  }
}

test.describe("visual graph views & JSON Canvas preview", () => {
  test.setTimeout(120_000);

  test("vault import -> open .canvas in Drive preview with preserved layout, safe links, and full WCAG contrast", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Canvas Vault" });
    const api = await apiAs(owner);
    const base = `/api/v1/workspaces/${owner.workspace.id}`;

    const canvasDoc = JSON.stringify({
      nodes: [
        { id: "grp", type: "group", label: "Core System", x: 0, y: 0, width: 720, height: 360, color: "5" },
        {
          id: "left",
          type: "text",
          text: "# Architecture\nPreserved layout note",
          x: 40,
          y: 60,
          width: 220,
          height: 120,
          color: "4",
        },
        { id: "right", type: "file", file: "Handbook.md", x: 400, y: 60, width: 220, height: 120 },
        {
          id: "secret",
          type: "file",
          file: "Restricted/Confidential-Plan.md",
          x: 400,
          y: 210,
          width: 220,
          height: 110,
        },
        { id: "badlink", type: "link", url: "javascript:alert(1)", x: 40, y: 210, width: 220, height: 110 },
      ],
      edges: [
        {
          id: "e1",
          fromNode: "left",
          fromSide: "right",
          toNode: "right",
          toSide: "left",
          label: "refs",
          color: "4",
        },
      ],
    });

    const zip = makeStoreZip([
      { name: "Handbook.md", content: "# Handbook\nMain workspace reference." },
      { name: "architecture.canvas", content: canvasDoc },
    ]);

    const imported = await api.post(`${base}/wiki/import/vault`, {
      multipart: {
        file: { name: "vault.zip", mimeType: "application/zip", buffer: zip },
      },
    });
    expect(imported.ok()).toBe(true);
    const result = (await imported.json()) as { created: number; attachments: number };
    expect(result.created).toBe(1);
    expect(result.attachments).toBe(1);

    await signIn(owner);
    await page.goto(`/workspace/${owner.workspace.id}/files`);
    const filesList = page.getByRole("list", { name: t("files", "drive.list") });
    await filesList.getByRole("button", { name: "architecture.canvas" }).click();

    const preview = page.getByRole("dialog", { name: "architecture.canvas" });
    const canvasRegion = preview.getByRole("region", {
      name: `${t("work", "canvas.label")}: architecture.canvas`,
    });
    await expect(canvasRegion).toBeVisible();

    // Preserved coordinates: "Handbook" (x=400) sits to the right of "Architecture" (x=40),
    // and "Unsafe link blocked" (y=210) sits below "Architecture" (y=60).
    const archCard = canvasRegion.locator(".work-graph__node").filter({ hasText: "Architecture" });
    const handbookCard = canvasRegion.locator(".work-graph__node").filter({ hasText: "Handbook" });
    const blockedCard = canvasRegion
      .locator(".work-graph__node")
      .filter({ hasText: t("work", "canvas.link.blocked") });
    const unavailableCard = canvasRegion
      .locator(".work-graph__node")
      .filter({ hasText: t("work", "canvas.file.unavailable") });

    await expect(archCard).toBeVisible();
    await expect(handbookCard).toBeVisible();
    await expect(blockedCard).toBeVisible();
    await expect(unavailableCard).toBeVisible();

    // Restricted/missing filename MUST NEVER leak into the DOM!
    await expect(canvasRegion.getByText(/Confidential-Plan/i)).toHaveCount(0);
    // Unsafe javascript: URL MUST NEVER appear as an anchor!
    await expect(canvasRegion.locator('a[href^="javascript:"]')).toHaveCount(0);

    const archBox = await archCard.boundingBox();
    const handbookBox = await handbookCard.boundingBox();
    const blockedBox = await blockedCard.boundingBox();
    expect(archBox).not.toBeNull();
    expect(handbookBox).not.toBeNull();
    expect(blockedBox).not.toBeNull();
    expect((handbookBox?.x ?? 0) > (archBox?.x ?? 0)).toBe(true);
    expect((blockedBox?.y ?? 0) > (archBox?.y ?? 0)).toBe(true);

    // Computed WCAG contrast across light/dark + all 4 accents with data-grain="off".
    await assertGraphContrastAndMotion(page);

    // Keyboard inspection inside Drive Preview dialog: Enter opens inspector, first Escape closes
    // only the inspector (keeping Preview open), and second Escape closes the Preview dialog.
    const handbookNode = canvasRegion.locator(".react-flow__node").filter({ hasText: "Handbook" });
    await handbookNode.focus();
    await page.keyboard.press("Enter");
    const inspector = preview.getByRole("complementary", { name: t("work", "graph.inspector") });
    await expect(inspector).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(inspector).toHaveCount(0);
    await expect(preview).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(preview).toHaveCount(0);

    // Re-open preview, inspect resolved file node, and navigate to the wiki page.
    await filesList.getByRole("button", { name: "architecture.canvas" }).click();
    await expect(preview).toBeVisible();
    await handbookCard.click();
    await expect(inspector).toBeVisible();
    await inspector.getByRole("button", { name: t("work", "canvas.file.openPage") }).click();
    await expect(page).toHaveURL(/\/wiki\/handbook/);
  });

  test("Assignment, Routine, and Debate toggle List <-> Graph with node inspection and full WCAG contrast", async ({
    page,
    t,
    seedUser,
    signIn,
    apiAs,
  }) => {
    const owner = await seedUser({ workspace: "Graph Views" });
    const api = await apiAs(owner);
    const base = `/api/v1/workspaces/${owner.workspace.id}`;
    const { channels } = (await (await api.get(`${base}/channels`)).json()) as {
      channels: { id: string; isGeneral: boolean }[];
    };
    const general = channels.find((channel) => channel.isGeneral)?.id ?? "";
    const suffix = Date.now().toString(36);
    const agentRes = await api.post(`${base}/agents`, {
      data: {
        name: "GraphAgent",
        handle: `graphagent${suffix}`,
        role: "assistant",
        channelIds: [general],
      },
    });
    expect(agentRes.ok()).toBe(true);
    const { id: agentId } = (await agentRes.json()) as { id: string };

    // 1. Assignment with a pending human decision -> verify amber rail + contrast.
    const asgRes = await api.post(`${base}/assignments`, {
      data: {
        title: "Verify graph assignment",
        goal: [
          "Coordinate release checks.",
          '[[tool:ask_decision {"question":"Proceed with cutover?","options":["Yes","Wait"]}]]',
        ].join("\n"),
        agentId,
        channelId: general,
      },
    });
    expect(asgRes.ok()).toBe(true);
    const { id: assignmentId } = (await asgRes.json()) as { id: string };

    await signIn(owner);
    await page.goto(`/workspace/${owner.workspace.id}/assignments/${assignmentId}`);
    const panel = page.getByRole("region", { name: t("work", "asg.panel") });
    await panel.getByRole("button", { name: t("work", "asg.start") }).click();
    await panel.getByRole("tab", { name: new RegExp(`^${t("work", "asg.tab.waiting")}`) }).click();
    await expect(panel.getByText("Proceed with cutover?", { exact: true })).toBeVisible({ timeout: 60_000 });

    const asgToggle = page.getByRole("group", { name: t("work", "view.mode") });
    await asgToggle.getByRole("button", { name: t("work", "view.graph") }).click();
    const asgGraph = page.getByRole("region", { name: t("work", "asg.graph.label") });
    await expect(asgGraph).toBeVisible();
    const decisionNode = asgGraph.locator('.work-graph__node[data-decision="true"]').filter({
      hasText: "Proceed with cutover?",
    });
    await expect(decisionNode).toBeVisible();
    await assertGraphContrastAndMotion(page);
    await decisionNode.click();
    const asgInspector = page.getByRole("complementary", { name: t("work", "graph.inspector") });
    await expect(asgInspector).toBeVisible();
    await asgInspector.getByRole("button", { name: t("work", "graph.inspector.close") }).focus();
    await page.keyboard.press("Escape");
    await expect(asgInspector).toHaveCount(0);
    await asgToggle.getByRole("button", { name: t("work", "view.list") }).click();
    await expect(page.getByRole("region", { name: t("work", "asg.panel") })).toBeVisible();

    // 2. Routine triggers -> agent -> target graph toggle.
    const rtnRes = await api.post(`${base}/routines`, {
      data: {
        name: "Daily graph digest",
        agentId,
        prompt: "Summarize open items.",
        trigger: { kind: "webhook" },
        target: { kind: "channel", channelId: general },
        active: true,
      },
    });
    expect(rtnRes.ok()).toBe(true);

    await page.goto(`/workspace/${owner.workspace.id}/routines`);
    const rtnCard = page.getByRole("article", { name: "Daily graph digest" });
    await rtnCard
      .getByRole("button", { name: t("work", "recur.details", { name: "Daily graph digest" }) })
      .click();
    await rtnCard
      .getByRole("group", { name: t("work", "view.mode") })
      .getByRole("button", { name: t("work", "view.graph") })
      .click();
    const rtnGraph = rtnCard.getByRole("region", { name: t("work", "recur.graph.label") });
    await expect(rtnGraph).toBeVisible();
    await expect(rtnGraph.locator(".work-graph__node")).toHaveCount(3);
    await expect(rtnGraph.locator('.work-graph__node[data-decision="true"]')).toHaveCount(0);

    // 3. Debate graph toggle.
    const debRes = await api.post(`${base}/debates`, {
      data: {
        title: "Use visual graphs?",
        goal: "Decide on visual graphs for debates.",
        agentIds: [agentId],
        channelId: general,
        rounds: 0,
      },
    });
    expect(debRes.ok()).toBe(true);
    const { id: debateId } = (await debRes.json()) as { id: string };

    await page.goto(`/workspace/${owner.workspace.id}/debates/${debateId}`);
    const debToggle = page.getByRole("group", { name: t("debates", "view.mode") });
    await debToggle.getByRole("button", { name: t("debates", "view.graph") }).click();
    await expect(page.getByRole("region", { name: t("debates", "graph.label") })).toBeVisible();
    await debToggle.getByRole("button", { name: t("debates", "view.list") }).click();
    await expect(page.getByRole("region", { name: t("debates", "graph.label") })).toHaveCount(0);
  });
});
