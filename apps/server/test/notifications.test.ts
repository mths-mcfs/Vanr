// Bulk notification reclassify: groups updates by (tab, ruleId), skips unchanged rows,
// publishes exact notification.shown/hidden SSE events + counts_updated, and stays O(groups) SQL.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AppNotification, NotificationSettings } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { DEFAULT_SETTINGS } from "@vanr/engine/notify-rules";
import { eq, inArray } from "drizzle-orm";
import postgres from "postgres";
import { createWorkspace, joinWorkspace } from "../src/members";
import { countsFor, notify, reclassify } from "../src/notifications";
import { saveSettings } from "../src/notify-settings";
import type { RealtimeEvent } from "../src/realtime/hub";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";
import { seedChannel } from "./seed";

let clock = new Date("2026-12-01T12:00:00Z");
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
    server.deps.db as unknown as {
      $client: {
        query: (...args: unknown[]) => Promise<unknown>;
        transaction: <R>(
          cb: (tx: { query: (...args: unknown[]) => Promise<unknown> }) => Promise<R>,
        ) => Promise<R>;
      };
    }
  ).$client;
  const origQuery = client.query.bind(client);
  const origTx = client.transaction.bind(client);
  let queries = 0;
  client.query = (...args: unknown[]) => {
    queries++;
    return origQuery(...args);
  };
  client.transaction = (cb) =>
    origTx((tx) => {
      const origTxQuery = tx.query.bind(tx);
      tx.query = (...args: unknown[]) => {
        queries++;
        return origTxQuery(...args);
      };
      return cb(tx);
    });
  try {
    const result = await fn();
    return { result, queries };
  } finally {
    client.query = origQuery;
    client.transaction = origTx;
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
      // 1 SELECT + 1 SELECT FOR SHARE + 1 guarded bulk UPDATE + 1 countsFor = 4 SQL.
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

  test(
    "does not overwrite a concurrent routine_report -> routine_alert upgrade with stale classification (even with frozen clock)",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const beto = await signedIn(server, "Beto", email("beto"));
      const { workspaceId, defaultChannelId } = await createWorkspace(server.deps.db, {
        name: "NotifRace",
        context: "",
        user: ana.user,
      });
      await joinWorkspace(server.deps.db, {
        workspaceId,
        userId: beto.user.id,
        name: "Beto",
        role: "member",
      });
      const db = server.deps.db;
      const routineKey = `routine:rtn_${newId("r")}`;

      // Seed [mention, routine_report, mention] all initially in action_needed (no rule).
      const m1Id = newId("ntf");
      const routineId = newId("ntf");
      const m2Id = newId("ntf");
      await db.insert(schema.notifications).values([
        {
          id: m1Id,
          workspaceId,
          userId: ana.user.id,
          kind: "mention",
          groupKey: `mention:race-1-${++seq}`,
          waiting: false,
          tab: "action_needed",
          critical: false,
          reason: "mentioned",
          ruleId: null,
          priority: null,
          actors: [{ type: "person", id: beto.user.id }],
          source: { channelId: defaultChannelId, messageId: "m_race_1", label: "#general" },
          latest: { text: "first mention" },
          createdAt: clock,
          updatedAt: clock,
        },
        {
          id: routineId,
          workspaceId,
          userId: ana.user.id,
          kind: "routine_report",
          groupKey: routineKey,
          waiting: false,
          tab: "action_needed",
          critical: false,
          reason: "routine_report",
          ruleId: null,
          priority: "action_needed",
          actors: [],
          source: { channelId: defaultChannelId, label: "Daily report" },
          latest: { title: "Daily report ok" },
          createdAt: clock,
          updatedAt: clock,
        },
        {
          id: m2Id,
          workspaceId,
          userId: ana.user.id,
          kind: "mention",
          groupKey: `mention:race-2-${++seq}`,
          waiting: false,
          tab: "action_needed",
          critical: false,
          reason: "mentioned",
          ruleId: null,
          priority: null,
          actors: [{ type: "person", id: beto.user.id }],
          source: { channelId: defaultChannelId, messageId: "m_race_2", label: "#general" },
          latest: { text: "second mention" },
          createdAt: clock,
          updatedAt: clock,
        },
      ]);

      // New settings put mentions and routine_report into FYI, while routine_alert stays in action_needed.
      const nextSettings: NotificationSettings = {
        ...DEFAULT_SETTINGS,
        rules: [
          { id: "rule_mention", kind: "mention", tab: "fyi" },
          { id: "rule_report", kind: "routine_report", tab: "fyi" },
          { id: "rule_alert", kind: "routine_alert", tab: "action_needed" },
        ],
      };
      await saveSettings(db, workspaceId, ana.user.id, nextSettings, clock);

      // Intercept right after reclassify()'s initial SELECT and before its batched UPDATE to inject a
      // concurrent notify() upgrading routine_report -> routine_alert on the exact same frozen clock.
      const client = (db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } })
        .$client;
      const orig = client.query.bind(client);
      let injected = false;
      client.query = async (...args: unknown[]) => {
        const sqlText = typeof args[0] === "string" ? args[0] : "";
        const res = await orig(...args);
        if (!injected && sqlText.startsWith("select ") && sqlText.includes('from "notifications"')) {
          injected = true;
          client.query = orig;
          await notify(server.deps, {
            workspaceId,
            userId: ana.user.id,
            kind: "routine_alert",
            priority: "action_needed",
            groupKey: routineKey,
            source: { channelId: defaultChannelId, label: "Daily report" },
            latest: { title: "Daily report failed" },
          });
        }
        return res;
      };

      published.length = 0;
      let changedCount = -1;
      try {
        changedCount = await reclassify(server.deps, workspaceId, ana.user.id, nextSettings);
      } finally {
        client.query = orig;
      }

      expect(injected).toBe(true);
      // Only the two mentions should be updated by reclassify(); the upgraded routine_alert must be skipped.
      expect(changedCount).toBe(2);

      const [routineAfter] = await db
        .select()
        .from(schema.notifications)
        .where(eq(schema.notifications.id, routineId));
      expect(routineAfter).toMatchObject({
        kind: "routine_alert",
        tab: "action_needed",
        ruleId: "rule_alert",
      });

      const [m1After] = await db.select().from(schema.notifications).where(eq(schema.notifications.id, m1Id));
      const [m2After] = await db.select().from(schema.notifications).where(eq(schema.notifications.id, m2Id));
      expect(m1After).toMatchObject({ tab: "fyi", ruleId: "rule_mention" });
      expect(m2After).toMatchObject({ tab: "fyi", ruleId: "rule_mention" });

      // Ensure routine_alert was NEVER published with stale fyi/rule_report classification.
      const routineEvents = published
        .filter((p) => p.event.type === "notification.shown")
        .map((p) => p.event.notification as AppNotification)
        .filter((n) => n.id === routineId);
      expect(routineEvents).toHaveLength(1);
      expect(routineEvents[0]).toMatchObject({
        kind: "routine_alert",
        tab: "action_needed",
        ruleId: "rule_alert",
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "reclassifies 500 notifications across multiple rules in O(1) SQL queries",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const beto = await signedIn(server, "Beto", email("beto"));
      const { workspaceId, defaultChannelId } = await createWorkspace(server.deps.db, {
        name: "Notif500",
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
        name: `bulk-${++seq}`,
        visibility: "public",
        members: [ana, beto],
      });

      const rows: (typeof schema.notifications.$inferInsert)[] = Array.from({ length: 500 }, (_, i) => ({
        id: newId("ntf"),
        workspaceId,
        userId: ana.user.id,
        kind: i % 2 === 0 ? ("mention" as const) : ("reaction" as const),
        groupKey: `bulk:${i}`,
        waiting: false,
        tab: i % 2 === 0 ? ("action_needed" as const) : ("fyi" as const),
        critical: false,
        reason: i % 2 === 0 ? "mentioned" : "reacted",
        ruleId: null,
        priority: null,
        actors: [{ type: "person" as const, id: beto.user.id }],
        source: { channelId: i % 2 === 0 ? defaultChannelId : chB, messageId: `m_500_${i}` },
        latest: { text: `msg ${i}` },
      }));
      await server.deps.db.insert(schema.notifications).values(rows);

      const settings: NotificationSettings = {
        ...DEFAULT_SETTINGS,
        rules: [
          { id: "r_fyi", channelId: defaultChannelId, tab: "fyi" },
          { id: "r_act", channelId: chB, tab: "action_needed" },
        ],
      };

      published.length = 0;
      const { result, queries } = await countSql(() =>
        reclassify(server.deps, workspaceId, ana.user.id, settings),
      );
      expect(result).toBe(500);
      // 1 SELECT + 1 SELECT FOR SHARE + 1 chunked bulk UPDATE + 1 countsFor = 4 SQL (O(1) for 500 rows).
      expect(queries).toBe(4);
    },
    SERVER_TEST_MS,
  );

  test(
    "still reclassifies mentions when read-all bumps updated_at between SELECT and UPDATE",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const beto = await signedIn(server, "Beto", email("beto"));
      const { workspaceId, defaultChannelId } = await createWorkspace(server.deps.db, {
        name: "NotifReadAllRace",
        context: "",
        user: ana.user,
      });
      await joinWorkspace(server.deps.db, {
        workspaceId,
        userId: beto.user.id,
        name: "Beto",
        role: "member",
      });
      const db = server.deps.db;
      const ids = [newId("ntf"), newId("ntf"), newId("ntf")];
      await db.insert(schema.notifications).values(
        ids.map((id, i) => ({
          id,
          workspaceId,
          userId: ana.user.id,
          kind: "mention" as const,
          groupKey: `mention:readall-${++seq}-${i}`,
          waiting: false,
          tab: "action_needed" as const,
          critical: false,
          reason: "mentioned",
          ruleId: null,
          priority: null,
          actors: [{ type: "person" as const, id: beto.user.id }],
          source: { channelId: defaultChannelId, messageId: `m_ra_${i}` },
          latest: { text: `mention ${i}` },
          createdAt: clock,
          updatedAt: clock,
        })),
      );

      const settings: NotificationSettings = {
        ...DEFAULT_SETTINGS,
        rules: [{ id: "rule_fyi", kind: "mention", tab: "fyi" }],
      };
      await saveSettings(db, workspaceId, ana.user.id, settings, clock);

      const client = (db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } })
        .$client;
      const orig = client.query.bind(client);
      let injected = false;
      const prevClock = clock;
      client.query = async (...args: unknown[]) => {
        const sqlText = typeof args[0] === "string" ? args[0] : "";
        const res = await orig(...args);
        if (!injected && sqlText.startsWith("select ") && sqlText.includes('from "notifications"')) {
          injected = true;
          client.query = orig;
          clock = new Date(prevClock.getTime() + 5_000);
          const resp = await ana.browser.json(
            `/api/v1/workspaces/${workspaceId}/notifications/read-all`,
            "POST",
            {},
          );
          expect(resp.status).toBe(200);
        }
        return res;
      };

      let changedCount = -1;
      try {
        changedCount = await reclassify(server.deps, workspaceId, ana.user.id, settings);
      } finally {
        client.query = orig;
        clock = prevClock;
      }

      expect(injected).toBe(true);
      expect(changedCount).toBe(3);

      const after = await db.select().from(schema.notifications).where(inArray(schema.notifications.id, ids));
      expect(after).toHaveLength(3);
      for (const row of after) {
        expect(row).toMatchObject({ tab: "fyi", ruleId: "rule_fyi" });
        expect(row.readAt).not.toBeNull();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "still applies rule B when a concurrent earlier rule A updates rule_id between B's SELECT and UPDATE",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const beto = await signedIn(server, "Beto", email("beto"));
      const { workspaceId, defaultChannelId } = await createWorkspace(server.deps.db, {
        name: "NotifPutRace",
        context: "",
        user: ana.user,
      });
      await joinWorkspace(server.deps.db, {
        workspaceId,
        userId: beto.user.id,
        name: "Beto",
        role: "member",
      });
      const db = server.deps.db;
      const ids = [newId("ntf"), newId("ntf"), newId("ntf")];
      await db.insert(schema.notifications).values(
        ids.map((id, i) => ({
          id,
          workspaceId,
          userId: ana.user.id,
          kind: "mention" as const,
          groupKey: `mention:putrace-${++seq}-${i}`,
          waiting: false,
          tab: "action_needed" as const,
          critical: false,
          reason: "mentioned",
          ruleId: null,
          priority: null,
          actors: [{ type: "person" as const, id: beto.user.id }],
          source: { channelId: defaultChannelId, messageId: `m_pr_${i}` },
          latest: { text: `mention ${i}` },
          createdAt: clock,
          updatedAt: clock,
        })),
      );

      const settingsA: NotificationSettings = {
        ...DEFAULT_SETTINGS,
        rules: [{ id: "rule_a", kind: "mention", tab: "action_needed" }],
      };
      const settingsB: NotificationSettings = {
        ...DEFAULT_SETTINGS,
        rules: [{ id: "rule_b", kind: "mention", tab: "fyi" }],
      };
      // A is saved first; A's reclassify writes action_needed/rule_a before B saves and finishes its UPDATE.
      await saveSettings(db, workspaceId, ana.user.id, settingsA, clock);

      const client = (db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } })
        .$client;
      const orig = client.query.bind(client);
      let injected = false;
      client.query = async (...args: unknown[]) => {
        const sqlText = typeof args[0] === "string" ? args[0] : "";
        const res = await orig(...args);
        if (!injected && sqlText.startsWith("select ") && sqlText.includes('from "notifications"')) {
          injected = true;
          client.query = orig;
          // A's reclassify lands first and writes action_needed/rule_a onto all 3 mentions, then B is saved.
          expect(await reclassify(server.deps, workspaceId, ana.user.id, settingsA)).toBe(3);
          await saveSettings(db, workspaceId, ana.user.id, settingsB, clock);
        }
        return res;
      };

      let changedB = -1;
      try {
        changedB = await reclassify(server.deps, workspaceId, ana.user.id, settingsB);
      } finally {
        client.query = orig;
      }

      expect(injected).toBe(true);
      expect(changedB).toBe(3);

      const after = await db.select().from(schema.notifications).where(inArray(schema.notifications.id, ids));
      expect(after).toHaveLength(3);
      for (const row of after) {
        expect(row).toMatchObject({ tab: "fyi", ruleId: "rule_b" });
      }
      const counts = await countsFor(db, workspaceId, ana.user.id, clock);
      expect(counts).toMatchObject({ actionNeeded: 0, badge: 0, fyi: 3 });
    },
    SERVER_TEST_MS,
  );

  test(
    "does not let stale rule A overwrite rule B when B's UPDATE runs before A's UPDATE (B -> A order)",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const beto = await signedIn(server, "Beto", email("beto"));
      const { workspaceId, defaultChannelId } = await createWorkspace(server.deps.db, {
        name: "NotifPutRaceBA",
        context: "",
        user: ana.user,
      });
      await joinWorkspace(server.deps.db, {
        workspaceId,
        userId: beto.user.id,
        name: "Beto",
        role: "member",
      });
      const db = server.deps.db;
      const ids = [newId("ntf"), newId("ntf"), newId("ntf")];
      await db.insert(schema.notifications).values(
        ids.map((id, i) => ({
          id,
          workspaceId,
          userId: ana.user.id,
          kind: "mention" as const,
          groupKey: `mention:putrace-ba-${++seq}-${i}`,
          waiting: false,
          tab: "action_needed" as const,
          critical: false,
          reason: "mentioned",
          ruleId: null,
          priority: null,
          actors: [{ type: "person" as const, id: beto.user.id }],
          source: { channelId: defaultChannelId, messageId: `m_pr_ba_${i}` },
          latest: { text: `mention ${i}` },
          createdAt: clock,
          updatedAt: clock,
        })),
      );

      const settingsA: NotificationSettings = {
        ...DEFAULT_SETTINGS,
        rules: [{ id: "rule_a", kind: "mention", tab: "action_needed" }],
      };
      const settingsB: NotificationSettings = {
        ...DEFAULT_SETTINGS,
        rules: [{ id: "rule_b", kind: "mention", tab: "fyi" }],
      };
      // Persisted settings end at B (A saved, then B saved).
      await saveSettings(db, workspaceId, ana.user.id, settingsA, clock);
      await saveSettings(db, workspaceId, ana.user.id, settingsB, clock);

      // Intercept right after A's initial SELECT (before A's UPDATE) and run B's full reclassify()
      // first so B moves all 3 mentions to fyi/rule_b before A executes its UPDATE.
      const client = (db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } })
        .$client;
      const orig = client.query.bind(client);
      let injected = false;
      const publishedAfterB: { target: string; event: RealtimeEvent }[] = [];
      client.query = async (...args: unknown[]) => {
        const sqlText = typeof args[0] === "string" ? args[0] : "";
        const res = await orig(...args);
        if (!injected && sqlText.startsWith("select ") && sqlText.includes('from "notifications"')) {
          injected = true;
          client.query = orig;
          expect(await reclassify(server.deps, workspaceId, ana.user.id, settingsB)).toBe(3);
          // Snapshot events published after B finished (i.e. anything A publishes).
          published.length = 0;
        }
        return res;
      };

      let changedA = -1;
      try {
        changedA = await reclassify(server.deps, workspaceId, ana.user.id, settingsA);
        publishedAfterB.push(...published);
      } finally {
        client.query = orig;
      }

      expect(injected).toBe(true);
      expect(changedA).toBe(0);

      const after = await db.select().from(schema.notifications).where(inArray(schema.notifications.id, ids));
      expect(after).toHaveLength(3);
      for (const row of after) {
        expect(row).toMatchObject({ tab: "fyi", ruleId: "rule_b" });
      }
      const counts = await countsFor(db, workspaceId, ana.user.id, clock);
      expect(counts).toMatchObject({ actionNeeded: 0, badge: 0, fyi: 3 });

      // Stale A must NOT publish action_needed/rule_a events after B already settled fyi/rule_b.
      const staleEvents = publishedAfterB
        .filter((p) => p.event.type === "notification.shown")
        .map((p) => p.event.notification as AppNotification)
        .filter((n) => n.ruleId === "rule_a");
      expect(staleEvents).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "publishes each 1,000-row chunk on commit so chunk 1 events never trail behind a rule switch before chunk 2",
    async () => {
      const ana = await signedIn(server, "Ana", email("ana"));
      const beto = await signedIn(server, "Beto", email("beto"));
      const { workspaceId, defaultChannelId } = await createWorkspace(server.deps.db, {
        name: "NotifChunkPublish",
        context: "",
        user: ana.user,
      });
      await joinWorkspace(server.deps.db, {
        workspaceId,
        userId: beto.user.id,
        name: "Beto",
        role: "member",
      });
      const db = server.deps.db;
      const total = 1_001;
      const ids = Array.from({ length: total }, () => newId("ntf"));
      for (let i = 0; i < total; i += 250) {
        const slice = ids.slice(i, i + 250);
        await db.insert(schema.notifications).values(
          slice.map((id, offset) => ({
            id,
            workspaceId,
            userId: ana.user.id,
            kind: "mention" as const,
            groupKey: `mention:chunkpub-${++seq}-${i + offset}`,
            waiting: false,
            tab: "action_needed" as const,
            critical: false,
            reason: "mentioned",
            ruleId: null,
            priority: null,
            actors: [{ type: "person" as const, id: beto.user.id }],
            source: { channelId: defaultChannelId, messageId: `m_cp_${i + offset}` },
            latest: { text: `chunk pub ${i + offset}` },
            createdAt: clock,
            updatedAt: clock,
          })),
        );
      }

      const settingsA: NotificationSettings = {
        ...DEFAULT_SETTINGS,
        rules: [{ id: "rule_a", kind: "mention", tab: "action_needed" }],
      };
      const settingsB: NotificationSettings = {
        ...DEFAULT_SETTINGS,
        rules: [{ id: "rule_b", kind: "mention", tab: "fyi" }],
      };
      await saveSettings(db, workspaceId, ana.user.id, settingsA, clock);

      // Pause A right before chunk 2 starts (after chunk 1 has committed and published), let B
      // save and reclassify all 1,001 mentions to fyi/rule_b, then resume A.
      const client = (
        db as unknown as {
          $client: {
            transaction: <R>(cb: (tx: unknown) => Promise<R>) => Promise<R>;
          };
        }
      ).$client;
      const origTx = client.transaction.bind(client);
      let txCount = 0;
      let switched = false;
      client.transaction = async (cb) => {
        txCount++;
        if (txCount === 2 && !switched) {
          switched = true;
          client.transaction = origTx;
          await saveSettings(db, workspaceId, ana.user.id, settingsB, clock);
          expect(await reclassify(server.deps, workspaceId, ana.user.id, settingsB)).toBe(total);
        }
        return origTx(cb);
      };

      published.length = 0;
      try {
        await reclassify(server.deps, workspaceId, ana.user.id, settingsA);
      } finally {
        client.transaction = origTx;
      }

      expect(switched).toBe(true);
      const lastShownById = new Map<string, AppNotification>();
      for (const p of published) {
        if (p.event.type !== "notification.shown") continue;
        const n = p.event.notification as AppNotification;
        lastShownById.set(n.id, n);
      }
      expect(lastShownById.size).toBe(total);
      for (const id of ids) {
        expect(lastShownById.get(id)).toMatchObject({ tab: "fyi", ruleId: "rule_b" });
      }
      const counts = await countsFor(db, workspaceId, ana.user.id, clock);
      expect(counts).toMatchObject({ actionNeeded: 0, badge: 0, fyi: total });
    },
    SERVER_TEST_MS,
  );
});

const onPostgres = (name: string) => (TEST_POSTGRES_URL ? name : `${name} (skipped: ${NO_POSTGRES})`);

async function waitForLockWait(pg: ReturnType<typeof postgres>, pattern: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await pg`
      select 1
      from pg_stat_activity
      where datname = current_database()
        and pid <> pg_backend_pid()
        and wait_event_type = 'Lock'
        and query ilike ${pattern}
    `;
    if (rows.length > 0) return;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for lock matching ${pattern}`);
}

describe.skipIf(!TEST_POSTGRES_URL)(onPostgres("notifications reclassify lock-wait on Postgres"), () => {
  test(
    "linearizes PUT B behind PUT A via FOR SHARE on notification_settings while PUT A waits on a notification row lock",
    async () => {
      const dbUrl = await testDatabaseUrl("notif_reclassify");
      const pgServer = await startTestServer({ env: { DATABASE_URL: dbUrl } });
      const locker = postgres(dbUrl, { max: 2, onnotice: () => {} });
      let held: Awaited<ReturnType<typeof locker.reserve>> | null = null;
      try {
        const ana = await signedIn(pgServer, "Ana", "ana@notif-pg.test");
        const beto = await signedIn(pgServer, "Beto", "beto@notif-pg.test");
        const { workspaceId, defaultChannelId } = await createWorkspace(pgServer.deps.db, {
          name: "NotifPgLock",
          context: "",
          user: ana.user,
        });
        await joinWorkspace(pgServer.deps.db, {
          workspaceId,
          userId: beto.user.id,
          name: "Beto",
          role: "member",
        });

        const reactionId = newId("ntf");
        const mentionIds = [newId("ntf"), newId("ntf"), newId("ntf")];
        await pgServer.deps.db.insert(schema.notifications).values([
          {
            id: reactionId,
            workspaceId,
            userId: ana.user.id,
            kind: "reaction",
            groupKey: "reaction:pg-lock-1",
            waiting: false,
            tab: "fyi",
            critical: false,
            reason: "reacted",
            ruleId: null,
            priority: null,
            actors: [{ type: "person", id: beto.user.id }],
            source: { channelId: defaultChannelId, messageId: "m_pg_r" },
            latest: { text: "r", emojis: ["+1"] },
          },
          ...mentionIds.map((id, i) => ({
            id,
            workspaceId,
            userId: ana.user.id,
            kind: "mention" as const,
            groupKey: `mention:pg-lock-${i}`,
            waiting: false,
            tab: "action_needed" as const,
            critical: false,
            reason: "mentioned",
            ruleId: null,
            priority: null,
            actors: [{ type: "person" as const, id: beto.user.id }],
            source: { channelId: defaultChannelId, messageId: `m_pg_${i}` },
            latest: { text: `m ${i}` },
          })),
        ]);

        // Hold FOR UPDATE on the reaction row in an external transaction.
        held = await locker.reserve();
        await held`begin`;
        await held`select id from notifications where id = ${reactionId} for update`;

        const settingsPath = `/api/v1/workspaces/${workspaceId}/notifications/settings`;
        const settingsA: NotificationSettings = {
          ...DEFAULT_SETTINGS,
          rules: [{ id: "rule_a", tab: "action_needed" }],
        };
        const settingsB: NotificationSettings = {
          ...DEFAULT_SETTINGS,
          rules: [{ id: "rule_b", kind: "mention", tab: "fyi" }],
        };

        const v0 =
          (await ana.browser.json(settingsPath, "GET")).headers.get("etag")?.replaceAll('"', "") ?? "";
        // Start PUT A: saves A, acquires FOR SHARE on notification_settings, then blocks on reactionId.
        const putA = ana.browser.json(settingsPath, "PUT", { ...settingsA, expectedVersion: v0 });
        await waitForLockWait(locker, '%update "notifications"%');
        const v1 =
          (await ana.browser.json(settingsPath, "GET")).headers.get("etag")?.replaceAll('"', "") ?? "";

        // Start PUT B: blocks on A's FOR SHARE lock on notification_settings instead of racing ahead.
        const putB = ana.browser.json(settingsPath, "PUT", { ...settingsB, expectedVersion: v1 });
        await waitForLockWait(locker, "%notification_settings%");

        // Release the reaction row lock; A commits first, then B saves and reclassifies cleanly to B.
        await held`rollback`;
        held.release();
        held = null;

        const [resA, resB] = await Promise.all([putA, putB]);
        expect(resA.status).toBe(200);
        expect(resB.status).toBe(200);

        const getSettings = await ana.browser.json(settingsPath, "GET");
        expect(getSettings.status).toBe(200);
        expect(((await getSettings.json()) as NotificationSettings).rules).toEqual(settingsB.rules);

        const after = await pgServer.deps.db
          .select()
          .from(schema.notifications)
          .where(inArray(schema.notifications.id, [reactionId, ...mentionIds]));
        const byId = new Map(after.map((r) => [r.id, r]));
        expect(byId.get(reactionId)).toMatchObject({ tab: "fyi", ruleId: null });
        for (const id of mentionIds) {
          expect(byId.get(id)).toMatchObject({ tab: "fyi", ruleId: "rule_b" });
        }

        const getCounts = await ana.browser.json(
          `/api/v1/workspaces/${workspaceId}/notifications/counts`,
          "GET",
        );
        expect(getCounts.status).toBe(200);
        expect(await getCounts.json()).toMatchObject({ actionNeeded: 0, badge: 0, fyi: 4 });
      } finally {
        if (held) {
          await held`rollback`.catch(() => {});
          held.release();
        }
        await locker.end({ timeout: 5 });
        await pgServer.stop();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "commits each 1,000-row chunk separately so concurrent read-all between chunks never deadlocks (40P01)",
    async () => {
      const dbUrl = await testDatabaseUrl("notif_reclassify_chunks");
      const pgServer = await startTestServer({ env: { DATABASE_URL: dbUrl } });
      const locker = postgres(dbUrl, { max: 4, onnotice: () => {} });
      let held1: Awaited<ReturnType<typeof locker.reserve>> | null = null;
      let heldMid: Awaited<ReturnType<typeof locker.reserve>> | null = null;
      let held2: Awaited<ReturnType<typeof locker.reserve>> | null = null;
      try {
        const ana = await signedIn(pgServer, "Ana", "ana@notif-pg-chunks.test");
        const beto = await signedIn(pgServer, "Beto", "beto@notif-pg-chunks.test");
        const { workspaceId, defaultChannelId } = await createWorkspace(pgServer.deps.db, {
          name: "NotifPgChunks",
          context: "",
          user: ana.user,
        });
        await joinWorkspace(pgServer.deps.db, {
          workspaceId,
          userId: beto.user.id,
          name: "Beto",
          role: "member",
        });

        // 1,001 mentions in action_needed; only #1 and #1,001 are unread.
        const total = 1_001;
        const ids = Array.from({ length: total }, () => newId("ntf"));
        const readTs = new Date("2026-12-01T11:00:00Z");
        for (let i = 0; i < total; i += 250) {
          const slice = ids.slice(i, i + 250);
          await pgServer.deps.db.insert(schema.notifications).values(
            slice.map((id, offset) => {
              const idx = i + offset;
              return {
                id,
                workspaceId,
                userId: ana.user.id,
                kind: "mention" as const,
                groupKey: `mention:pg-chunk-${idx}`,
                waiting: false,
                readAt: idx === 0 || idx === total - 1 ? null : readTs,
                tab: "action_needed" as const,
                critical: false,
                reason: "mentioned",
                ruleId: null,
                priority: null,
                actors: [{ type: "person" as const, id: beto.user.id }],
                source: { channelId: defaultChannelId, messageId: `m_pg_c_${idx}` },
                latest: { text: `chunk ${idx}` },
              };
            }),
          );
        }

        const firstId = ids[0] ?? "";
        const secondId = ids[1] ?? "";
        const lastId = ids[total - 1] ?? "";
        expect(firstId).not.toBe("");
        expect(secondId).not.toBe("");
        expect(lastId).not.toBe("");

        const lockRow = async (id: string) => {
          const conn = await locker.reserve();
          const [pidRow] = await conn<{ pid: number }[]>`select pg_backend_pid() as pid`;
          const pid = pidRow?.pid ?? 0;
          expect(pid).toBeGreaterThan(0);
          await conn`begin`;
          await conn`select id from notifications where id = ${id} for update`;
          return { conn, pid };
        };

        const waitBlockedBy = async (blockerPid: number | null, pattern: string) => {
          const deadline = Date.now() + 10_000;
          while (Date.now() < deadline) {
            const rows =
              blockerPid !== null
                ? await locker`
                    select 1
                    from pg_stat_activity
                    where datname = current_database()
                      and ${blockerPid} = any(pg_blocking_pids(pid))
                      and query ilike ${pattern}
                  `
                : await locker`
                    select 1
                    from pg_stat_activity
                    where datname = current_database()
                      and cardinality(pg_blocking_pids(pid)) > 0
                      and query ilike ${pattern}
                  `;
            if (rows.length > 0) return;
            await Bun.sleep(25);
          }
          throw new Error(`Timed out waiting for ${pattern} to block`);
        };

        // Lock #1 (chunk 1), #2 (chunk 1 gate), and #1,001 (chunk 2) on separate connections before PUT starts.
        const l1 = await lockRow(firstId);
        held1 = l1.conn;
        const lMid = await lockRow(secondId);
        heldMid = lMid.conn;
        const l2 = await lockRow(lastId);
        held2 = l2.conn;

        const settingsPath = `/api/v1/workspaces/${workspaceId}/notifications/settings`;
        const settingsFyi: NotificationSettings = {
          ...DEFAULT_SETTINGS,
          rules: [{ id: "rule_fyi", kind: "mention", tab: "fyi" }],
        };

        const v0 =
          (await ana.browser.json(settingsPath, "GET")).headers.get("etag")?.replaceAll('"', "") ?? "";
        // Start PUT: SELECT reads #1..#1,000 into chunk 1 and #1,001 into chunk 2, then chunk 1 blocks on #1.
        const putPromise = ana.browser.json(settingsPath, "PUT", { ...settingsFyi, expectedVersion: v0 });
        await waitBlockedBy(l1.pid, '%update "notifications"%');

        // Move #1 after #1,001 in heap scan order (same effect as /save after SELECT) and release #1;
        // chunk 1 advances and blocks on heldMid (#2) before chunk 2 starts.
        await held1`
          update notifications
          set saved_at = now(), updated_at = now() + interval '1 second'
          where id = ${firstId}
        `;
        await held1`commit`;
        held1.release();
        held1 = null;
        await waitBlockedBy(lMid.pid, '%update "notifications"%');

        // Start read-all BEFORE chunk 2 starts: it hits #1,001 first and blocks directly on held2.
        const readAllPromise = ana.browser.json(
          `/api/v1/workspaces/${workspaceId}/notifications/read-all`,
          "POST",
          {},
        );
        await waitBlockedBy(l2.pid, "%read_at%");

        // Release #2 so chunk 1 commits (releasing #1) and chunk 2 queues behind read-all on #1,001.
        await heldMid`rollback`;
        heldMid.release();
        heldMid = null;
        await waitBlockedBy(null, '%update "notifications"%');

        // Release #1,001: read-all acquires #1,001 then #1 (already released by chunk 1) and commits,
        // then chunk 2 updates #1,001 with zero 40P01 deadlock.
        await held2`rollback`;
        held2.release();
        held2 = null;

        const [putRes, readAllRes] = await Promise.all([putPromise, readAllPromise]);
        expect(putRes.status).toBe(200);
        expect(readAllRes.status).toBe(200);

        const after = await pgServer.deps.db
          .select({
            tab: schema.notifications.tab,
            ruleId: schema.notifications.ruleId,
            readAt: schema.notifications.readAt,
          })
          .from(schema.notifications)
          .where(inArray(schema.notifications.id, ids));
        expect(after).toHaveLength(total);
        for (const row of after) {
          expect(row.tab).toBe("fyi");
          expect(row.ruleId).toBe("rule_fyi");
          expect(row.readAt).not.toBeNull();
        }
      } finally {
        if (held1) {
          await held1`rollback`.catch(() => {});
          held1.release();
        }
        if (heldMid) {
          await heldMid`rollback`.catch(() => {});
          heldMid.release();
        }
        if (held2) {
          await held2`rollback`.catch(() => {});
          held2.release();
        }
        await locker.end({ timeout: 5 });
        await pgServer.stop();
      }
    },
    SERVER_TEST_MS,
  );
});
