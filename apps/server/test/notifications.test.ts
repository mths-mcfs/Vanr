// Bulk notification reclassify: groups updates by (tab, ruleId), skips unchanged rows,
// publishes exact notification.shown/hidden SSE events + counts_updated, and stays O(groups) SQL.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AppNotification, NotificationSettings } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { DEFAULT_SETTINGS } from "@vanr/engine/notify-rules";
import { eq } from "drizzle-orm";
import { createWorkspace, joinWorkspace } from "../src/members";
import { reclassify } from "../src/notifications";
import type { RealtimeEvent } from "../src/realtime/hub";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { seedChannel } from "./seed";

const clock = new Date("2026-12-01T12:00:00Z");
let server: RunningServer;
const published: { target: string; event: RealtimeEvent }[] = [];

beforeAll(async () => {
  server = await startTestServer({ now: () => clock });
  server.deps.hub.onPublish((target, event) => published.push({ target, event }));
}, 60_000);
afterAll(() => server?.stop(), SERVER_TEST_MS);

let seq = 0;
const email = (who: string) => `${who}${++seq}@notif-batch.test`;

async function countSql<T>(fn: () => Promise<T>): Promise<{ result: T; queries: number }> {
  const client = (
    server.deps.db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }
  ).$client;
  const orig = client.query.bind(client);
  let queries = 0;
  client.query = (...args: unknown[]) => {
    queries++;
    return orig(...args);
  };
  try {
    const result = await fn();
    return { result, queries };
  } finally {
    client.query = orig;
  }
}

describe("notifications bulk reclassify", () => {
  test(
    "groups changed rows by (tab, ruleId), skips unchanged/done rows, and publishes exact SSE events",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const beto = await signedIn(server, "Beto", email("beto"));
      const { workspaceId, defaultChannelId } = await createWorkspace(server.deps.db, {
        name: "NotifBatch",
        context: "",
        user: ana.user,
      });
      await joinWorkspace(server.deps.db, {
        workspaceId,
        userId: beto.user.id,
        name: "Beto",
        role: "member",
      });
      const chB = await seedChannel(server, workspaceId, {
        name: `ops-${++seq}`,
        visibility: "public",
        members: [ana, beto],
      });
      const chUnchanged = await seedChannel(server, workspaceId, {
        name: `quiet-${++seq}`,
        visibility: "public",
        members: [ana, beto],
      });

      const db = server.deps.db;
      const toFyiVisibleIds: string[] = [];
      const toActionRuleIds: string[] = [];
      const snoozedToFyiId = newId("ntf");
      const unchangedId = newId("ntf");
      const waitingId = newId("ntf");
      const doneId = newId("ntf");

      const inserts: (typeof schema.notifications.$inferInsert)[] = [];
      for (let i = 0; i < 30; i++) {
        const id = newId("ntf");
        toFyiVisibleIds.push(id);
        inserts.push({
          id,
          workspaceId,
          userId: ana.user.id,
          kind: "mention",
          groupKey: `mention:gen-${i}`,
          waiting: false,
          tab: "action_needed",
          critical: false,
          reason: "mentioned",
          ruleId: null,
          priority: null,
          actors: [{ type: "person", id: beto.user.id }],
          source: { channelId: defaultChannelId, messageId: `m_gen_${i}`, label: "#general" },
          latest: { text: `gen ${i}` },
        });
      }
      for (let i = 0; i < 20; i++) {
        const id = newId("ntf");
        toActionRuleIds.push(id);
        inserts.push({
          id,
          workspaceId,
          userId: ana.user.id,
          kind: "reaction",
          groupKey: `reaction:ops-${i}`,
          waiting: false,
          tab: "fyi",
          critical: false,
          reason: "reacted",
          ruleId: null,
          priority: null,
          actors: [{ type: "person", id: beto.user.id }],
          source: { channelId: chB, messageId: `m_ops_${i}`, label: "#ops" },
          latest: { text: `ops ${i}`, emojis: ["+1"] },
        });
      }
      // Snoozed notice whose tab changes: must publish notification.hidden, not notification.shown.
      inserts.push({
        id: snoozedToFyiId,
        workspaceId,
        userId: ana.user.id,
        kind: "mention",
        groupKey: "mention:snoozed",
        waiting: false,
        tab: "action_needed",
        critical: false,
        reason: "mentioned",
        ruleId: null,
        priority: null,
        mutedUntil: new Date(clock.getTime() + 3_600_000),
        actors: [{ type: "person", id: beto.user.id }],
        source: { channelId: defaultChannelId, messageId: "m_snoozed", label: "#general" },
        latest: { text: "snoozed" },
      });
      // Unchanged notice: already action_needed with ruleId: null and no matching rule.
      inserts.push({
        id: unchangedId,
        workspaceId,
        userId: ana.user.id,
        kind: "mention",
        groupKey: "mention:unchanged",
        waiting: false,
        tab: "action_needed",
        critical: false,
        reason: "mentioned",
        ruleId: null,
        priority: null,
        actors: [{ type: "person", id: beto.user.id }],
        source: { channelId: chUnchanged, messageId: "m_unchanged", label: "#quiet" },
        latest: { text: "unchanged" },
      });
      // Open waiting request in #general: stays action_needed (rule_fyi cannot downgrade waiting).
      inserts.push({
        id: waitingId,
        workspaceId,
        userId: ana.user.id,
        kind: "approval",
        groupKey: "approval:open-1",
        waiting: true,
        tab: "action_needed",
        critical: false,
        reason: "approval_requested",
        ruleId: null,
        priority: null,
        actors: [{ type: "person", id: beto.user.id }],
        source: { channelId: defaultChannelId, approvalId: "apv_1" },
        latest: { title: "Approve" },
      });
      // Done notice in #general: excluded from reclassify entirely.
      inserts.push({
        id: doneId,
        workspaceId,
        userId: ana.user.id,
        kind: "mention",
        groupKey: "mention:done",
        waiting: false,
        tab: "action_needed",
        critical: false,
        reason: "mentioned",
        ruleId: null,
        priority: null,
        doneAt: new Date(clock.getTime() - 60_000),
        actors: [{ type: "person", id: beto.user.id }],
        source: { channelId: defaultChannelId, messageId: "m_done", label: "#general" },
        latest: { text: "done" },
      });
      await db.insert(schema.notifications).values(inserts);

      const settings: NotificationSettings = {
        ...DEFAULT_SETTINGS,
        rules: [
          {
            id: "rule_fyi",
            channelId: defaultChannelId,
            tab: "fyi",
          },
          {
            id: "rule_ops",
            channelId: chB,
            tab: "action_needed",
          },
        ],
      };

      published.length = 0;
      const { result: changedCount, queries } = await countSql(() =>
        reclassify(server.deps, workspaceId, ana.user.id, settings),
      );

      // 30 visible toFyi + 1 snoozed toFyi + 20 toActionRule = 51 changed rows.
      expect(changedCount).toBe(51);
      // 1 SELECT + 2 bulk UPDATEs (one per distinct (tab, ruleId) group) + 1 countsFor = 4 SQL.
      expect(queries).toBe(4);

      const shown = published.filter((p) => p.event.type === "notification.shown");
      const hidden = published.filter((p) => p.event.type === "notification.hidden");
      const countsUpdated = published.filter((p) => p.event.type === "notification.counts_updated");

      expect(shown).toHaveLength(50);
      expect(hidden).toHaveLength(1);
      expect(hidden[0]?.event).toEqual({ type: "notification.hidden", id: snoozedToFyiId });
      expect(countsUpdated).toHaveLength(1);

      const shownMap = new Map(
        shown.map((p) => {
          const n = p.event.notification as AppNotification;
          return [n.id, n];
        }),
      );
      for (const id of toFyiVisibleIds) {
        expect(shownMap.get(id)).toMatchObject({ tab: "fyi", ruleId: "rule_fyi" });
      }
      for (const id of toActionRuleIds) {
        expect(shownMap.get(id)).toMatchObject({ tab: "action_needed", ruleId: "rule_ops" });
      }
      expect(shownMap.has(unchangedId)).toBe(false);
      expect(shownMap.has(waitingId)).toBe(false);
      expect(shownMap.has(doneId)).toBe(false);

      // Done row stayed untouched in DB.
      const [doneRow] = await db
        .select()
        .from(schema.notifications)
        .where(eq(schema.notifications.id, doneId));
      expect(doneRow).toMatchObject({ tab: "action_needed", ruleId: null });

      // Re-running reclassify with identical settings updates 0 rows and emits 0 SSE events.
      published.length = 0;
      const second = await countSql(() => reclassify(server.deps, workspaceId, ana.user.id, settings));
      expect(second.result).toBe(0);
      expect(second.queries).toBe(1);
      expect(published).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );
});
