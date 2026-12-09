// The inbox against the fake server. Ana's Birchwood inbox holds two open requests (an approval and a
// question), a mention and a DM, then reactions, a finished assignment and a routine report.
import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import { QUERY_RETRIES } from "@vanr/client/react";
import { newServer, renderApp } from "../../../../test/app.tsx";

const PATH = "/workspace/workspace_birchwood/notifications";
const day = (name: string) => screen.getByRole("list", { name });
const rowOf = (sentence: RegExp) => {
  const row = screen.getByRole("link", { name: sentence }).closest('[role="listitem"]');
  if (!(row instanceof HTMLElement)) throw new Error("no row");
  return row;
};
const notice = (server: ReturnType<typeof newServer>, id: string) =>
  server.notifications.find((candidate) => candidate.id === id);
/** Opens a notice's own menu, by a sentence of its row. */
const menuOf = async (
  app: Awaited<ReturnType<typeof renderApp>>,
  sentence: RegExp,
  name = "More for this notice",
) => app.user.click(within(rowOf(sentence)).getByRole("button", { name }));
/** The list's own menu: mark all as read, the preferences. */
const openMore = async (app: Awaited<ReturnType<typeof renderApp>>) =>
  app.user.click(screen.getByRole("button", { name: "More" }));
/** A server whose inbox is only reports: 60 by default, read unless `unread` says otherwise. */
const reports = (count = 60, unread: (n: number) => boolean = () => false) => {
  const server = newServer();
  const sample = server.notifications.find((candidate) => candidate.id === "ntf_routine");
  if (sample === undefined) throw new Error("no sample");
  server.notifications = [];
  for (let n = 0; n < count; n += 1) {
    const updatedAt = new Date(Date.parse(sample.updatedAt) - n * 60_000).toISOString();
    server.notifications.push({
      ...sample,
      id: `ntf_report_${n}`,
      updatedAt,
      readAt: unread(n) ? null : updatedAt,
      latest: { title: `Report ${n}` },
    });
  }
  return { server, sample };
};

describe("the inbox", () => {
  test("one group per day, newest first; open requests are left to the decision queue", async () => {
    await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await screen.findByRole("list", { name: "Today" });
    const main = within(screen.getByRole("main"));
    expect(main.getAllByRole("list").length).toBe(5);
    expect(
      within(day("Today"))
        .getAllByRole("link")
        .map((link) => link.querySelector(".vr-row__title")?.textContent),
    ).toEqual(["Unread: Jonas Lind mentioned you", "Unread: Íris Valença wrote to you"]);
    expect(within(day("Yesterday")).getByRole("link", { name: /Tomás Eriksen reacted 🎉/ })).toBeDefined();
    expect(day("Wednesday, November 11")).toBeDefined();
    expect(day("Tuesday, November 10")).toBeDefined();
    expect(day("Wednesday, November 4")).toBeDefined();
    // Where it happened, and when.
    expect(rowOf(/Jonas Lind mentioned you/).textContent).toContain("#print-queue");
    expect(rowOf(/wrote to you/).textContent).toContain("Lunch on Friday?");
    expect(
      rowOf(/wrote to you/)
        .querySelector("time")
        ?.getAttribute("datetime"),
    ).toBe(notice(newServer(), "ntf_dm")?.updatedAt);
    expect(screen.queryByText(/asked for your approval/) === null).toBe(true);
    expect(screen.queryByText(/has a question for you/) === null).toBe(true);
    // The tabs by kind are gone (the shell's own tab bar is outside the sheet).
    expect(main.queryByRole("tab") === null).toBe(true);
    expect(document.title).toBe("Inbox | Birchwood Labs | Vanr");
  });

  test("opening a notice marks it read and goes where it came from", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await app.user.click(await screen.findByRole("link", { name: /Jonas Lind mentioned you/ }));
    await waitFor(() => expect(app.address()).toBe("/workspace/workspace_birchwood/channel/ch_print"));
    await waitFor(() => expect(notice(app.server, "ntf_mention")?.readAt).not.toBeNull());
  });

  test("snoozing (muting) a notice takes it out until then", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await screen.findByRole("link", { name: /wrote to you/ });
    await menuOf(app, /wrote to you/);
    await app.user.click(await screen.findByRole("menuitem", { name: "Until tomorrow, 9:00" }));
    expect(await screen.findByText(/^Snoozed until /)).toBeDefined();
    await waitFor(() => expect(screen.queryByRole("link", { name: /wrote to you/ }) === null).toBe(true));
    expect(notice(app.server, "ntf_dm")?.mutedUntil).not.toBeNull();
  });

  test("a reminder is set from the menu, which then says when", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await screen.findByRole("link", { name: /wrote to you/ });
    await menuOf(app, /wrote to you/);
    await app.user.click(await screen.findByRole("menuitem", { name: "Monday, 9:00" }));
    await waitFor(() => expect(notice(app.server, "ntf_dm")?.remindAt).not.toBeNull());
    await menuOf(app, /wrote to you/);
    expect(await screen.findByText(/^Reminder /)).toBeDefined();
    await app.user.click(screen.getByRole("menuitem", { name: "Cancel the reminder" }));
    await waitFor(() => expect(notice(app.server, "ntf_dm")?.remindAt).toBeNull());
  });

  test("Done takes a notice out of the inbox; Keep keeps it past the retention", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await screen.findByRole("link", { name: /Tomás Eriksen reacted 🎉/ });
    await menuOf(app, /Tomás Eriksen reacted/);
    await app.user.click(await screen.findByRole("menuitem", { name: "Keep past three months" }));
    expect(await screen.findByText("Kept: it stays past the three months.")).toBeDefined();
    expect(notice(app.server, "ntf_reaction")?.savedAt).not.toBeNull();
    await menuOf(app, /Tomás Eriksen reacted/);
    expect(await screen.findByRole("menuitem", { name: "Stop keeping it" })).toBeDefined();
    await app.user.click(screen.getByRole("menuitem", { name: "Done" }));
    await waitFor(() =>
      expect(screen.queryByRole("link", { name: /Tomás Eriksen reacted/ }) === null).toBe(true),
    );
    expect(notice(app.server, "ntf_reaction")?.doneAt).not.toBeNull();
  });

  test("one switch narrows the list to what is unread, and has an address", async () => {
    const server = newServer();
    const reaction = notice(server, "ntf_reaction");
    if (reaction === undefined) throw new Error("no notice");
    reaction.readAt = reaction.updatedAt;
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    expect(await screen.findByRole("link", { name: /Tomás Eriksen reacted/ })).toBeDefined();
    await app.user.click(screen.getByRole("switch", { name: "Only unread" }));
    await waitFor(() => expect(app.address()).toBe(`${PATH}?filter=unread`));
    await screen.findByRole("link", { name: /wrote to you/ });
    expect(screen.queryByRole("link", { name: /Tomás Eriksen reacted/ }) === null).toBe(true);
    await app.user.click(screen.getByRole("switch", { name: "Only unread" }));
    await waitFor(() => expect(app.address()).toBe(PATH));
  });

  test("an older address with a filter by kind shows the whole list", async () => {
    await renderApp({ path: `${PATH}?filter=fyi`, signedInAs: "usr_ana" });
    expect(await screen.findByRole("link", { name: /Jonas Lind mentioned you/ })).toBeDefined();
    expect(screen.getByRole("switch", { name: "Only unread" }).getAttribute("aria-checked")).toBe("false");
  });

  test("Mark all as read and the preferences are in the list's own menu", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await screen.findByRole("list", { name: "Today" });
    await openMore(app);
    await app.user.click(await screen.findByRole("menuitem", { name: "Mark all as read" }));
    expect(await screen.findByText("Marked as read.")).toBeDefined();
    expect(notice(app.server, "ntf_dm")?.readAt).not.toBeNull();
    expect(notice(app.server, "ntf_reaction")?.readAt).not.toBeNull();
    await waitFor(() => expect(screen.queryAllByText(/^Unread:/).length).toBe(0));
    await openMore(app);
    expect(
      (await screen.findByRole("menuitem", { name: "Mark all as read" })).getAttribute("aria-disabled"),
    ).toBe("true");
    await app.user.click(screen.getByRole("menuitem", { name: "Notification preferences" }));
    await waitFor(() => expect(app.address()).toBe(`${PATH}/settings`));
  });

  test("empty: one sentence", async () => {
    const server = newServer();
    server.notifications = [];
    await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    expect(
      await screen.findByText("Notices from people and the agent in this workspace land here."),
    ).toBeDefined();
  });

  test("failed: what could not be loaded and a retry that works", async () => {
    const server = newServer();
    // The inbox's own reads, not the sidebar's of what waits.
    server.force(
      "listNotifications",
      { kind: "error", status: 500, code: "internal" },
      1 + QUERY_RETRIES,
      (params) => String(params.limit) !== "4",
    );
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The inbox could not be loaded");
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    await screen.findByRole("list", { name: "Today" });
  });

  test("older pages are added below, each notice once", async () => {
    const { server } = reports(64);
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    await screen.findByText("Report 0");
    const notices = () => within(screen.getByRole("main")).getAllByRole("listitem");
    expect(notices().length).toBe(50);
    await app.user.click(screen.getByRole("button", { name: "Show older notices" }));
    await waitFor(() => expect(notices().length).toBe(64));
    expect(screen.queryByRole("button", { name: "Show older notices" }) === null).toBe(true);
  });

  test("a link from a push or an email opens the notice's source", async () => {
    const app = await renderApp({ path: `${PATH}?open=ntf_dm`, signedInAs: "usr_ana" });
    await waitFor(() => expect(app.address()).toBe("/workspace/workspace_birchwood/dm/person/usr_iris"));
    expect(notice(app.server, "ntf_dm")?.readAt).not.toBeNull();
  });

  test("a notice that arrives in real time shows up", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await screen.findByRole("list", { name: "Today" });
    const sample = notice(app.server, "ntf_dm");
    if (sample === undefined) throw new Error("no sample");
    const fresh = { ...sample, id: "ntf_fresh", latest: { text: "One more thing" } };
    app.server.notifications.push(fresh);
    const { workspaceId: _w, userId: _u, ...shown } = fresh;
    app.server.emit("workspace_birchwood", { type: "notification.shown", notification: shown });
    expect(await screen.findByText("One more thing")).toBeDefined();
  });

  test("Mark all as read works when the only unread notice is on a page not loaded yet", async () => {
    const { server } = reports(60, (n) => n === 55);
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    await screen.findByText("Report 0");
    expect(screen.queryByText(/^Unread:/) === null).toBe(true);
    await openMore(app);
    const mark = await screen.findByRole("menuitem", { name: "Mark all as read" });
    expect(mark.getAttribute("aria-disabled")).toBeNull();
    await app.user.click(mark);
    await waitFor(() => expect(notice(server, "ntf_report_55")?.readAt).not.toBeNull());
  });

  test("a notice hidden in real time leaves an older page too", async () => {
    const { server } = reports(60, (n) => n === 55);
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    await screen.findByText("Report 0");
    await app.user.click(screen.getByRole("button", { name: "Show older notices" }));
    expect(await screen.findByText("Report 57")).toBeDefined();
    server.notifications = server.notifications.filter((candidate) => candidate.id !== "ntf_report_57");
    server.emit("workspace_birchwood", { type: "notification.hidden", id: "ntf_report_57" });
    await waitFor(() => expect(screen.queryByText("Report 57") === null).toBe(true));
    expect(screen.getByText("Report 58")).toBeDefined();
  });

  test("a refused Done says why, in the interface language", async () => {
    const server = newServer();
    server.force("completeNotification", {
      kind: "error",
      status: 409,
      code: "notification.waiting",
      message: "Answer the request first; it leaves the inbox by itself",
    });
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server, languages: ["pt-BR"] });
    await screen.findByRole("link", { name: /escreveu para você/ });
    await menuOf(app, /escreveu para você/, "Mais para este aviso");
    await app.user.click(await screen.findByRole("menuitem", { name: "Feito" }));
    expect(await screen.findByText("Responda o pedido primeiro: ele sai da caixa sozinho.")).toBeDefined();
  });

  test("a notice hidden while the first answer is on its way stays hidden", async () => {
    const server = newServer();
    // The answer is computed now and reaches the browser only on release: it still has the DM.
    const late = server.delay("listNotifications");
    await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    server.notifications = server.notifications.filter((candidate) => candidate.id !== "ntf_dm");
    server.emit("workspace_birchwood", { type: "notification.hidden", id: "ntf_dm" });
    late.release();
    await screen.findByRole("list", { name: "Today" });
    expect(screen.queryByText("Lunch on Friday?") === null).toBe(true);
  });

  test("an older notice changed in real time out of the filter leaves it", async () => {
    const { server } = reports(60, () => true);
    const app = await renderApp({ path: `${PATH}?filter=unread`, signedInAs: "usr_ana", server });
    await screen.findByText("Report 0");
    await app.user.click(screen.getByRole("button", { name: "Show older notices" }));
    expect(await screen.findByText("Report 57")).toBeDefined();
    const changed = notice(server, "ntf_report_57");
    if (changed === undefined) throw new Error("no notice");
    changed.readAt = changed.updatedAt;
    const { workspaceId: _w, userId: _u, ...shown } = changed;
    server.emit("workspace_birchwood", { type: "notification.shown", notification: shown });
    await waitFor(() => expect(screen.queryByText("Report 57") === null).toBe(true));
    expect(screen.getByText("Report 58")).toBeDefined();
  });

  describe("older pages stay whole while the first page changes", () => {
    const strip = (notice: ReturnType<typeof newServer>["notifications"][number]) => {
      const { workspaceId: _w, userId: _u, ...rest } = notice;
      return rest;
    };
    const count = (pattern: RegExp) => screen.queryAllByText(pattern).length;
    const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 100)));
    /** More reports after the first 60, from `from` to `to` (excluded). */
    const more = (
      server: ReturnType<typeof newServer>,
      sample: { updatedAt: string },
      from: number,
      to: number,
    ) => {
      const base = server.notifications[0];
      if (base === undefined) throw new Error("no notice");
      for (let n = from; n < to; n += 1) {
        const updatedAt = new Date(Date.parse(sample.updatedAt) - n * 60_000).toISOString();
        server.notifications.push({
          ...base,
          id: `ntf_report_${n}`,
          updatedAt,
          readAt: updatedAt,
          latest: { title: `Report ${n}` },
        });
      }
    };

    test("a new notice on top pushes the last of the first page down, and it stays", async () => {
      const { server, sample } = reports();
      const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
      await screen.findByText("Report 0");
      await app.user.click(screen.getByRole("button", { name: "Show older notices" }));
      expect(await screen.findByText("Report 59")).toBeDefined();
      const fresh = {
        ...sample,
        id: "ntf_new",
        updatedAt: new Date(Date.parse(sample.updatedAt) + 60_000).toISOString(),
        readAt: null,
        latest: { title: "Brand new" },
      };
      server.notifications.push(fresh);
      await act(async () =>
        server.emit("workspace_birchwood", { type: "notification.shown", notification: strip(fresh) }),
      );
      expect(await screen.findByText("Brand new")).toBeDefined();
      await waitFor(() => expect(count(/^Report \d+$/)).toBe(60));
      expect(count(/^Report 49$/)).toBe(1);
    });

    test("changes while the first page is on its way all land", async () => {
      const { server } = reports();
      const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
      await screen.findByText("Report 0");
      await app.user.click(screen.getByRole("button", { name: "Show older notices" }));
      expect(await screen.findByText("Report 57")).toBeDefined();
      const late = server.delay("listNotifications");
      const ten = notice(server, "ntf_report_10");
      if (ten === undefined) throw new Error("no notice");
      ten.latest = { title: "Report 10 edited" };
      await act(async () =>
        server.emit("workspace_birchwood", { type: "notification.shown", notification: strip(ten) }),
      );
      server.notifications = server.notifications.filter(
        (candidate) => candidate.id !== "ntf_report_3" && candidate.id !== "ntf_report_57",
      );
      await act(async () => {
        server.emit("workspace_birchwood", { type: "notification.hidden", id: "ntf_report_3" });
        server.emit("workspace_birchwood", { type: "notification.hidden", id: "ntf_report_57" });
      });
      late.release();
      await waitFor(() => expect(count(/^Report 10 edited$/)).toBe(1));
      await waitFor(() => expect(count(/^Report \d+( edited)?$/)).toBe(58));
      expect(count(/^Report 3$/)).toBe(0);
      expect(count(/^Report 57$/)).toBe(0);
    });

    test("changes while older notices are on their way all land", async () => {
      const { server } = reports();
      const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
      await screen.findByText("Report 0");
      const late = server.delay("listNotifications");
      await app.user.click(screen.getByRole("button", { name: "Show older notices" }));
      server.notifications = server.notifications.filter((candidate) => candidate.id !== "ntf_report_57");
      const moved = notice(server, "ntf_report_55");
      const top = notice(server, "ntf_report_0");
      if (moved === undefined || top === undefined) throw new Error("no notice");
      moved.updatedAt = new Date(Date.parse(top.updatedAt) + 60_000).toISOString();
      moved.latest = { title: "Report 55 moved" };
      await act(async () => {
        server.emit("workspace_birchwood", { type: "notification.hidden", id: "ntf_report_57" });
        server.emit("workspace_birchwood", { type: "notification.shown", notification: strip(moved) });
      });
      late.release();
      await waitFor(() => expect(count(/^Report 59$/)).toBe(1));
      await settle();
      expect(count(/^Report 57$/)).toBe(0);
      expect(count(/^Report 55( moved)?$/)).toBe(1);
      expect(count(/^Report \d+( moved)?$/)).toBe(59);
    });

    test("Show older asks only for the next page", async () => {
      const { server, sample } = reports();
      more(server, sample, 60, 130);
      const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
      await screen.findByText("Report 0");
      await app.user.click(screen.getByRole("button", { name: "Show older notices" }));
      await screen.findByText("Report 99");
      await app.user.click(screen.getByRole("button", { name: "Show older notices" }));
      await screen.findByText("Report 129");
      const older = server.calls.filter(
        (call) => call.method === "listNotifications" && call.params.cursor !== undefined,
      );
      expect(older.map((call) => call.params.cursor)).toEqual(["50", "100"]);
    });

    test("a click on Show older that fails keeps what is loaded, and the same click works again", async () => {
      const { server, sample } = reports();
      more(server, sample, 60, 130);
      const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
      await screen.findByText("Report 0");
      await app.user.click(screen.getByRole("button", { name: "Show older notices" }));
      await screen.findByText("Report 99");
      server.force(
        "listNotifications",
        { kind: "error", status: 500, code: "internal" },
        1,
        (params) => params.cursor === "100",
      );
      await app.user.click(screen.getByRole("button", { name: "Show older notices" }));
      expect(await screen.findByText("The server ran into a problem. Try again.")).toBeDefined();
      expect(count(/^Report \d+$/)).toBe(100);
      await app.user.click(screen.getByRole("button", { name: "Show older notices" }));
      await screen.findByText("Report 129");
      const older = server.calls.filter(
        (call) => call.method === "listNotifications" && call.params.cursor !== undefined,
      );
      expect(older.map((call) => call.params.cursor)).toEqual(["50", "100", "100"]);
    });

    test("an older range that fails to load again is dropped, and Show older can try again", async () => {
      const { server, sample } = reports();
      const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
      await screen.findByText("Report 0");
      await app.user.click(screen.getByRole("button", { name: "Show older notices" }));
      await screen.findByText("Report 59");
      server.force(
        "listNotifications",
        { kind: "error", status: 500, code: "internal" },
        1,
        (params) => params.cursor !== undefined,
      );
      const fresh = {
        ...sample,
        id: "ntf_new",
        updatedAt: new Date(Date.parse(sample.updatedAt) + 60_000).toISOString(),
        readAt: null,
        latest: { title: "Brand new" },
      };
      server.notifications.push(fresh);
      await act(async () =>
        server.emit("workspace_birchwood", { type: "notification.shown", notification: strip(fresh) }),
      );
      await screen.findByText("Brand new");
      await waitFor(() => expect(count(/^Report 59$/)).toBe(0));
      expect(count(/^Report 49$/)).toBe(0);
      await app.user.click(screen.getByRole("button", { name: "Show older notices" }));
      await waitFor(() => expect(count(/^Report \d+$/)).toBe(60));
    });

    test("Show older clicked while the older range is being loaded again leaves no gap", async () => {
      const { server, sample } = reports();
      more(server, sample, 60, 200);
      const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
      await screen.findByText("Report 0");
      await app.user.click(screen.getByRole("button", { name: "Show older notices" }));
      await screen.findByText("Report 99");
      await app.user.click(screen.getByRole("button", { name: "Show older notices" }));
      await screen.findByText("Report 149");
      // A new notice on top: the first page is asked again, then the older range is loaded again.
      // The waits are real ones, so each answer lands in the order a slow network would give.
      const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const firstPage = server.delay("listNotifications");
      const fresh = {
        ...sample,
        id: "ntf_new",
        updatedAt: new Date(Date.parse(sample.updatedAt) + 60_000).toISOString(),
        readAt: null,
        latest: { title: "Brand new" },
      };
      server.notifications.push(fresh);
      await act(async () =>
        server.emit("workspace_birchwood", { type: "notification.shown", notification: strip(fresh) }),
      );
      await pause(20);
      firstPage.release();
      const rebuild = server.delay("listNotifications");
      await screen.findByText("Brand new");
      await pause(20);
      // The older range is on its way again when the person asks for one more page.
      await app.user.click(screen.getByRole("button", { name: "Show older notices" }));
      await pause(20);
      rebuild.release();
      await pause(400);
      // Four pages now: the new notice and Reports 0 to 198. Report 199 is the next page's.
      await waitFor(() => expect(count(/^Report 198$/)).toBe(1));
      await settle();
      expect(count(/^Report 199$/)).toBe(0);
      expect(screen.getByRole("button", { name: "Show older notices" })).toBeDefined();
      const missing = Array.from({ length: 199 }, (_, n) => n).filter(
        (n) => count(new RegExp(`^Report ${n}$`)) !== 1,
      );
      expect(missing).toEqual([]);
      // 200 rows on the page, and every step waits for the answers to land.
    }, 20_000);

    test("hidden then shown again while the first page is on its way ends shown, once", async () => {
      const { server } = reports();
      await renderApp({ path: PATH, signedInAs: "usr_ana", server });
      await screen.findByText("Report 2");
      const late = server.delay("listNotifications");
      const two = notice(server, "ntf_report_2");
      if (two === undefined) throw new Error("no notice");
      await act(async () =>
        server.emit("workspace_birchwood", { type: "notification.hidden", id: "ntf_report_2" }),
      );
      two.latest = { title: "Report 2 back" };
      await act(async () =>
        server.emit("workspace_birchwood", { type: "notification.shown", notification: strip(two) }),
      );
      late.release();
      await waitFor(() => expect(count(/^Report 2 back$/)).toBe(1));
      expect(count(/^Report 2$/)).toBe(0);
    });
  });

  test("the fake refuses a snooze or a reminder at a time that is not a date", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await screen.findByRole("list", { name: "Today" });
    const api = app.runtime.api.client.api;
    const ids = { workspaceId: "workspace_birchwood", notificationId: "ntf_dm" };
    await expect(api.snoozeNotification({ ...ids, body: { until: "not-a-date" } })).rejects.toMatchObject({
      status: 400,
    });
    await expect(api.remindNotification({ ...ids, body: { at: "not-a-date" } })).rejects.toMatchObject({
      status: 400,
    });
    expect(notice(app.server, "ntf_dm")?.mutedUntil).toBeNull();
    expect(notice(app.server, "ntf_dm")?.remindAt).toBeNull();
  });
});
