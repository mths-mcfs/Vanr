// Invitations, notices and a private channel's last leave at the same time on a real Postgres. The server's pool
// runs transactions on several connections, so what keeps one pending invitation per email is the invitee's lock
// (pg_advisory_xact_lock), what keeps the actors and the latest message of a notice is the group's row lock (FOR
// UPDATE), and what keeps an archived channel empty is the channel's row lock, taken by the add and the leave.
//
// The "forced" tests don't count on the scheduler: a double of the database, injected only here, holds the
// first transaction at the point where the lock matters until the second one is seen waiting on that lock (in
// pg_locks) or done; each transaction records its pg_backend_pid(), so two real connections took part.
// With VANR_TEST_DROP_LOCKS=1 the same double leaves the lock out (no advisory lock, no FOR UPDATE): the CI
// postgres job runs that mode too and expects these tests to fail, which proves they catch a missing lock.
// These run only in the CI postgres job.
import { describe, expect, test } from "bun:test";
import type { Message } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { sha256Hex } from "@vanr/engine/ids";
import { and, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import postgres from "postgres";
import { addChannelMember, channelInWorkspace, removeChannelMember } from "../src/channels";
import type { AppDeps, AppEnv } from "../src/context";
import { pgCode } from "../src/db-errors";
import { errorBody, HttpError } from "../src/http";
import { createWorkspace, joinWorkspace } from "../src/members";
import { deleteMessage, postMessage, resumePost } from "../src/messages";
import { notify } from "../src/notifications";
import { notifyForMessage } from "../src/notify-sources";
import { registerInvitations } from "../src/routes/invitations";
import type { RunningServer } from "../src/server";
import { Browser, body, signedIn, startTestServer } from "./harness";
import { afterFirstTransaction, forcedPair, instrumented, outcome } from "./lock-double";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";

const onPostgres = (name: string) => (TEST_POSTGRES_URL ? name : `${name} (skipped: ${NO_POSTGRES})`);
const N = 20;

/** The hub as a test sees it: each channel event about `messageId`, in order, goes into `seen`. */
function watchedHub(hub: AppDeps["hub"], messageId: string, seen: string[]): AppDeps["hub"] {
  return new Proxy(hub, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop !== "toChannel") return typeof value === "function" ? value.bind(target) : value;
      return (...args: Parameters<AppDeps["hub"]["toChannel"]>) => {
        const event = args[1];
        if (event.type === "message.deleted" && event.messageId === messageId) seen.push("deleted");
        const message = event.type === "message.posted" ? (event.message as Message) : null;
        if (message?.id === messageId) seen.push(message.body ? "posted:text" : "posted:mark");
        return target.toChannel(...args);
      };
    },
  });
}

/** Ana's workspace with Beto in it, its first channel, and Ana's post there. */
async function posted(server: RunningServer, prefix: string, body: (betoHandle: string) => string) {
  const ana = await signedIn(server, "Ana", `ana@${prefix}.test`);
  const beto = await signedIn(server, "Beto", `beto@${prefix}.test`);
  const { workspaceId, defaultChannelId } = await createWorkspace(server.deps.db, {
    name: prefix,
    context: "",
    user: ana.user,
  });
  await joinWorkspace(server.deps.db, { workspaceId, userId: beto.user.id, name: "Beto", role: "member" });
  const [member] = await server.deps.db
    .select({ handle: schema.members.handle })
    .from(schema.members)
    .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, beto.user.id)));
  if (!member) throw new Error("no member");
  const channel = await channelInWorkspace(server.deps.db, workspaceId, defaultChannelId);
  if (!channel) throw new Error("no channel");
  await addChannelMember(server.deps.db, {
    channelId: channel.id,
    adderId: ana.user.id,
    member: { type: "person", id: beto.user.id },
  });
  const { message } = await postMessage(server.deps, {
    workspaceId,
    channel,
    author: { type: "person", id: ana.user.id },
    body: body(member.handle),
    clientId: null,
  });
  const [row] = await server.deps.db.select().from(schema.messages).where(eq(schema.messages.id, message.id));
  if (!row) throw new Error("no message");
  const me = { workspaceId, userId: ana.user.id, role: "owner" as const, handle: "ana" };
  return { row, channel, me, beto };
}

async function withServer(
  prefix: string,
  run: (server: RunningServer, admin: postgres.Sql) => Promise<void>,
) {
  const url = await testDatabaseUrl(prefix);
  const server = await startTestServer({ env: { DATABASE_URL: url } });
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  try {
    await run(server, admin);
  } finally {
    await server.stop();
    await admin.end({ timeout: 5 });
  }
}

describe.skipIf(!TEST_POSTGRES_URL)(
  onPostgres("the same invitee and the same group at once on Postgres"),
  () => {
    test("N invitations to one email: one pending and only its link works; N notices of one group: count N", async () => {
      await withServer("same", async (server) => {
        const ana = await signedIn(server, "Ana", "ana@same.test");
        const { workspaceId } = await createWorkspace(server.deps.db, {
          name: "Same",
          context: "",
          user: ana.user,
        });
        const results = await Promise.all(
          Array.from({ length: N }, (_, i) =>
            ana.browser.json(`/api/v1/workspaces/${workspaceId}/invitations`, "POST", {
              email: i % 2 ? " Pat@Same.test" : "pat@same.test",
              role: i % 2 ? "admin" : "member",
            }),
          ),
        );
        const urls: string[] = [];
        for (const r of results) {
          expect(r.status).toBe(201);
          urls.push((await body(r)).url);
        }
        const pending = await server.deps.db
          .select()
          .from(schema.invitations)
          .where(
            and(
              eq(schema.invitations.workspaceId, workspaceId),
              eq(schema.invitations.email, "pat@same.test"),
              eq(schema.invitations.status, "pending"),
            ),
          );
        expect(pending.length).toBe(1);
        const anon = new Browser(server.url);
        const alive: string[] = [];
        for (const u of urls) {
          const token = u.split("/invite/")[1] ?? "";
          if ((await anon.fetch(`/api/v1/invitations/${token}`)).status === 200) alive.push(token);
        }
        expect(alive.length).toBe(1);
        expect(sha256Hex(alive[0] ?? "")).toBe(pending[0]?.tokenHash ?? "");
      });
    }, 60_000);

    test("email accepts of the same name at once take different handles and commit both claims and memberships", async () => {
      await withServer("handles", async (server) => {
        const ana = await signedIn(server, "Ana", "ana@handles.test");
        const { workspaceId, defaultChannelId } = await createWorkspace(server.deps.db, {
          name: "Handles",
          context: "",
          user: ana.user,
        });
        const people = await server.deps.db
          .insert(schema.users)
          .values(
            ["a", "b"].map((side) => ({ id: `sam_${side}`, name: "Sam", email: `sam_${side}@handles.test` })),
          )
          .returning();
        const tokens: string[] = [];
        for (const user of people) {
          const res = await ana.browser.json(`/api/v1/workspaces/${workspaceId}/invitations`, "POST", {
            email: user.email,
            role: "member",
          });
          expect(res.status).toBe(201);
          tokens.push((await body(res)).url.split("/invite/")[1]);
        }
        const errors: (string | null)[] = [];
        // Both accepts at once, each on its own connection: joining locks the workspace's row, so the second
        // reads the handles after the first committed and takes the next one.
        const results = await Promise.all(
          people.map((user, i) => {
            const app = new Hono<AppEnv>();
            app.onError((err, c) => {
              errors.push(pgCode(err));
              return c.json({}, 500);
            });
            app.use("*", async (c, next) => {
              c.set("user", user);
              c.set("deps", server.deps);
              await next();
            });
            registerInvitations(app);
            return app.request(`/api/v1/invitations/${tokens[i]}/accept`, { method: "POST" });
          }),
        );
        outcome(
          "handle-accept",
          { statuses: results.map((r) => r.status), errors },
          { statuses: [200, 200], errors: [] },
        );
        const userIds = people.map((u) => u.id);
        const joined = await server.deps.db
          .select()
          .from(schema.members)
          .where(and(eq(schema.members.workspaceId, workspaceId), inArray(schema.members.userId, userIds)));
        expect(joined.map((r) => r.handle).sort()).toEqual(["sam", "sam-2"]);
        const general = await server.deps.db
          .select()
          .from(schema.channelMemberships)
          .where(
            and(
              eq(schema.channelMemberships.channelId, defaultChannelId),
              inArray(schema.channelMemberships.memberId, userIds),
            ),
          );
        expect(general.length).toBe(2);
        const claims = await server.deps.db
          .select()
          .from(schema.invitations)
          .where(eq(schema.invitations.workspaceId, workspaceId));
        expect(claims.map((r) => [r.status, r.endorsedBy]).sort()).toEqual(
          userIds.map((id) => ["accepted", id]).sort(),
        );
      });
    }, 60_000);

    test("a member renaming to the chosen handle mid-accept: the email and the link accept take the next one", async () => {
      await withServer("handle_rename", async (server) => {
        const ana = await signedIn(server, "Ana", "ana@rename.test");
        const bia = await signedIn(server, "Bia", "bia@rename.test");
        const got: Record<string, unknown> = {};
        for (const route of ["email", "link"] as const) {
          const { workspaceId } = await createWorkspace(server.deps.db, {
            name: route,
            context: "",
            user: ana.user,
          });
          await joinWorkspace(server.deps.db, {
            workspaceId,
            userId: bia.user.id,
            name: "Bia",
            role: "member",
          });
          const [sam] = await server.deps.db
            .insert(schema.users)
            .values({ id: `sam_${route}`, name: "Sam", email: `sam_${route}@rename.test` })
            .returning();
          if (!sam) throw new Error("no user");
          const res =
            route === "email"
              ? await ana.browser.json(`/api/v1/workspaces/${workspaceId}/invitations`, "POST", {
                  email: sam.email,
                  role: "member",
                })
              : await ana.browser.json(`/api/v1/workspaces/${workspaceId}/invite-links`, "POST", {});
          expect(res.status).toBe(201);
          const token = (await body(res)).url.split("/invite/")[1];
          const errors: (string | null)[] = [];
          let renamed = false;
          // Bia takes "sam" on another connection right after the accept read the handles, before its insert.
          const db = instrumented(server.deps.db, {
            pids: new Set(),
            nested: true,
            after: {
              kind: "select",
              match: 'from "agents"',
              run: async () => {
                await server.deps.db
                  .update(schema.members)
                  .set({ handle: "sam" })
                  .where(
                    and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, bia.user.id)),
                  );
                renamed = true;
              },
            },
          });
          const app = new Hono<AppEnv>();
          app.onError((err, c) => {
            errors.push(pgCode(err));
            return c.json({}, 500);
          });
          app.use("*", async (c, next) => {
            c.set("user", sam);
            c.set("deps", { ...server.deps, db });
            await next();
          });
          registerInvitations(app);
          const accepted = await app.request(`/api/v1/invitations/${token}/accept`, { method: "POST" });
          const [joined] = await server.deps.db
            .select({ handle: schema.members.handle })
            .from(schema.members)
            .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, sam.id)));
          got[route] = { renamed, status: accepted.status, errors, handle: joined?.handle ?? null };
        }
        const want = { renamed: true, status: 200, errors: [], handle: "sam-2" };
        expect(got).toEqual({ email: want, link: want });
      });
    }, 60_000);

    test("forced: the second invitation of one email waits on the invitee's lock, so one stays pending", async () => {
      await withServer("inv", async (server, admin) => {
        const ana = await signedIn(server, "Ana", "ana@forced.test");
        const { workspaceId } = await createWorkspace(server.deps.db, {
          name: "Forced",
          context: "",
          user: ana.user,
        });
        const appWith = (deps: AppDeps) => {
          const app = new Hono<AppEnv>();
          app.onError((err, c) =>
            err instanceof HttpError ? c.json(errorBody(err.code, err.message), err.status) : c.json({}, 500),
          );
          app.use("*", async (c, next) => {
            c.set("deps", deps);
            c.set("user", ana.user);
            c.set("member", { workspaceId, userId: ana.user.id, role: "owner", handle: "ana" });
            await next();
          });
          registerInvitations(app);
          return app;
        };
        const post = async (deps: AppDeps, role: string): Promise<Response> =>
          appWith(deps).request(`/api/v1/workspaces/${workspaceId}/invitations`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ email: "pia@forced.test", role }),
          });
        // A holds right after revoking the pending ones, before inserting its own. With the lock B waits on
        // it; without it, B revokes nothing (A's isn't in yet) and both insert.
        const run = await forcedPair(admin, "invite", "update", (side, hooks) =>
          post(
            { ...server.deps, db: instrumented(server.deps.db, hooks) },
            side === "A" ? "member" : "admin",
          ),
        );
        expect([run.a.status, run.b.status]).toEqual([201, 201]);
        expect(run.aPids.length).toBe(1);
        expect(run.bPids.length).toBe(1);
        expect(run.aPids[0]).not.toBe(run.bPids[0]);
        const pending = await server.deps.db
          .select()
          .from(schema.invitations)
          .where(
            and(eq(schema.invitations.email, "pia@forced.test"), eq(schema.invitations.status, "pending")),
          );
        outcome(
          "invite",
          pending.map((r) => r.role),
          ["admin"],
        );
        expect(pending.map((r) => r.role)).toEqual(["admin"]);
      });
    }, 60_000);

    test("forced: the second notice of one group waits on the row lock, so no actor or message is lost", async () => {
      await withServer("ntf", async (server, admin) => {
        const ana = await signedIn(server, "Ana", "ana@group.test");
        const beto = await signedIn(server, "Beto", "beto@group.test");
        const caio = await signedIn(server, "Caio", "caio@group.test");
        const { workspaceId } = await createWorkspace(server.deps.db, {
          name: "Group",
          context: "",
          user: ana.user,
        });
        await joinWorkspace(server.deps.db, {
          workspaceId,
          userId: beto.user.id,
          name: "Beto",
          role: "member",
        });
        const from = (deps: AppDeps, actorId: string, text: string) =>
          notify(deps, {
            workspaceId,
            userId: beto.user.id,
            kind: "dm",
            groupKey: "dm:forced",
            actor: { type: "person", id: actorId },
            source: {},
            latest: { text },
          });
        // The group's row exists: both notices take the read-merge-write path.
        await from(server.deps, beto.user.id, "first");
        // A holds right after reading the group's row (FOR UPDATE). With the lock B waits for A's row; without
        // it, B reads the row as it was before A and one of the two writes loses the other's actor.
        const run = await forcedPair(admin, "notice", "select", (side, hooks) =>
          from(
            { ...server.deps, db: instrumented(server.deps.db, hooks) },
            side === "A" ? ana.user.id : caio.user.id,
            side === "A" ? "from ana" : "from caio",
          ),
        );
        // Each side runs the notice's transaction and then its deliveries' own (notify-delivery.ts): the first
        // one, which takes the group's row lock, ran on a connection of its own on each side.
        expect(run.aPids.length).toBeGreaterThanOrEqual(1);
        expect(run.bPids.length).toBeGreaterThanOrEqual(1);
        expect(run.aPids[0]).not.toBe(run.bPids[0]);
        await server.deps.runtime.settle();
        const [row, ...rest] = await server.deps.db
          .select()
          .from(schema.notifications)
          .where(
            and(
              eq(schema.notifications.userId, beto.user.id),
              eq(schema.notifications.groupKey, "dm:forced"),
            ),
          );
        expect(rest).toEqual([]);
        // Serially: first, then Ana's, then Caio's (who waited for Ana).
        outcome(
          "notice",
          { count: row?.count, actors: row?.actors.map((x) => x.id), latest: row?.latest.text },
          { count: 3, actors: [caio.user.id, ana.user.id, beto.user.id], latest: "from caio" },
        );
      });
    }, 60_000);

    test("forced: a delete waits while a post goes out, so the post's text never follows the delete", async () => {
      await withServer("pst", async (server, admin) => {
        const { row, channel, me } = await posted(server, "pst", () => "the code is SECRET-PG");
        // Its effects left pending, as after a first request that fell midway: a resume sends it.
        await server.deps.db
          .update(schema.messages)
          .set({ effectsPending: true })
          .where(eq(schema.messages.id, row.id));
        const seen: string[] = [];
        const hub = watchedHub(server.deps.hub, row.id, seen);
        // A, the resume, holds right after reading the post it is about to send (FOR SHARE). With the lock the
        // delete waits until the post went out; without it the delete and its event come first, and the post
        // then sends the text it read.
        await forcedPair(
          admin,
          "deleted-post",
          "select",
          (side, hooks) =>
            side === "A"
              ? resumePost(
                  {
                    ...server.deps,
                    hub,
                    db: afterFirstTransaction(server.deps.db, instrumented(server.deps.db, hooks)),
                  },
                  { ...row, effectsPending: true },
                  channel,
                ).then(() => "sent")
              : deleteMessage(
                  { ...server.deps, hub, db: instrumented(server.deps.db, { pids: hooks.pids }) },
                  me,
                  row,
                ).then(async () => {
                  // B counts as passed only once the delete and its event are out.
                  await hooks.after?.run();
                  return "deleted";
                }),
          { match: '"messages"' },
        );
        outcome("deleted-post", seen, ["posted:text", "deleted", "posted:mark"]);
      });
    }, 60_000);

    test("forced: a delete waits while a mention notice is written, then takes the text from it", async () => {
      await withServer("dnt", async (server, admin) => {
        const { row, channel, me, beto } = await posted(
          server,
          "dnt",
          (handle) => `@${handle} the code is SECRET-PG`,
        );
        // The post's own notice is gone: the notice written below is the only one.
        await server.deps.db
          .delete(schema.notifications)
          .where(eq(schema.notifications.userId, beto.user.id));
        // A, the notice, holds right after reading its message (FOR SHARE). With the lock the delete waits and
        // then scrubs the written notice; without it the delete finds no notice, and A writes the text after it.
        await forcedPair(
          admin,
          "deleted-notice",
          "select",
          (side, hooks) =>
            side === "A"
              ? notifyForMessage(
                  { ...server.deps, db: instrumented(server.deps.db, hooks) },
                  { row, channel, author: { type: "person", id: me.userId } },
                ).then(() => "notified")
              : deleteMessage(
                  { ...server.deps, db: instrumented(server.deps.db, { pids: hooks.pids }) },
                  me,
                  row,
                ).then(async () => {
                  await hooks.after?.run();
                  return "deleted";
                }),
          { match: '"messages"' },
        );
        const notices = await server.deps.db
          .select({ latest: schema.notifications.latest })
          .from(schema.notifications)
          .where(eq(schema.notifications.userId, beto.user.id));
        outcome(
          "deleted-notice",
          { notices: notices.length, text: JSON.stringify(notices).includes("SECRET-PG") },
          { notices: 1, text: false },
        );
      });
    }, 60_000);

    test("forced: an add that races the last leave of a private channel waits on its lock, and finds it archived", async () => {
      await withServer("chn", async (server, admin) => {
        const ana = await signedIn(server, "Ana", "ana@leave.test");
        const caio = await signedIn(server, "Caio", "caio@leave.test");
        const { workspaceId } = await createWorkspace(server.deps.db, {
          name: "Leave",
          context: "",
          user: ana.user,
        });
        await joinWorkspace(server.deps.db, {
          workspaceId,
          userId: caio.user.id,
          name: "Caio",
          role: "member",
        });
        const channelId = `ch_forced_${Date.now()}`;
        await server.deps.db.insert(schema.channels).values({
          id: channelId,
          workspaceId,
          name: "vault",
          visibility: "private",
          createdBy: ana.user.id,
        });
        await server.deps.db
          .insert(schema.channelMemberships)
          .values({ channelId, memberType: "person", memberId: ana.user.id });
        // A, Ana leaving, holds right after locking the channel. With the lock, B (Ana adding Caio, read as a member
        // before her leave) waits on it and then finds the channel archived; without it, B adds Caio to a channel
        // that A then leaves and, seeing him in, doesn't archive.
        const run = await forcedPair(
          admin,
          "channel",
          "select",
          (side, hooks) => {
            const db = instrumented(server.deps.db, hooks);
            return side === "A"
              ? removeChannelMember(db, {
                  channelId,
                  member: { type: "person", id: ana.user.id },
                  at: new Date(),
                }).then(() => "left")
              : addChannelMember(db, {
                  channelId,
                  adderId: ana.user.id,
                  member: { type: "person", id: caio.user.id },
                }).then(
                  () => "added",
                  (err: unknown) => (err instanceof HttpError ? err.code : String(err)),
                );
          },
          // The lock's own select (what both sides read first); in the mutant mode it runs without FOR UPDATE.
          { match: '"visibility"' },
        );
        expect(run.aPids[0]).not.toBe(run.bPids[0]);
        const [channel] = await server.deps.db
          .select()
          .from(schema.channels)
          .where(eq(schema.channels.id, channelId));
        const people = await server.deps.db
          .select({ id: schema.channelMemberships.memberId })
          .from(schema.channelMemberships)
          .where(eq(schema.channelMemberships.channelId, channelId));
        outcome(
          "channel",
          { a: run.a, b: run.b, archived: channel?.archivedAt != null, people: people.map((p) => p.id) },
          { a: "left", b: "channel.archived", archived: true, people: [] },
        );
      });
    }, 60_000);
  },
);
