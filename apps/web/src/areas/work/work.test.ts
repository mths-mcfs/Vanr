// The work area's pure rules: a description's list lines as criteria, a card's place between two others,
// and the formatted text people write.
import { describe, expect, test } from "bun:test";
import { createClient } from "@vanr/client";
import { FakeServer, newJar } from "../../../dev/fake-server.ts";
import { positionBetween, splitCriteria } from "./issues/shared.tsx";
import { blocksOf, safeHref } from "./RichText.tsx";
import { addDays, describeRule, type RuleWords, startOfDay } from "./time.ts";

describe("criteria from a description", () => {
  test("list lines and boxes become criteria, the rest stays, and a bare marker is dropped", () => {
    expect(splitCriteria("Intro\n- one\n* two\n[ ] three\n- [x] four\n-\n[ ]\n\nOutro")).toEqual({
      description: "Intro\n\nOutro",
      criteria: ["one", "two", "three", "four"],
    });
    expect(splitCriteria("no list here")).toEqual({ description: "no list here", criteria: [] });
    expect(splitCriteria("-dash glued to a word")).toEqual({
      description: "-dash glued to a word",
      criteria: [],
    });
  });
});

describe("a place on the board", () => {
  test("between two neighbours, before the first, after the last, or alone", () => {
    expect(positionBetween(10, 20)).toBe(15);
    expect(positionBetween(undefined, 20)).toBe(20 - 1024);
    expect(positionBetween(10, undefined)).toBe(10 + 1024);
    expect(positionBetween(undefined, undefined)).toBe(0);
  });
});

describe("formatted text", () => {
  test("only http and https open as links", () => {
    expect(safeHref("https://git.example/pr/7")).toBe("https://git.example/pr/7");
    expect(safeHref("http://a.example")).toBe("http://a.example/");
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "/relative", "ftp://x.example"]) {
      expect(safeHref(bad)).toBe(undefined);
    }
  });

  test("headings, lists, quotes, code and paragraphs become blocks", () => {
    const kinds = blocksOf(
      "# Title\n\nA line\nand more\n\n- a\n- b\n\n1. one\n\n> said\n\n```\ncode\n```",
    ).map((block) => block.kind);
    expect(kinds).toEqual(["heading", "paragraph", "list", "list", "quote", "code"]);
  });
});

describe("a repeating rule in words", () => {
  const words: RuleWords = {
    daily: (count) => `every ${count} day`,
    dailyOn: (count, days) => `every ${count} day when on ${days}`,
    weekdays: () => "every weekday",
    weekly: (count, days) => `every ${count} week on ${days}`,
    hourly: (count) => `every ${count} hour`,
    minutely: (count) => `every ${count} minute`,
    monthly: (count, days) => `every ${count} month on ${days}`,
    yearly: () => "every year",
    at: (rule, times) => `${rule} at ${times}`,
  };
  test("the days a daily or weekly rule is limited to decide how it reads", () => {
    const say = (rule: Parameters<typeof describeRule>[0]) => describeRule(rule, words, "en");
    expect(
      say({ freq: "daily", weekdays: ["MO", "TU", "WE", "TH", "FR"], times: ["09:00"], timezone: "UTC" }),
    ).toBe("every weekday at 09:00");
    expect(say({ freq: "daily", weekdays: ["MO", "WE"], timezone: "UTC" })).toBe(
      "every 1 week on Monday and Wednesday",
    );
    expect(say({ freq: "daily", times: ["08:00"], timezone: "UTC" })).toBe("every 1 day at 08:00");
    expect(
      say({ freq: "daily", weekdays: ["SU", "MO", "TU", "WE", "TH", "FR", "SA"], timezone: "UTC" }),
    ).toBe("every 1 day");
    // Every other day, kept only on Monday or Wednesday: the two-day step comes before the days.
    expect(say({ freq: "daily", interval: 2, weekdays: ["MO", "WE"], timezone: "UTC" })).toBe(
      "every 2 day when on Monday and Wednesday",
    );
    expect(describeRule({ freq: "daily", weekdays: ["MO", "WE"], timezone: "UTC" }, words, "pt-BR")).toBe(
      "every 1 week on segunda-feira e quarta-feira",
    );
  });
});

describe("days across a change of clocks", () => {
  test("the day after one whose midnight is skipped starts at midnight again", () => {
    const zone = process.env.TZ;
    // Santiago skips from 00:00 to 01:00 on 6 September 2026.
    process.env.TZ = "America/Santiago";
    try {
      const skipped = startOfDay(new Date(2026, 8, 6, 12));
      expect(skipped.getHours()).toBe(1);
      expect(addDays(skipped, 1).getHours()).toBe(0);
      expect(addDays(skipped, 7).getHours()).toBe(0);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });
});

describe("web fake-work template payload validation (S9)", () => {
  test("rejects malformed inner task payload fields before mutating state or emitting work_template.list_updated", async () => {
    let nowMs = Date.UTC(2026, 10, 14, 12);
    const server = new FakeServer({ seed: "team", now: () => new Date(nowMs) });
    const jar = newJar();
    jar.session = server.sessionFor("usr_ana");
    const fetchFn = server.fetch(jar);
    const { api } = createClient({ baseUrl: "http://fake.vanr", fetch: fetchFn });
    const workspaceId = "workspace_birchwood";

    const emitted: string[] = [];
    const origEmit = server.emit.bind(server);
    server.emit = (wsId, event, channelId) => {
      emitted.push(event.type);
      origEmit(wsId, event, channelId);
    };

    const before = await api.listWorkTemplates({ workspaceId });
    const taskTpl = before.find((t) => t.kind === "task");
    if (!taskTpl) throw new Error("Expected a seeded task template in web fake");
    const originalSnapshot = structuredClone(taskTpl);
    nowMs += 60_000;

    // 1. Raw malformed PATCH with empty `task: {}` returns 400, emits nothing, and keeps original name.
    const rawRes = await fetchFn(`/api/v1/workspaces/${workspaceId}/work-templates/${taskTpl.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Unexpected", payload: { task: {} } }),
    });
    expect(rawRes.status).toBe(400);

    // 2. Typed PATCH with whitespace-only `task.title` returns 400 invalid_request and emits nothing.
    const blankPatch = await api
      .updateWorkTemplate({
        workspaceId,
        templateId: taskTpl.id,
        body: { name: "Unexpected", payload: { task: { title: "   " } } },
      })
      .catch((e) => e);
    expect(blankPatch).toMatchObject({ status: 400, code: "invalid_request" });

    // 2b. PATCH with forbidden `kind` key rejects with 400 invalid_request, emits nothing, and preserves original.
    const kindPatch = await api
      .updateWorkTemplate({
        workspaceId,
        templateId: taskTpl.id,
        body: {
          kind: "task",
          name: "Unexpected",
          payload: { task: { title: "OK" } },
        } as unknown as Parameters<typeof api.updateWorkTemplate>[0]["body"],
      })
      .catch((e) => e);
    expect(kindPatch).toMatchObject({ status: 400, code: "invalid_request" });

    // 3. Invalid POST with whitespace-only `task.title`, extra key, or 65-char projectId returns 400 invalid_request.
    const blankCreate = await api
      .createWorkTemplate({
        workspaceId,
        body: { kind: "task", name: "Blank task tpl", payload: { task: { title: "   " } } },
      })
      .catch((e) => e);
    expect(blankCreate).toMatchObject({ status: 400, code: "invalid_request" });

    const extraKeyCreate = await api
      .createWorkTemplate({
        workspaceId,
        body: {
          kind: "task",
          name: "Extra key tpl",
          extra: true,
          payload: { task: { title: "OK" } },
        } as unknown as Parameters<typeof api.createWorkTemplate>[0]["body"],
      })
      .catch((e) => e);
    expect(extraKeyCreate).toMatchObject({ status: 400, code: "invalid_request" });

    const longProjectCreate = await api
      .createWorkTemplate({
        workspaceId,
        body: {
          kind: "task",
          name: "Long project id",
          projectId: "p".repeat(65),
          payload: { task: { title: "OK" } },
        },
      })
      .catch((e) => e);
    expect(longProjectCreate).toMatchObject({ status: 400, code: "invalid_request" });

    // 4. Direct HTTP edge cases: literal `body.*` keys, query-param injection, and non-object JSON bodies.
    const literalPatchRes = await fetchFn(`/api/v1/workspaces/${workspaceId}/work-templates/${taskTpl.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Changed", "body.templateId": "extra" }),
    });
    expect(literalPatchRes.status).toBe(400);
    expect((await literalPatchRes.json()).error.code).toBe("invalid_request");

    const literalPostRes = await fetchFn(`/api/v1/workspaces/${workspaceId}/work-templates`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "task",
        name: "With literal body key",
        "body.workspaceId": "extra",
        payload: { task: { title: "OK" } },
      }),
    });
    expect(literalPostRes.status).toBe(400);
    expect((await literalPostRes.json()).error.code).toBe("invalid_request");

    const queryKindRes = await fetchFn(`/api/v1/workspaces/${workspaceId}/work-templates?kind=task`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Test", payload: { task: { title: "OK" } } }),
    });
    expect(queryKindRes.status).toBe(400);
    expect((await queryKindRes.json()).error.code).toBe("invalid_request");

    for (const rawBody of ["null", "[]"]) {
      const nonObjPatchRes = await fetchFn(`/api/v1/workspaces/${workspaceId}/work-templates/${taskTpl.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: rawBody,
      });
      expect(nonObjPatchRes.status).toBe(400);
      expect((await nonObjPatchRes.json()).error.code).toBe("invalid_request");
    }

    expect(emitted).toEqual([]);

    // Subsequent listWorkTemplates decodes cleanly through @vanr/client schemas with the full template intact.
    const after = await api.listWorkTemplates({ workspaceId });
    expect(after.find((t) => t.id === taskTpl.id)).toEqual(originalSnapshot);
    expect(after).toHaveLength(before.length);
  });
});
