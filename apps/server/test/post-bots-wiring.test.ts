// The server as it boots, with sectors, processes and decisions wired in: the routes answer, the domain event bus
// delivers what the services record (to the subscribers and, as id-only signals, to the browsers), a decision's
// wiki page and precedent commit or roll back together, and the stop undoes the boot in reverse (the bus, the motor,
// then the agent runtime). It runs on PGlite, and on a real Postgres with the local loop and with DBOS where the CI
// postgres job gives one.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { fromKnowledgeGap } from "../src/decisions/projectors";
import { enqueueDecision } from "../src/decisions/service";
import { DomainEventBus } from "../src/events/bus";
import { browserSignals } from "../src/events/subscribers";
import type { RealtimeEvent } from "../src/realtime/hub";
import type { RunningServer } from "../src/server";
import { body, SERVER_TEST_MS, signedIn, startTestServer, waitFor } from "./harness";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";
import { memberOf, seedWorkspace } from "./seed";

const { decisionItems, domainEvents, knowledgePages, members, memories, processes, sectorMembers } = schema;

const TARGETS = [
  { name: "PGlite", postgres: false, engine: "local" },
  { name: "Postgres", postgres: true, engine: "local" },
  { name: "Postgres with DBOS", postgres: true, engine: "dbos" },
] as const;

for (const target of TARGETS) {
  const skip = target.postgres && !TEST_POSTGRES_URL;
  describe.skipIf(skip)(skip ? `${target.name} (skipped: ${NO_POSTGRES})` : target.name, () => {
    let server: RunningServer;
    let owner: Awaited<ReturnType<typeof signedIn>>;
    let insider: Awaited<ReturnType<typeof memberOf>>;
    let outsider: Awaited<ReturnType<typeof memberOf>>;
    let workspaceId: string;
    let sectorId: string;
    const published: { target: string; event: RealtimeEvent }[] = [];
    const api = (path: string) => `/api/v1/workspaces/${workspaceId}${path}`;
    const eventsFor = (type: string, key: string, value: string) =>
      published.filter((p) => p.event.type === type && p.event[key] === value);
    const sent = (type: string, key: string, value: string) => eventsFor(type, key, value).length > 0;

    beforeAll(async () => {
      const env: Record<string, string> = target.postgres
        ? { DATABASE_URL: await testDatabaseUrl(target.engine === "dbos" ? "wiring_dbos" : "wiring") }
        : {};
      server = await startTestServer({ env, engine: target.engine });
      server.deps.hub.onPublish((t, event) => published.push({ target: t, event }));
      owner = await signedIn(server, "Ana", `ana.${target.engine}@example.com`);
      ({ workspaceId } = await seedWorkspace(server, owner));
      insider = await memberOf(server, workspaceId, "Bia", `bia.${target.engine}@example.com`);
      outsider = await memberOf(server, workspaceId, "Caio", `caio.${target.engine}@example.com`);
    }, SERVER_TEST_MS * 2);

    afterAll(async () => {
      // The last test stops it; a failure before that still frees the database and DBOS.
      if (server?.deps.processes?.live) await server.stop();
    }, SERVER_TEST_MS);

    test(
      "mounts the sectors, processes and decisions routes with the motor running",
      async () => {
        expect(server.deps.processes?.live).toBe(true);
        expect(server.deps.processes?.kind).toBe(target.engine);
        for (const path of ["/sectors", "/processes", "/decisions", "/decisions/coverage"]) {
          const res = await owner.browser.fetch(api(path));
          expect(res.status, path).toBe(200);
        }
        const created = await owner.browser.json(api("/sectors"), "POST", { name: "Sales" });
        expect(created.status).toBe(201);
        sectorId = (await body(created)).sector.id;
        await server.deps.db
          .insert(sectorMembers)
          .values({ workspaceId, sectorId, userId: insider.user.id, role: "member" });
        // Sector directory changes go to the workspace (C0-D2).
        expect(eventsFor("sector.updated", "sectorId", sectorId).map((p) => p.target)).toContain(
          `workspace:${workspaceId}`,
        );
      },
      SERVER_TEST_MS,
    );

    test(
      "the bus delivers a recorded event to its subscribers and relays it to the browsers",
      async () => {
        const eventId = await insertDomainEvent(server.deps.db, {
          workspaceId,
          sectorId,
          type: "knowledge.premise_challenged",
          subjectKind: "knowledge_watcher",
          subjectId: "watcher_wiring",
          payload: { watcherId: "watcher_wiring", pageId: null },
        });
        if (!eventId) throw new Error("the event was not recorded");
        await waitFor(async () => {
          const [row] = await server.deps.db
            .select({ status: domainEvents.status })
            .from(domainEvents)
            .where(eq(domainEvents.id, eventId));
          return row?.status === "delivered";
        });
        expect(sent("knowledge.premise_challenged", "watcherId", "watcher_wiring")).toBe(true);
        // Sector-owned watcher signals reach only workspace admins and sector members, never outsiders (C0-D2).
        const watcherRecipients = eventsFor("knowledge.premise_challenged", "watcherId", "watcher_wiring");
        expect(watcherRecipients.map((p) => p.target).sort()).toEqual(
          [`user:${workspaceId}:${owner.user.id}`, `user:${workspaceId}:${insider.user.id}`].sort(),
        );
        expect(watcherRecipients.some((p) => p.target === `user:${workspaceId}:${outsider.user.id}`)).toBe(
          false,
        );
      },
      SERVER_TEST_MS,
    );

    test(
      "a decision's wiki page and precedent commit together, and a refused precedent leaves no page",
      async () => {
        const { row: item } = await enqueueDecision(
          server.deps.db,
          fromKnowledgeGap({
            workspaceId,
            sectorId,
            gap: "gap_criterion",
            question: "May a lead get a discount past 10%?",
            subjectKind: "test",
            subjectId: `wiring:${target.engine}`,
          }),
        );
        const resolve = (precedentPath: string) =>
          owner.browser.json(api(`/decisions/${item.id}/resolve`), "POST", {
            choice: "approve",
            wiki: { pageId: null, title: "Discounts", body: "Leads get at most 15%." },
            precedent: { text: "Discounts up to 15% are fine for leads.", path: precedentPath },
          });
        const pagesTitled = async () =>
          (
            await server.deps.db
              .select({ id: knowledgePages.id })
              .from(knowledgePages)
              .where(and(eq(knowledgePages.workspaceId, workspaceId), eq(knowledgePages.title, "Discounts")))
          ).length;

        // The precedent is refused after the page was written in the same transaction: neither stays.
        const refused = await resolve("../outside.md");
        expect(refused.status).toBe(400);
        expect(await pagesTitled()).toBe(0);
        const [pending] = await server.deps.db
          .select({ status: decisionItems.status })
          .from(decisionItems)
          .where(eq(decisionItems.id, item.id));
        expect(pending?.status).toBe("pending");

        const ok = await resolve("pricing/discounts.md");
        expect(ok.status).toBe(200);
        expect((await body(ok)).status).toBe("resolved");
        expect(await pagesTitled()).toBe(1);
        const precedents = await server.deps.db
          .select({ text: memories.text })
          .from(memories)
          .where(and(eq(memories.sectorId, sectorId), eq(memories.source, "precedent")));
        expect(precedents.map((m) => m.text)).toEqual(["Discounts up to 15% are fine for leads."]);
        expect(sent("decision.updated", "decisionId", item.id)).toBe(true);
        const decisionRecipients = eventsFor("decision.updated", "decisionId", item.id);
        expect(decisionRecipients.map((p) => p.target).sort()).toEqual(
          [`user:${workspaceId}:${owner.user.id}`, `user:${workspaceId}:${insider.user.id}`].sort(),
        );
      },
      SERVER_TEST_MS,
    );

    test(
      "resolving a sector decision by editing a company-wide official policy keeps it company-wide (A10)",
      async () => {
        const pageId = newId("pg");
        await server.deps.db.insert(knowledgePages).values({
          id: pageId,
          workspaceId,
          sectorId: null,
          slug: `global-privacy-${target.engine}`,
          title: "Global Privacy",
          body: "Never share customer emails.",
          updatedBy: { type: "person", id: owner.user.id },
          docKind: "policy",
          docStatus: "official",
          officialVersion: 1,
        });
        const { row: item } = await enqueueDecision(
          server.deps.db,
          fromKnowledgeGap({
            workspaceId,
            sectorId,
            gap: "gap_criterion",
            question: "May support export emails?",
            subjectKind: "test",
            subjectId: `a10:${target.engine}`,
          }),
        );
        const res = await owner.browser.json(api(`/decisions/${item.id}/resolve`), "POST", {
          choice: "approve",
          wiki: { pageId, title: "Global Privacy", body: "Never share customer emails without consent." },
        });
        expect(res.status).toBe(200);
        const [after] = await server.deps.db
          .select({
            sectorId: knowledgePages.sectorId,
            body: knowledgePages.body,
            docStatus: knowledgePages.docStatus,
            officialVersion: knowledgePages.officialVersion,
          })
          .from(knowledgePages)
          .where(eq(knowledgePages.id, pageId));
        expect(after).toEqual({
          sectorId: null,
          body: "Never share customer emails without consent.",
          docStatus: "official",
          officialVersion: 2,
        });
      },
      SERVER_TEST_MS,
    );

    test(
      "a launch over HTTP checks the server's own sector budget inside its transaction and answers (S1)",
      async () => {
        const step = {
          id: "calc",
          title: "calc",
          kind: "deterministic_code",
          config: { source: '{"total":1}' },
        };
        const created = await owner.browser.json(api("/processes"), "POST", {
          sectorId,
          name: "Refund",
          spec: {
            version: 1,
            name: "Refund",
            triggers: [{ kind: "manual" }],
            entry: "calc",
            steps: [step],
            edges: [],
          },
        });
        expect(created.status).toBe(201);
        const processId: string = (await body(created)).process.id;
        expect((await owner.browser.json(api(`/processes/${processId}/publish`), "POST", {})).status).toBe(
          201,
        );
        // On PGlite's one connection, a budget read outside the launch's transaction never answered.
        for (let i = 0; i < 2; i++) {
          const launched = await owner.browser.json(api(`/processes/${processId}/runs`), "POST", {
            input: {},
          });
          expect(launched.status).toBe(201);
        }
        expect((await owner.browser.fetch(api("/sectors"))).status).toBe(200);
        const procRecipients = eventsFor("process.updated", "processId", processId);
        expect(procRecipients.length).toBeGreaterThan(0);
        expect(procRecipients.every((p) => p.target.startsWith(`user:${workspaceId}:`))).toBe(true);
        expect(procRecipients.some((p) => p.target === `user:${workspaceId}:${outsider.user.id}`)).toBe(
          false,
        );
        expect(procRecipients.some((p) => p.target === `user:${workspaceId}:${insider.user.id}`)).toBe(true);
        const runRecipients = eventsFor("process.run_updated", "processId", processId);
        expect(runRecipients.length).toBeGreaterThan(0);
        expect(runRecipients.every((p) => p.target.startsWith(`user:${workspaceId}:`))).toBe(true);
        expect(runRecipients.some((p) => p.target === `user:${workspaceId}:${outsider.user.id}`)).toBe(false);
      },
      SERVER_TEST_MS,
    );

    test(
      "a failed realtime recipient lookup after commit never turns a committed HTTP write into 500, while the bus subscriber still throws for retry (S10)",
      async () => {
        const { row: item } = await enqueueDecision(
          server.deps.db,
          fromKnowledgeGap({
            workspaceId,
            sectorId,
            gap: "gap_criterion",
            question: "Should a realtime lookup failure fail the HTTP response?",
            subjectKind: "test",
            subjectId: `s10:${target.engine}`,
          }),
        );
        const origSelect = server.deps.db.select.bind(server.deps.db);
        let tripped = 0;
        const failSignalLookup = () => {
          server.deps.db.select = ((...args: Parameters<typeof origSelect>) => {
            const fields = args[0] as Record<string, unknown> | undefined;
            if (fields && Object.keys(fields).length === 1 && fields.userId === members.userId) {
              tripped++;
              return {
                from: () => ({
                  where: () => Promise.reject(new Error("simulated recipient lookup failure")),
                }),
              };
            }
            return origSelect(...args);
          }) as typeof server.deps.db.select;
        };

        failSignalLookup();
        try {
          const beforeCreate = tripped;
          const created = await owner.browser.json(api("/processes"), "POST", {
            sectorId,
            name: "Signal Resilient",
            spec: {
              version: 1,
              name: "Signal Resilient",
              triggers: [{ kind: "manual" }],
              entry: "calc",
              steps: [
                { id: "calc", title: "calc", kind: "deterministic_code", config: { source: '{"ok":true}' } },
              ],
              edges: [],
            },
          });
          expect(created.status).toBe(201);
          expect(tripped).toBeGreaterThan(beforeCreate);
          const processId: string = (await body(created)).process.id;
          const [procRow] = await origSelect({ id: processes.id })
            .from(processes)
            .where(eq(processes.id, processId));
          expect(procRow?.id).toBe(processId);

          const publishedRes = await owner.browser.json(api(`/processes/${processId}/publish`), "POST", {});
          expect(publishedRes.status).toBe(201);

          const beforeLaunch = tripped;
          const launched = await owner.browser.json(api(`/processes/${processId}/runs`), "POST", {
            input: {},
          });
          expect(launched.status).toBe(201);
          expect(tripped).toBeGreaterThan(beforeLaunch);

          const beforeDismiss = tripped;
          const dismissed = await owner.browser.json(api(`/decisions/${item.id}/dismiss`), "POST", {
            note: "Not needed",
          });
          expect(dismissed.status).toBe(200);
          expect(tripped).toBeGreaterThan(beforeDismiss);
          const [decRow] = await origSelect({ status: decisionItems.status })
            .from(decisionItems)
            .where(eq(decisionItems.id, item.id));
          expect(decRow?.status).toBe("dismissed");

          // The DomainEventBus subscriber intentionally lets lookup errors surface so the bus retries delivery.
          await expect(
            browserSignals(server.deps).handle({
              id: "evt_s10",
              workspaceId,
              sectorId,
              actor: null,
              occurredAt: new Date().toISOString(),
              source: null,
              type: "knowledge.premise_challenged",
              subjectKind: "knowledge_watcher",
              subjectId: "w_s10",
              payload: { watcherId: "w_s10", pageId: null },
              untrusted: false,
              attempt: 1,
              dedupeKey: null,
            }),
          ).rejects.toThrow("simulated recipient lookup failure");
        } finally {
          server.deps.db.select = origSelect;
        }
      },
      SERVER_TEST_MS,
    );

    test(
      "the stop undoes the boot in reverse: the bus, then the motor, then the agent runtime",
      async () => {
        const order: string[] = [];
        const motor = server.deps.processes;
        if (!motor) throw new Error("the server has no process motor");
        const busStop = DomainEventBus.prototype.stop;
        const motorStop = motor.stop.bind(motor);
        const runtimeStop = server.runtime.stop.bind(server.runtime);
        DomainEventBus.prototype.stop = function (this: DomainEventBus) {
          order.push("bus");
          return busStop.call(this);
        };
        motor.stop = () => {
          order.push("motor");
          return motorStop();
        };
        server.runtime.stop = (...args: Parameters<typeof runtimeStop>) => {
          order.push("runtime");
          return runtimeStop(...args);
        };
        try {
          await server.stop();
        } finally {
          DomainEventBus.prototype.stop = busStop;
        }
        expect(order).toEqual(["bus", "motor", "runtime"]);
        expect(motor.live).toBe(false);
      },
      SERVER_TEST_MS,
    );
  });
}
