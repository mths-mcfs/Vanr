// Typed fields of the issues (each value checked against its kind) and saved views with an AND/OR filter (its
// shape checked, personal or the workspace's), and who may remove each.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Issue, IssueActivity, IssueField, IssueFilter, IssueView } from "@vanr/contract";
import type { RunningServer } from "../src/server";
import { body, SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { memberOf, type Person, seedChannel, seedWorkspace } from "./seed";

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@issue-fields.test`;

const call = async (who: Person, workspaceId: string, method: string, path: string, data?: unknown) => {
  const res = await who.browser.json(`/api/v1/workspaces/${workspaceId}${path}`, method, data);
  return { status: res.status, json: res.status === 204 ? null : await body(res) };
};
const ok = async <T>(p: ReturnType<typeof call>, status = 200): Promise<T> => {
  const res = await p;
  if (res.status !== status)
    throw new Error(`expected ${status}, got ${res.status} ${JSON.stringify(res.json)}`);
  return res.json;
};
const failed = async (p: ReturnType<typeof call>) => {
  const res = await p;
  return { status: res.status, code: res.json?.error?.code as string | undefined };
};

async function team() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId } = await seedWorkspace(server, ana, "Fields");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const api = (who: Person, ws = workspaceId) => ({
    addField: async (data: unknown) =>
      (await ok<{ fields: IssueField[] }>(call(who, ws, "POST", "/issue-fields", data))).fields,
    updateField: (id: string, data: unknown) => call(who, ws, "PATCH", `/issue-fields/${id}`, data),
    deleteField: (id: string) => call(who, ws, "DELETE", `/issue-fields/${id}`),
    create: (data: unknown) => ok<Issue>(call(who, ws, "POST", "/issues", data), 201),
    update: (id: string, data: unknown) => call(who, ws, "PATCH", `/issues/${id}`, data),
    get: (number: number) => ok<Issue>(call(who, ws, "GET", `/issues/seq/${number}`)),
    activity: async (id: string) =>
      (await ok<{ activity: IssueActivity[] }>(call(who, ws, "GET", `/issues/${id}/activity`))).activity,
    addView: (data: unknown) => call(who, ws, "POST", "/issue-views", data),
    views: async () => (await ok<{ views: IssueView[] }>(call(who, ws, "GET", "/issue-views"))).views,
    updateView: (id: string, data: unknown) => call(who, ws, "PATCH", `/issue-views/${id}`, data),
    deleteView: (id: string) => call(who, ws, "DELETE", `/issue-views/${id}`),
  });
  return { workspaceId, ana, beto, api };
}

describe("typed fields", () => {
  test(
    "each kind takes its own value, refuses the rest and the timeline says which field changed",
    async () => {
      const { ana, beto, api } = await team();
      for (const [name, kind] of [
        ["Client", "text"],
        ["Points", "number"],
        ["Delivery", "date"],
        ["Urgent", "checkbox"],
        ["Link", "url"],
        ["Reviewer", "person"],
      ] as const)
        await api(ana).addField({ name, kind });
      const fields = await api(ana).addField({
        name: "Phase",
        kind: "select",
        options: [{ label: "Discovery" }, { label: "Delivery" }],
      });
      expect(fields.map((f) => f.name)).toEqual([
        "Client",
        "Points",
        "Delivery",
        "Urgent",
        "Link",
        "Reviewer",
        "Phase",
      ]);
      const id = (name: string) => fields.find((f) => f.name === name)?.id ?? "";
      const discovery = fields.find((f) => f.name === "Phase")?.options[0]?.id ?? "";
      const issue = await api(ana).create({
        title: "Contract",
        fields: { [id("Client")]: "  ACME  ", [id("Points")]: 5, [id("Phase")]: discovery },
      });
      expect(issue.fields).toEqual({ [id("Client")]: "ACME", [id("Points")]: 5, [id("Phase")]: discovery });
      const set = await ok<Issue>(
        api(ana).update(issue.id, {
          fields: {
            [id("Delivery")]: "2026-12-01",
            [id("Urgent")]: true,
            [id("Link")]: "https://example.com/pr/1",
            [id("Reviewer")]: beto.user.id,
            [id("Points")]: null,
          },
        }),
      );
      expect(set.fields).toEqual({
        [id("Client")]: "ACME",
        [id("Phase")]: discovery,
        [id("Delivery")]: "2026-12-01",
        [id("Urgent")]: true,
        [id("Link")]: "https://example.com/pr/1",
        [id("Reviewer")]: beto.user.id,
      });
      const events = (await api(ana).activity(issue.id)).flatMap((a) =>
        a.kind === "event" && a.event === "field" ? [a.textVars?.name] : [],
      );
      expect(events.sort()).toEqual(["Delivery", "Link", "Points", "Reviewer", "Urgent"]);
      // A value of the wrong kind, a date that doesn't exist, an option from outside, a link that isn't http, a
      // person from outside.
      const outsider = await signedIn(server, "Ivo", email("ivo"));
      for (const [name, value] of [
        ["Client", ""],
        ["Client", 7],
        ["Points", "5"],
        ["Delivery", "2026-02-30"],
        ["Urgent", "yes"],
        ["Link", "javascript:alert(1)"],
        ["Reviewer", outsider.user.id],
        ["Phase", "opt_that_doesnt_exist"],
      ] as const) {
        const err = await failed(api(ana).update(issue.id, { fields: { [id(name)]: value } }));
        expect({ name, ...err }).toEqual({ name, status: 400, code: "issue.field_value" });
      }
      expect((await failed(api(ana).update(issue.id, { fields: { ifld_x: "a" } }))).code).toBe(
        "issue.field_unknown",
      );
      // Another workspace's field doesn't count here.
      const other = await team();
      const [foreign] = await other.api(other.ana).addField({ name: "X", kind: "text" });
      expect((await failed(api(ana).update(issue.id, { fields: { [foreign?.id ?? ""]: "a" } }))).code).toBe(
        "issue.field_unknown",
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "a removed option retires and its issues keep it, a renamed one stays; removing a field is an admin's and clears the values the admin reads",
    async () => {
      const { workspaceId, ana, beto, api } = await team();
      const [phase] = await api(ana).addField({
        name: "Phase",
        kind: "select",
        options: [{ label: "A" }, { label: "B" }],
      });
      if (!phase) throw new Error("no field");
      const [a, b] = phase.options;
      const one = await api(ana).create({ title: "One", fields: { [phase.id]: a?.id ?? "" } });
      const two = await api(ana).create({ title: "Two", fields: { [phase.id]: b?.id ?? "" } });
      const [renamed] = (
        await ok<{ fields: IssueField[] }>(
          api(ana).updateField(phase.id, {
            name: "Stage",
            options: [{ id: a?.id, label: "A renamed" }, { label: "C" }],
          }),
        )
      ).fields;
      expect(renamed?.options).toEqual([
        { id: a?.id ?? "", label: "A renamed" },
        { id: expect.any(String), label: "C" },
        { id: b?.id ?? "", label: "B", retired: true },
      ]);
      expect((await api(ana).get(one.number)).fields).toEqual({ [phase.id]: a?.id ?? "" });
      // Retired, not erased: the issue keeps it (one in a channel the editor doesn't read too), none takes it anew.
      expect((await api(ana).get(two.number)).fields).toEqual({ [phase.id]: b?.id ?? "" });
      expect((await failed(api(ana).update(one.id, { fields: { [phase.id]: b?.id } }))).status).toBe(400);
      const theirs = await seedChannel(server, workspaceId, {
        name: "beto-only",
        visibility: "private",
        members: [beto],
      });
      const hidden = await api(beto).create({
        title: "Hidden",
        channelId: theirs,
        fields: { [phase.id]: a?.id ?? "" },
      });
      // The kind doesn't change.
      expect((await failed(api(ana).updateField(phase.id, { kind: "text" }))).status).toBe(400);
      expect((await failed(api(beto).deleteField(phase.id))).status).toBe(403);
      expect((await ok<{ fields: IssueField[] }>(api(ana).deleteField(phase.id))).fields).toEqual([]);
      expect((await api(ana).get(one.number)).fields).toEqual({});
      // The admin doesn't read Beto's channel: that issue isn't theirs to change.
      expect((await api(beto).get(hidden.number)).fields).toEqual({ [phase.id]: a?.id ?? "" });
    },
    SERVER_TEST_MS,
  );

  test(
    "two option edits at the same time: the later one retires what the other added, it doesn't drop it",
    async () => {
      const { ana, api } = await team();
      const [phase] = await api(ana).addField({ name: "Phase", kind: "select", options: [{ label: "A" }] });
      if (!phase) throw new Error("no field");
      const a = phase.options[0]?.id ?? "";
      // The second edit read the field before the first one wrote: its transaction starts after the first commits.
      const db = server.deps.db as unknown as { transaction: (...args: unknown[]) => Promise<unknown> };
      const original = db.transaction.bind(db);
      db.transaction = async (...args: unknown[]) => {
        Reflect.deleteProperty(db, "transaction");
        await ok(api(ana).updateField(phase.id, { options: [{ id: a, label: "A" }, { label: "C" }] }));
        return original(...args);
      };
      const { fields } = await ok<{ fields: IssueField[] }>(
        api(ana).updateField(phase.id, { options: [{ id: a, label: "A" }] }),
      );
      expect(fields[0]?.options.map((o) => [o.label, o.retired ?? false])).toEqual([
        ["A", false],
        ["C", true],
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a retired option's label typed again brings back its id; 50 active options, 200 retired",
    async () => {
      const { ana, api } = await team();
      const [kind] = await api(ana).addField({
        name: "Kind",
        kind: "select",
        options: [{ label: "A" }, { label: "B" }],
      });
      if (!kind) throw new Error("no field");
      const [a, b] = kind.options.map((o) => o.id) as [string, string];
      await ok(api(ana).updateField(kind.id, { options: [{ id: a, label: "A" }] }));
      const { fields } = await ok<{ fields: IssueField[] }>(
        api(ana).updateField(kind.id, { options: [{ id: a, label: "A" }, { label: "B" }] }),
      );
      expect(fields[0]?.options).toEqual([
        { id: a, label: "A" },
        { id: b, label: "B" },
      ]);
      // An entry with its own id doesn't take the retired label: the entry without one brings it back.
      await ok(api(ana).updateField(kind.id, { options: [{ id: a, label: "B" }] }));
      const twin = await ok<{ fields: IssueField[] }>(
        api(ana).updateField(kind.id, { options: [{ id: a, label: "B" }, { label: "B" }] }),
      );
      expect(twin.fields[0]?.options).toEqual([
        { id: a, label: "B" },
        { id: b, label: "B" },
      ]);
      const fifty = (tag: string) => Array.from({ length: 50 }, (_, i) => ({ label: `${tag}${i}` }));
      const added = await api(ana).addField({ name: "Wide", kind: "select", options: fifty("a") });
      const wideId = added.find((f) => f.name === "Wide")?.id ?? "";
      for (const tag of ["b", "c", "d", "e"]) await ok(api(ana).updateField(wideId, { options: fifty(tag) }));
      // 200 retired: one more swap is refused, and the message points at retyping a removed label.
      const full = await api(ana).updateField(wideId, { options: fifty("f") });
      expect(full.status).toBe(400);
      expect(full.json?.error?.message).toContain("label again");
      const back = await ok<{ fields: IssueField[] }>(api(ana).updateField(wideId, { options: fifty("a") }));
      const options = back.fields.find((f) => f.id === wideId)?.options ?? [];
      expect([options.filter((o) => !o.retired).length, options.filter((o) => o.retired).length]).toEqual([
        50, 200,
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "30 fields at most; a select with no option is refused",
    async () => {
      const { workspaceId, ana, api } = await team();
      expect(
        (await failed(call(ana, workspaceId, "POST", "/issue-fields", { name: "S", kind: "select" }))).code,
      ).toBe("issue.field_options");
      for (let i = 0; i < 30; i++) await api(ana).addField({ name: `C${i}`, kind: "text" });
      expect(
        (await failed(call(ana, workspaceId, "POST", "/issue-fields", { name: "C31", kind: "text" }))).code,
      ).toBe("issue.fields_full");
    },
    SERVER_TEST_MS,
  );
});

describe("saved views", () => {
  const bugsOrBeto: IssueFilter = {
    match: "any",
    rules: [
      {
        match: "all",
        rules: [
          { key: "label", op: "is", value: "bug" },
          { key: "priority", op: "is", value: "high" },
        ],
      },
      { key: "assignee", op: "is", value: "usr_x" },
    ],
  };

  test(
    "a personal view only for its author; a shared one for everyone; only its author edits; an admin takes the shared one down",
    async () => {
      const { ana, beto, api } = await team();
      const mine = await ok<IssueView>(api(beto).addView({ name: "My bugs", filter: bugsOrBeto }), 201);
      const shared = await ok<IssueView>(
        api(beto).addView({ name: "Team", filter: bugsOrBeto, shared: true }),
        201,
      );
      expect(mine).toMatchObject({ shared: false, filter: bugsOrBeto, createdBy: beto.user.id });
      expect((await api(beto).views()).map((v) => v.name).sort()).toEqual(["My bugs", "Team"]);
      expect((await api(ana).views()).map((v) => v.name)).toEqual(["Team"]);
      // Someone else's personal view doesn't exist for Ana; the shared one she sees, but doesn't edit.
      expect((await failed(api(ana).updateView(mine.id, { name: "x" }))).status).toBe(404);
      expect((await failed(api(ana).deleteView(mine.id))).status).toBe(404);
      expect((await failed(api(ana).updateView(shared.id, { name: "x" }))).status).toBe(403);
      const renamed = await ok<IssueView>(
        api(beto).updateView(mine.id, { name: "Bugs", filter: { match: "all", rules: [] } }),
      );
      expect(renamed).toMatchObject({ name: "Bugs", filter: { match: "all", rules: [] } });
      // Ana is the owner: she takes the shared one down.
      expect((await api(ana).deleteView(shared.id)).status).toBe(204);
      expect((await api(beto).views()).map((v) => v.name)).toEqual(["Bugs"]);
      // Another workspace doesn't see them.
      const other = await team();
      expect(await other.api(other.ana).views()).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "the filter's shape: three levels, over 30 rules, a key or an operation from outside answer 400",
    async () => {
      const { workspaceId, ana, api } = await team();
      const deep: IssueFilter = {
        match: "all",
        rules: [{ match: "any", rules: [{ match: "all", rules: [] }] }],
      };
      const many: IssueFilter = {
        match: "all",
        rules: Array.from({ length: 31 }, () => ({ key: "label", op: "is" as const, value: "x" })),
      };
      for (const filter of [
        deep,
        many,
        { match: "all", rules: [{ key: "salary", op: "is", value: 1 }] },
        { match: "all", rules: [{ key: "status", op: "regex", value: ".*" }] },
        { match: "xor", rules: [] },
      ])
        expect((await failed(api(ana).addView({ name: "V", filter }))).status).toBe(400);
      // Nested 5,000 levels deep: refused by its shape (400), not by running out of stack while walking down.
      const nested = `${'{"match":"all","rules":['.repeat(5000)}${"]}".repeat(5000)}`;
      const res = await ana.browser.fetch(`/api/v1/workspaces/${workspaceId}/issue-views`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: `{"name":"V","filter":${nested}}`,
      });
      expect(res.status).toBe(400);
      const view = await ok<IssueView>(
        api(ana).addView({
          name: "Field",
          filter: { match: "all", rules: [{ key: "field:ifld_abc", op: "gt", value: 3 }] },
        }),
        201,
      );
      expect(view.filter.rules).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );
});
