// A sector's own mailbox and outside SQL data source, used by a process `connector_action` with no agent (G9):
// `data_source:<id>` reads under the grant's DatabasePolicyRow and `mail:<id>` reads (K0) or sends (always asked)
// under its MailPolicyRow, each on the sector's own daily quota in `integration_usage` (`agent_id` null). The
// outside database is an in-memory PGlite and the mail server a local fake; the motor and the gate are the real ones.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { memoryPostgres } from "@vanr/engine/sqlconn";
import { and, eq, isNull } from "drizzle-orm";
import { sectorDataSource } from "../src/integrations/databases";
import { buildMail, parseMail } from "../src/integrations/mime";
import { sectorMailAction, sectorMailbox } from "../src/integrations/sector-mail";
import { pgliteGuardedConnector } from "../src/integrations/sql-identity";
import { recordUsage, releaseUsage, reserveUsage } from "../src/integrations/usage";
import { processEffectPolicy } from "../src/processes/executors";
import type { ProcessMotor } from "../src/processes/motor";
import type { RunningServer } from "../src/server";
import { type FakeMailServer, startFakeMail } from "./fake-mail";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { call, ws } from "./route-calls";
import { type Person, seedWorkspace } from "./seed";

const { decisionItems, integrationUsage, processes, processRuns, processRunSteps, processVersions } = schema;
const { dataSources, mailConnections, sectorGrants, sectors } = schema;

/** The recipient the fake SMTP refuses at RCPT: the send fails before anything went out. */
const REFUSED = "ghost@partner.test";

let pg: Awaited<ReturnType<typeof memoryPostgres>>;
let mail: FakeMailServer;
let server: RunningServer;
let motor: ProcessMotor;
let ana: Person;
let workspaceId: string;
let sourceId: string;
let mailboxId: string;
let n = 0;

beforeAll(async () => {
  pg = await memoryPostgres();
  await pg.exec(`
    create table items (id int primary key, name text);
    create table secrets (x text);
    insert into items values (1, 'bolt'), (2, 'nut');
  `);
  mail = await startFakeMail({ refuse: REFUSED });
  server = await startTestServer({
    env: { ALLOW_PRIVATE_NETWORKS: "true" },
    sql: pgliteGuardedConnector(pg),
  });
  motor = server.deps.processes as ProcessMotor;
  ana = await signedIn(server, "Ana", "ana@sector-mail-sql.test");
  ({ workspaceId } = await seedWorkspace(server, ana, "Shop"));
  const source = await call(ana, "POST", `${ws(workspaceId)}/databases`, {
    provider: "other",
    label: "Stock",
    host: "127.0.0.1",
    database: "postgres",
    username: "postgres",
    password: "db-password",
    sslmode: "disable",
  });
  sourceId = source.body.connection.id;
  const box = await call(ana, "POST", `${ws(workspaceId)}/mail/accounts/imap`, {
    preset: "other",
    address: mail.user,
    password: mail.password,
    imapHost: mail.host,
    imapPort: mail.imapPort,
    smtpHost: mail.host,
    smtpPort: mail.smtpPort,
  });
  mailboxId = box.body.account.id;
}, 120_000);

afterAll(async () => {
  await server.stop();
  mail.stop();
  await pg.close();
}, SERVER_TEST_MS);

const dbPolicy = (over: Record<string, unknown> = {}) => ({
  tables: ["items"],
  maskedColumns: [],
  queriesPerDay: 1,
  timeoutSeconds: 15,
  ...over,
});

const mailPolicy = (over: Record<string, unknown> = {}) => ({
  folders: [],
  senderAllowlist: [],
  lookbackDays: null,
  recipientAllowlist: ["@partner.test"],
  sendsPerDay: 1,
  autoSend: false,
  senderAddress: null,
  ...over,
});

async function newSector(name: string, ws = workspaceId) {
  const id = newId("sec");
  await server.deps.db
    .insert(sectors)
    .values({ id, workspaceId: ws, name, slug: `${name.toLowerCase()}-${++n}` });
  return id;
}

async function grant(
  sectorId: string,
  resourceKind: "data_source" | "mail_connection",
  resourceId: string,
  policy: Record<string, unknown>,
  mode: "read" | "use" | "write" = "use",
) {
  const id = newId("sgr");
  await server.deps.db
    .insert(sectorGrants)
    .values({ id, workspaceId, sectorId, resourceKind, resourceId, mode, policy });
  return id;
}

const by = () => ({ type: "person" as const, id: ana.user.id });

/** Runs a published process of the sector, one step after the other, until it ends or waits for a person. */
async function runSteps(sectorId: string, steps: Record<string, unknown>[]) {
  const { db } = server.deps;
  const processId = newId("proc");
  const ids = steps.map((_, i) => `s${++n}_${i}`);
  await db
    .insert(processes)
    .values({ id: processId, workspaceId, sectorId, name: `P${n}`, status: "active", version: 1 });
  await db.insert(processVersions).values({
    id: newId("pver"),
    workspaceId,
    processId,
    n: 1,
    spec: {
      version: 1,
      name: `P${n}`,
      triggers: [{ kind: "manual" }],
      entry: ids[0],
      steps: steps.map((s, i) => ({ id: ids[i], title: ids[i], ...s })),
      edges: ids.slice(1).map((to, i) => ({ from: ids[i], to })),
    },
    specHash: "0",
    author: by(),
  });
  const launched = await motor.launch({
    workspaceId,
    processId,
    input: {},
    startedBy: by(),
    trigger: "manual",
  });
  if (!launched.ok) throw new Error(`launch: ${launched.reason}`);
  await motor.idle();
  return readRun(launched.run.id, ids);
}

async function readRun(runId: string, ids?: string[]) {
  const { db } = server.deps;
  const [run] = await db.select().from(processRuns).where(eq(processRuns.id, runId));
  const rows = await db.select().from(processRunSteps).where(eq(processRunSteps.runId, runId));
  const byStep = ids ? ids.map((id) => rows.find((r) => r.stepId === id)) : rows;
  return { run, steps: byStep, runId };
}

/** A person approves the run's open decision; the run goes on. */
async function approve(runId: string) {
  const { db } = server.deps;
  const [decision] = await db.select().from(decisionItems).where(eq(decisionItems.processRunId, runId));
  if (!decision) throw new Error("no decision");
  const res = await ana.browser.json(`${ws(workspaceId)}/decisions/${decision.id}/resolve`, "POST", {
    choice: "approve",
  });
  expect(res.status).toBe(200);
  await motor.wake(runId, "decision");
  await motor.idle();
  return readRun(runId);
}

const query = (sql: string) => ({
  kind: "connector_action",
  config: { service: `data_source:${sourceId}`, action: "query", effect: "K0", input: { sql } },
});

const mailStep = (action: string, input: Record<string, unknown>, effect = "K0") => ({
  kind: "connector_action",
  config: { service: `mail:${mailboxId}`, action, effect, input },
});

const usageOf = (sectorId: string, kind: "db_query" | "mail_send") =>
  server.deps.db
    .select()
    .from(integrationUsage)
    .where(and(eq(integrationUsage.sectorId, sectorId), eq(integrationUsage.kind, kind)));

describe("per-sector usage", () => {
  test("a sector's quota counts its own rows, apart from another sector's and an agent's", async () => {
    const a = await newSector("UsageA");
    const b = await newSector("UsageB");
    const resource = { workspaceId, resourceId: "res_shared", kind: "db_query" as const };
    const burst = (who: { sectorId: string } | { agentId: string }) =>
      Promise.all(
        Array.from({ length: 6 }, () => reserveUsage(server.deps, { ...resource, ...who, cap: 2 })),
      );
    const [onA, onB, onAgent] = await Promise.all([
      burst({ sectorId: a }),
      burst({ sectorId: b }),
      burst({ agentId: `agt_usage_${n}` }),
    ]);
    expect(onA.filter(Boolean)).toHaveLength(2);
    expect(onB.filter(Boolean)).toHaveLength(2);
    expect(onAgent.filter(Boolean)).toHaveLength(2);
    const rowsA = await usageOf(a, "db_query");
    expect(rowsA).toHaveLength(2);
    expect(rowsA.every((r) => r.agentId === null && r.sectorId === a)).toBe(true);

    // Giving one back frees one slot for A only; an uncapped record still counts against the next reserve.
    const first = onA.find(Boolean);
    if (!first) throw new Error("no reservation");
    await releaseUsage(server.deps, first);
    await recordUsage(server.deps, { ...resource, sectorId: a });
    expect(await reserveUsage(server.deps, { ...resource, sectorId: a, cap: 2 })).toBeNull();
    const recorded = await server.deps.db
      .select()
      .from(integrationUsage)
      .where(and(eq(integrationUsage.sectorId, a), isNull(integrationUsage.agentId)));
    expect(recorded).toHaveLength(2);
  });
});

describe("data_source:<id> in a process (G9)", () => {
  test(
    "a sector with one query a day: the first runs on its quota, the second hits it, another sector's own grant isn't blocked",
    async () => {
      const a = await newSector("SalesA");
      const b = await newSector("SalesB");
      await grant(a, "data_source", sourceId, dbPolicy());
      const twice = await runSteps(a, [
        query("select name from items order by id"),
        query("select name from items order by id"),
      ]);
      expect(twice.run?.status).toBe("failed");
      const [first, second] = twice.steps;
      expect(first?.status).toBe("succeeded");
      expect(first?.output).toMatchObject({
        source: "Stock",
        fields: ["name"],
        rows: [{ name: "bolt" }, { name: "nut" }],
      });
      expect(second?.error).toContain("Daily limit of 1 queries reached for Stock");
      const used = await usageOf(a, "db_query");
      expect(used).toHaveLength(1);
      expect(used[0]).toMatchObject({ agentId: null, sectorId: a, resourceId: sourceId });

      // Sector B holds no grant: refused, nothing counted.
      const denied = await runSteps(b, [query("select name from items")]);
      expect(denied.run?.status).toBe("failed");
      expect(denied.steps[0]?.error).toContain("holds no grant of this data source");
      expect(await usageOf(b, "db_query")).toHaveLength(0);

      // Granted its own quota, B reads although A's day is spent.
      await grant(b, "data_source", sourceId, dbPolicy());
      const own = await runSteps(b, [query("select name from items where id = 1")]);
      expect(own.run?.status).toBe("succeeded");
      expect(own.steps[0]?.output).toMatchObject({ rows: [{ name: "bolt" }] });
    },
    SERVER_TEST_MS,
  );

  test(
    "only reading, only the grant's tables; a write never reaches the database or the quota",
    async () => {
      const sector = await newSector("Guarded");
      await grant(sector, "data_source", sourceId, dbPolicy({ queriesPerDay: 5 }));
      const write = await runSteps(sector, [query("delete from items where id = 1")]);
      expect(write.steps[0]?.error).toContain("Only reading is allowed");
      expect(await usageOf(sector, "db_query")).toHaveLength(0);
      const outside = await runSteps(sector, [query("select x from secrets")]);
      expect(outside.steps[0]?.error).toContain("public.secrets is not in");
      expect((await pg.query("select count(*)::int as n from items")).rows).toEqual([{ n: 2 }]);
      // A name that is none of a data source's actions is K3 and refused once a person approves it.
      const drop = await runSteps(sector, [
        {
          kind: "connector_action",
          config: { service: `data_source:${sourceId}`, action: "drop", effect: "K0", input: {} },
        },
      ]);
      expect(drop.run?.status).toBe("waiting");
      const after = await approve(drop.runId);
      expect(after.run?.status).toBe("failed");
      expect(after.steps[0]?.error).toContain("only reads");
    },
    SERVER_TEST_MS,
  );

  test("an archived sector, a revoked grant, broken limits and another workspace's source are refused", async () => {
    const { db } = server.deps;
    const where = (sectorId: string) => ({ workspaceId, sectorId });
    const archived = await newSector("Archived");
    await grant(archived, "data_source", sourceId, dbPolicy());
    expect(await sectorDataSource(db, where(archived), sourceId)).toHaveProperty("row");
    await db.update(sectors).set({ archivedAt: new Date() }).where(eq(sectors.id, archived));
    expect(await sectorDataSource(db, where(archived), sourceId)).toEqual({
      refused: "The sector holds no grant of this data source",
    });

    const revoked = await newSector("Revoked");
    const grantId = await grant(revoked, "data_source", sourceId, dbPolicy());
    await db.update(sectorGrants).set({ revokedAt: new Date() }).where(eq(sectorGrants.id, grantId));
    const run = await runSteps(revoked, [query("select name from items")]);
    expect(run.steps[0]?.error).toContain("holds no grant of this data source");

    const broken = await newSector("Broken");
    await grant(broken, "data_source", sourceId, {});
    const bad = await runSteps(broken, [query("select name from items")]);
    expect(bad.steps[0]?.error).toContain("has no valid limits");

    // A grant row naming another workspace's source reads nothing.
    const other = await signedIn(server, "Olga", "olga@sector-mail-sql.test");
    const { workspaceId: otherWs } = await seedWorkspace(server, other, "Other");
    const theirs = await call(other, "POST", `${ws(otherWs)}/databases`, {
      provider: "other",
      label: "Theirs",
      host: "127.0.0.1",
      database: "postgres",
      username: "postgres",
      password: "db-password",
      sslmode: "disable",
    });
    const cross = await newSector("Cross");
    await grant(cross, "data_source", theirs.body.connection.id, dbPolicy());
    expect(await sectorDataSource(db, where(cross), theirs.body.connection.id)).toEqual({
      refused: "The sector holds no grant of this data source",
    });
  });
});

const deliver = (subject: string) =>
  mail.deliver(
    "INBOX",
    buildMail({
      from: "buyer@partner.test",
      to: [mail.user],
      subject,
      text: `About ${subject}`,
      date: new Date(),
      messageId: `<m${++n}@partner.test>`,
    }),
  );

describe("mail:<id> in a process (G9)", () => {
  test(
    "a read grant searches and reads with no person asked, and can't send even after approval",
    async () => {
      const sector = await newSector("Inbox");
      await grant(sector, "mail_connection", mailboxId, mailPolicy(), "read");
      const uid = deliver("Order 42");
      const search = await runSteps(sector, [mailStep("search", { subject: "Order 42" })]);
      expect(search.run?.status).toBe("succeeded");
      expect(search.steps[0]?.output).toMatchObject({
        mailbox: mail.user,
        messages: [{ uid, from: "buyer@partner.test", subject: "Order 42" }],
      });
      const read = await runSteps(sector, [mailStep("read", { uid })]);
      expect(read.steps[0]?.output).toMatchObject({
        subject: "Order 42",
        text: expect.stringContaining("About"),
      });

      const sentBefore = mail.sent.length;
      const send = await runSteps(sector, [
        mailStep("send", { to: ["buyer@partner.test"], subject: "Hi", text: "Hello" }, "K2"),
      ]);
      expect(send.run?.status).toBe("waiting");
      const after = await approve(send.runId);
      expect(after.run?.status).toBe("failed");
      expect(after.steps[0]?.error).toContain("the sector grant only reads");
      expect(mail.sent.length).toBe(sentBefore);
      expect(await usageOf(sector, "mail_send")).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "a send waits for a person, goes out on the sector's quota, and the next one hits it",
    async () => {
      const sector = await newSector("Outreach");
      await grant(sector, "mail_connection", mailboxId, mailPolicy());
      const sentBefore = mail.sent.length;
      const first = await runSteps(sector, [
        mailStep("send", { to: ["buyer@partner.test"], subject: "Quote", text: "Here it is" }, "K2"),
      ]);
      expect(first.run?.status).toBe("waiting");
      expect(mail.sent.length).toBe(sentBefore);
      const done = await approve(first.runId);
      expect(done.run?.status).toBe("succeeded");
      expect(done.steps[0]?.output).toMatchObject({
        sent: true,
        from: mail.user,
        to: ["buyer@partner.test"],
      });
      expect(mail.sent.at(-1)?.to).toEqual(["buyer@partner.test"]);
      const used = await usageOf(sector, "mail_send");
      expect(used).toHaveLength(1);
      expect(used[0]).toMatchObject({ agentId: null, sectorId: sector, resourceId: mailboxId });

      const second = await runSteps(sector, [
        mailStep("send", { to: ["buyer@partner.test"], subject: "Again", text: "Twice" }, "K2"),
      ]);
      const capped = await approve(second.runId);
      expect(capped.run?.status).toBe("failed");
      expect(capped.steps[0]?.error).toContain("Daily limit of 1 emails reached");
      expect(mail.sent.length).toBe(sentBefore + 1);
    },
    SERVER_TEST_MS,
  );

  test(
    "a recipient outside the grant's list is refused; a send the server refuses gives its unit back",
    async () => {
      const sector = await newSector("Strict");
      await grant(sector, "mail_connection", mailboxId, mailPolicy({ sendsPerDay: 3 }));
      const sentBefore = mail.sent.length;
      const outside = await runSteps(sector, [
        mailStep("send", { to: ["someone@elsewhere.test"], subject: "Hi", text: "Hello" }, "K2"),
      ]);
      const refused = await approve(outside.runId);
      expect(refused.steps[0]?.error).toContain("may not send to someone@elsewhere.test");

      const bounced = await runSteps(sector, [
        mailStep("send", { to: [REFUSED], subject: "Hi", text: "Hello" }, "K2"),
      ]);
      const failed = await approve(bounced.runId);
      expect(failed.run?.status).toBe("failed");
      expect(mail.sent.length).toBe(sentBefore);
      expect(await usageOf(sector, "mail_send")).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );

  test("an archived sector's or a revoked grant's mailbox is refused, and so are broken limits", async () => {
    const { db } = server.deps;
    const archived = await newSector("MailArchived");
    await grant(archived, "mail_connection", mailboxId, mailPolicy());
    expect(await sectorMailbox(db, { workspaceId, sectorId: archived }, mailboxId)).toHaveProperty("account");
    await db.update(sectors).set({ archivedAt: new Date() }).where(eq(sectors.id, archived));
    expect(await sectorMailbox(db, { workspaceId, sectorId: archived }, mailboxId)).toEqual({
      refused: "The sector holds no grant of this mailbox",
    });
    const broken = await newSector("MailBroken");
    await grant(broken, "mail_connection", mailboxId, { sendsPerDay: 5 });
    const bad = await runSteps(broken, [mailStep("search", {})]);
    expect(bad.steps[0]?.error).toContain("has no valid limits");
  });
});

describe("the effect policy of a sector resource", () => {
  test("reads are K0, a send or reply K2 and always asked, any other name K3", async () => {
    const policy = processEffectPolicy(() => server.deps);
    const sectorId = await newSector("Policy");
    const classify = (service: string, action: string) =>
      policy.classify?.({ workspaceId, sectorId, service, action });
    expect(await classify(`data_source:${sourceId}`, "query")).toBe("K0");
    expect(await classify(`data_source:${sourceId}`, "tables")).toBe("K0");
    expect(await classify(`data_source:${sourceId}`, "insert")).toBe("K3");
    expect(await classify(`mail:${mailboxId}`, "search")).toBe("K0");
    expect(await classify(`mail:${mailboxId}`, "read")).toBe("K0");
    expect(await classify(`mail:${mailboxId}`, "reply")).toBe("K2");
    expect(await classify(`mail:${mailboxId}`, "send")).toBe("K2");
    expect(sectorMailAction("reply")).toBe("reply");
    expect(sectorMailAction("send")).toBe("send");
    expect(await classify(`mail:${mailboxId}`, "delete")).toBe("K3");
    const approval = (tool: string) => policy.approval?.({ workspaceId, sectorId, tool });
    expect(await approval(`mail:${mailboxId}.send`)).toBe("ask");
    expect(await approval(`mail:${mailboxId}.reply`)).toBe("ask");
    expect(await approval(`mail:${mailboxId}.read`)).toBeNull();
    expect(await approval(`data_source:${sourceId}.query`)).toBeNull();
  });
});

/** The open decision of a waiting run, as the approver reads it. */
async function decisionOf(runId: string) {
  const [decision] = await server.deps.db
    .select()
    .from(decisionItems)
    .where(eq(decisionItems.processRunId, runId));
  return decision;
}

/** Sets account switches for the length of `fn`, then puts them back. */
async function withSwitches<T>(
  table: typeof mailConnections | typeof dataSources,
  id: string,
  set: { disabledActions?: string[]; confirmActions?: string[] },
  fn: () => Promise<T>,
): Promise<T> {
  const { db } = server.deps;
  const reset =
    table === mailConnections ? { disabledActions: [], confirmActions: [] } : { disabledActions: [] };
  await db.update(table).set(set).where(eq(table.id, id));
  try {
    return await fn();
  } finally {
    await db.update(table).set(reset).where(eq(table.id, id));
  }
}

/** Turns a fake-server failure on for the length of `fn`. */
async function withFault<T>(fault: keyof FakeMailServer["faults"], fn: () => Promise<T>): Promise<T> {
  mail.faults[fault] = true;
  try {
    return await fn();
  } finally {
    mail.faults[fault] = false;
  }
}

describe("data_source:<id>: tables, hidden columns, switches and a paused sector", () => {
  test("tables takes no input and lists the grant's tables", async () => {
    const sector = await newSector("Tables");
    await grant(sector, "data_source", sourceId, dbPolicy());
    const tables = (input: Record<string, unknown>) =>
      runSteps(sector, [
        {
          kind: "connector_action",
          config: { service: `data_source:${sourceId}`, action: "tables", effect: "K0", input },
        },
      ]);
    const listed = await tables({});
    expect(listed.run?.status).toBe("succeeded");
    expect(listed.steps[0]?.output).toEqual({ source: "Stock", tables: [expect.stringContaining("items")] });
    const extra = await tables({ schema: "public" });
    expect(extra.run?.status).toBe("failed");
    expect(extra.steps[0]?.error).toContain("schema");
  });

  test("a hidden column stays hidden; the others read", async () => {
    const sector = await newSector("Masked");
    await grant(
      sector,
      "data_source",
      sourceId,
      dbPolicy({ maskedColumns: ["items.name"], queriesPerDay: 5 }),
    );
    const hidden = await runSteps(sector, [query("select name from items")]);
    expect(hidden.steps[0]?.error).toContain("is hidden");
    const ids = await runSteps(sector, [query("select id from items order by id")]);
    expect(ids.steps[0]?.output).toMatchObject({ rows: [{ id: 1 }, { id: 2 }] });
  });

  test("a query the workspace turned off is refused and counts nothing", async () => {
    const sector = await newSector("Off");
    await grant(sector, "data_source", sourceId, dbPolicy());
    const off = await withSwitches(dataSources, sourceId, { disabledActions: ["query"] }, () =>
      runSteps(sector, [query("select name from items")]),
    );
    expect(off.steps[0]?.error).toContain('"query" is off for this workspace');
    expect(await usageOf(sector, "db_query")).toHaveLength(0);
  });

  test("a paused sector's grants resolve to nothing", async () => {
    const { db } = server.deps;
    const paused = await newSector("Paused");
    await grant(paused, "data_source", sourceId, dbPolicy());
    await grant(paused, "mail_connection", mailboxId, mailPolicy());
    const where = { workspaceId, sectorId: paused };
    expect(await sectorDataSource(db, where, sourceId)).toHaveProperty("row");
    expect(await sectorMailbox(db, where, mailboxId)).toHaveProperty("account");
    await db.update(sectors).set({ status: "paused" }).where(eq(sectors.id, paused));
    expect(await sectorDataSource(db, where, sourceId)).toEqual({
      refused: "The sector holds no grant of this data source",
    });
    expect(await sectorMailbox(db, where, mailboxId)).toEqual({
      refused: "The sector holds no grant of this mailbox",
    });
  });
});

describe("mail:<id>: reply, recipients, quota and the server's failures", () => {
  const send = (input: Record<string, unknown>) =>
    mailStep("send", { to: ["buyer@partner.test"], subject: "Quote", text: "Here it is", ...input }, "K2");

  test("a reply shows its recipient before approval and threads the original message", async () => {
    const sector = await newSector("Reply");
    await grant(sector, "mail_connection", mailboxId, mailPolicy({ sendsPerDay: 5 }));
    const uid = deliver("Please reply");
    const original = await parseMail(
      mail.folders.get("INBOX")?.messages.find((m) => m.uid === uid)?.raw ?? "",
    );
    const sentBefore = mail.sent.length;
    const asked = await runSteps(sector, [
      mailStep("reply", { uid, to: ["buyer@partner.test"], text: "Sure" }, "K2"),
    ]);
    expect(asked.run?.status).toBe("waiting");
    const card = JSON.stringify((await decisionOf(asked.runId))?.payload);
    expect(card).toContain("buyer@partner.test");
    const after = await approve(asked.runId);
    expect(after.run?.status).toBe("succeeded");
    expect(mail.sent.length).toBe(sentBefore + 1);
    expect(mail.sent.at(-1)?.to).toEqual(["buyer@partner.test"]);
    const sent = await parseMail(mail.sent.at(-1)?.raw ?? "");
    expect([sent.subject, sent.inReplyTo, sent.references, sent.text]).toEqual([
      "Re: Please reply",
      original.messageId,
      original.messageId,
      "Sure",
    ]);
    expect(await usageOf(sector, "mail_send")).toHaveLength(1);
  });

  test("a reply resolves Reply-To and refuses a recipient that is not the real sender", async () => {
    const sector = await newSector("ReplyTo");
    await grant(
      sector,
      "mail_connection",
      mailboxId,
      mailPolicy({ sendsPerDay: 5, recipientAllowlist: ["@partner.test"] }),
    );
    const uid = mail.deliver(
      "INBOX",
      `Reply-To: support@partner.test\r\n${buildMail({
        from: "buyer@partner.test",
        to: [mail.user],
        subject: "Ticket",
        text: "Help",
        date: new Date(),
        messageId: `<rt-${++n}@partner.test>`,
      })}`,
    );
    const wrong = await runSteps(sector, [
      mailStep("reply", { uid, to: ["buyer@partner.test"], text: "No" }, "K2"),
    ]);
    const refused = await approve(wrong.runId);
    expect(refused.run?.status).toBe("failed");
    expect(refused.steps[0]?.error).toContain("goes to support@partner.test");
    const ok = await runSteps(sector, [
      mailStep("reply", { uid, to: ["support@partner.test"], text: "Hi" }, "K2"),
    ]);
    const after = await approve(ok.runId);
    expect(after.run?.status).toBe("succeeded");
    expect(mail.sent.at(-1)?.to).toEqual(["support@partner.test"]);
  });

  test("the approval shows every recipient; a cc outside the grant's list is refused", async () => {
    const sector = await newSector("Cc");
    await grant(sector, "mail_connection", mailboxId, mailPolicy({ sendsPerDay: 5 }));
    const sentBefore = mail.sent.length;
    const asked = await runSteps(sector, [send({ cc: ["boss@elsewhere.test"] })]);
    const card = JSON.stringify((await decisionOf(asked.runId))?.payload);
    expect(card).toContain("buyer@partner.test");
    expect(card).toContain("boss@elsewhere.test");
    expect(card).toContain("Quote");
    const after = await approve(asked.runId);
    expect(after.steps[0]?.error).toContain("may not send to boss@elsewhere.test");
    expect(mail.sent.length).toBe(sentBefore);
    expect(await usageOf(sector, "mail_send")).toHaveLength(0);
  });

  test("a grant of zero sends a day sends nothing", async () => {
    const sector = await newSector("Zero");
    await grant(sector, "mail_connection", mailboxId, mailPolicy({ sendsPerDay: 0 }));
    const sentBefore = mail.sent.length;
    const after = await approve((await runSteps(sector, [send({})])).runId);
    expect(after.steps[0]?.error).toContain("Daily limit of 0 emails reached");
    expect(mail.sent.length).toBe(sentBefore);
  });

  test("the unit stays spent when the server took the mail, whether the copy in Sent failed or the answer never came", async () => {
    const sentOut = await newSector("SentOut");
    await grant(sentOut, "mail_connection", mailboxId, mailPolicy({ sendsPerDay: 5 }));
    const copyFailed = await withFault("listFails", async () =>
      approve((await runSteps(sentOut, [send({})])).runId),
    );
    expect(copyFailed.run?.status).toBe("succeeded");
    expect(copyFailed.steps[0]?.output).toMatchObject({ sent: true });
    expect(await usageOf(sentOut, "mail_send")).toHaveLength(1);

    const ambiguous = await newSector("Ambiguous");
    await grant(ambiguous, "mail_connection", mailboxId, mailPolicy({ sendsPerDay: 5 }));
    const unknown = await withFault("dropAfterData", async () =>
      approve((await runSteps(ambiguous, [send({})])).runId),
    );
    expect(unknown.run?.status).toBe("failed");
    expect(unknown.steps[0]?.error).toContain("may have gone out");
    expect(await usageOf(ambiguous, "mail_send")).toHaveLength(1);
  });

  test("folders lists the mailbox's folders on a read grant", async () => {
    const sector = await newSector("Folders");
    await grant(sector, "mail_connection", mailboxId, mailPolicy(), "read");
    const run = await runSteps(sector, [mailStep("folders", {})]);
    expect(run.run?.status).toBe("succeeded");
    expect(run.steps[0]?.output).toMatchObject({
      folders: expect.arrayContaining([{ name: "INBOX", special: "inbox" }]),
    });
  });

  test("an action the workspace turned off is refused; one it asks for waits for a person, a read too", async () => {
    const sector = await newSector("Switches");
    await grant(sector, "mail_connection", mailboxId, mailPolicy(), "read");
    const off = await withSwitches(mailConnections, mailboxId, { disabledActions: ["search"] }, () =>
      runSteps(sector, [mailStep("search", {})]),
    );
    expect(off.steps[0]?.error).toContain('"search" is off for this workspace');
    const uid = deliver("Confirm me");
    const asked = await withSwitches(mailConnections, mailboxId, { confirmActions: ["read"] }, () =>
      runSteps(sector, [mailStep("read", { uid })]),
    );
    expect(asked.run?.status).toBe("waiting");
    expect(await decisionOf(asked.runId)).toBeDefined();
  });
});

describe("mail:<id>.send after outside content (flag A)", () => {
  /** A run that reads the data source first (K0, flag A), then sends. */
  async function readThenSend(policy: Record<string, unknown>, mail: { to: string[]; cc?: string[] }) {
    const sector = await newSector("Tainted");
    await grant(sector, "data_source", sourceId, dbPolicy({ queriesPerDay: 5 }));
    await grant(sector, "mail_connection", mailboxId, mailPolicy({ sendsPerDay: 5, ...policy }));
    const run = await runSteps(sector, [
      query("select name from items"),
      mailStep("send", { subject: "Stock", text: "Two items", cc: [], ...mail }, "K2"),
    ]);
    return { sector, run };
  }

  test("to the grant's own list, a person is asked and the send goes out once approved", async () => {
    const sentBefore = mail.sent.length;
    const { run } = await readThenSend(
      { recipientAllowlist: ["@partner.test"] },
      { to: ["buyer@partner.test"] },
    );
    expect(run.run?.status).toBe("waiting");
    expect(await decisionOf(run.runId)).toBeDefined();
    expect(mail.sent.length).toBe(sentBefore);
    const after = await approve(run.runId);
    expect(after.run?.status).toBe("succeeded");
    expect(mail.sent.length).toBe(sentBefore + 1);
  });

  test("to a workspace domain, with an empty list, a person is asked and the send goes out once approved", async () => {
    const sentBefore = mail.sent.length;
    const { run } = await readThenSend(
      { recipientAllowlist: [] },
      { to: ["colleague@sector-mail-sql.test"] },
    );
    expect(run.run?.status).toBe("waiting");
    const after = await approve(run.runId);
    expect(after.run?.status).toBe("succeeded");
    expect(mail.sent.at(-1)?.to).toEqual(["colleague@sector-mail-sql.test"]);
    expect(mail.sent.length).toBe(sentBefore + 1);
  });

  test("to an outside address the list doesn't name, the gate denies with no one asked: an empty list or a cc", async () => {
    const sentBefore = mail.sent.length;
    const cases = [
      { policy: { recipientAllowlist: [] }, mail: { to: ["buyer@partner.test"] } },
      {
        policy: { recipientAllowlist: ["@partner.test"] },
        mail: { to: ["buyer@partner.test"], cc: ["x@elsewhere.test"] },
      },
    ];
    for (const c of cases) {
      const { sector, run } = await readThenSend(c.policy, c.mail);
      expect(run.run?.status).toBe("failed");
      expect(run.steps[1]?.error).toContain("untrusted_to_external");
      expect(await decisionOf(run.runId)).toBeUndefined();
      expect(await usageOf(sector, "mail_send")).toHaveLength(0);
    }
    expect(mail.sent.length).toBe(sentBefore);
  });
});
