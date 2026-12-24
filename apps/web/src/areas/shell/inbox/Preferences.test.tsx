// The notification preferences and the inbox's own rules, against the fake server.
import { describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import { QUERY_RETRIES } from "@vanr/client/react";
import type { AppNotification } from "@vanr/contract";
import { DEFAULT_NOTIFICATION_SETTINGS } from "../../../../dev/fake-server.ts";
import { chooseOption, newServer, newTestRuntime, renderApp } from "../../../../test/app.tsx";
import { byDay, destinationOf, joinPages, laterOptions, noticeDayOf } from "./notices.ts";

const PATH = "/workspace/workspace_birchwood/notifications/settings";
const saved = (server: ReturnType<typeof newServer>) =>
  server.notificationSettings.get("workspace_birchwood/usr_ana");

describe("notification preferences", () => {
  test("muting a channel and adding a rule wait for Save, then stay", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await screen.findByRole("list", { name: "Muted channels" });
    expect(screen.queryByRole("button", { name: "Save preferences" }) === null).toBe(true);
    await chooseOption(app, screen.getByRole("combobox", { name: "Mute a channel" }), "#print-queue");
    expect(
      within(screen.getByRole("list", { name: "Muted channels" })).getByText("#print-queue"),
    ).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Add a rule" }));
    await chooseOption(app, screen.getByRole("combobox", { name: "Rule 1: kind" }), "Reactions");
    expect(screen.queryByRole("combobox", { name: /agent/i }) === null).toBe(true);
    expect(saved(app.server)).toBeUndefined();
    await app.user.click(screen.getByRole("button", { name: "Save preferences" }));
    expect(await screen.findByText("Preferences saved.")).toBeDefined();
    expect(saved(app.server)?.channels).toEqual({ ch_print: { push: false, email: false } });
    expect(saved(app.server)?.rules).toEqual([{ id: expect.any(String), kind: "reaction", tab: "fyi" }]);
    expect(saved(app.server)?.locale).toBe("en");
  });

  test("unmuting is a change like any other", async () => {
    const server = newServer();
    server.notificationSettings.set("workspace_birchwood/usr_ana", {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      channels: { ch_general: { push: false, email: false } },
    });
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "Unmute #general" }));
    await app.user.click(screen.getByRole("button", { name: "Save preferences" }));
    await waitFor(() => expect(saved(server)?.channels).toEqual({}));
  });

  test("a rule that names an agent keeps it when another field changes", async () => {
    const server = newServer();
    server.notificationSettings.set("workspace_birchwood/usr_ana", {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      rules: [{ id: "r1", agentId: "agt_scout", tab: "fyi" }],
    });
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    await chooseOption(app, await screen.findByRole("combobox", { name: "Rule 1: kind" }), "Mentions");
    await app.user.click(screen.getByRole("button", { name: "Save preferences" }));
    await waitFor(() =>
      expect(saved(server)?.rules).toEqual([{ id: "r1", agentId: "agt_scout", kind: "mention", tab: "fyi" }]),
    );
  });

  test("do not disturb saves at once, without saving the rest of the draft", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await app.user.click(await screen.findByRole("switch", { name: "Quiet hours every day" }));
    await app.user.click(screen.getByRole("button", { name: "Turn on" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "For an hour" }));
    expect(await screen.findByText(/^Do not disturb until /)).toBeDefined();
    expect(saved(app.server)?.dndUntil).not.toBeNull();
    expect(saved(app.server)?.quietHours.enabled).toBe(false);
    expect(screen.getByRole("button", { name: "Save preferences" }).hasAttribute("disabled")).toBe(false);
    await app.user.click(screen.getByRole("button", { name: "Change" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Turn it off" }));
    await waitFor(() => expect(saved(app.server)?.dndUntil).toBeNull());
  });

  test("push and email by kind: one group per kind, in a sub-view with its own address", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await app.user.click(await screen.findByRole("link", { name: /Push and email for each kind of notice/ }));
    await waitFor(() => expect(app.address()).toBe(`${PATH}?view=kinds`));
    const approvals = within(screen.getByRole("list", { name: "When I am asked to approve something" }));
    expect(approvals.getByRole("switch", { name: "Email" }).getAttribute("aria-checked")).toBe("true");
    expect(approvals.getByRole("switch", { name: "Push notification" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    const reactions = within(screen.getByRole("list", { name: "When someone reacts to my messages" }));
    expect(reactions.getByRole("switch", { name: "Email" }).getAttribute("aria-checked")).toBe("false");
    await app.user.click(reactions.getByRole("switch", { name: "Email" }));
    await app.user.click(screen.getByRole("button", { name: "Save preferences" }));
    await waitFor(() => expect(saved(app.server)?.kinds.reaction).toEqual({ email: true }));
    await app.user.click(screen.getByRole("link", { name: /All notification preferences/ }));
    await waitFor(() => expect(app.address()).toBe(PATH));
  });

  test("turning email off turns its switches by kind off, and the draft carries across", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await app.user.click(await screen.findByRole("switch", { name: "Email me when a request waits unseen" }));
    await app.user.click(screen.getByRole("link", { name: /Push and email for each kind of notice/ }));
    const approvals = within(
      await screen.findByRole("list", { name: "When I am asked to approve something" }),
    );
    expect(approvals.getByRole("switch", { name: "Email" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/Push or email is off for everything/)).toBeDefined();
    expect(screen.getByRole("button", { name: "Save preferences" }).hasAttribute("disabled")).toBe(false);
  });

  test("do not disturb never writes back a field that Save just changed", async () => {
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana" });
    await app.user.click(
      await screen.findByRole("switch", { name: "Push to my devices when something needs me" }),
    );
    await app.user.click(screen.getByRole("button", { name: "Save preferences" }));
    await screen.findByText("Preferences saved.");
    // Straight after the save, before any refetch could land.
    await app.user.click(screen.getByRole("button", { name: "Turn on" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "For an hour" }));
    await waitFor(() => expect(saved(app.server)?.dndUntil).not.toBeNull());
    expect(saved(app.server)?.push).toBe(false);
  });

  test("do not disturb sends only dndUntil so concurrent tab changes to push are preserved (#93)", async () => {
    const server = newServer();
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 2, name: "How you are reached" });
    // Simulate another tab turning push off after this tab loaded.
    server.notificationSettings.set("workspace_birchwood/usr_ana", {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      push: false,
    });
    await app.user.click(screen.getByRole("button", { name: "Turn on" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "For an hour" }));
    await waitFor(() => expect(saved(server)?.dndUntil).not.toBeNull());
    expect(saved(server)?.push).toBe(false);
    const quietCall = server.calls.findLast((c) => c.method === "setNotificationSettings");
    expect(Object.keys(quietCall?.params ?? {}).sort()).toEqual(["dndUntil", "workspaceId"]);
  });

  test("dirty draft keeps its base version after DND returns another tab's mute, gets 409, and reconciles (#93)", async () => {
    const server = newServer();
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    const quietSwitch = await screen.findByRole("switch", { name: "Quiet hours every day" });
    const initial = await app.runtime.api.client.api.getNotificationSettings({
      workspaceId: "workspace_birchwood",
    });
    const v1 = initial.version;
    // Tab A edits quiet hours on v1 (draft becomes dirty).
    await app.user.click(quietSwitch);
    expect(screen.getByRole("switch", { name: "Quiet hours every day" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    // Tab B mutes #print-queue, advancing the server to v2.
    server.notificationSettings.set("workspace_birchwood/usr_ana", {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      channels: { ch_print: { push: false, email: false } },
    });
    // Tab A enables DND, which returns v3 including Tab B's mute.
    await app.user.click(screen.getByRole("button", { name: "Turn on" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "For an hour" }));
    await waitFor(() => expect(saved(server)?.dndUntil).not.toBeNull());
    const afterDnd = await app.runtime.api.client.api.getNotificationSettings({
      workspaceId: "workspace_birchwood",
    });
    expect(afterDnd.version).not.toBe(v1);
    // Tab A clicks Save: must send v1 (not v3!), hit 409, preserve #print-queue, and reconcile UI.
    await app.user.click(screen.getByRole("button", { name: "Save preferences" }));
    await waitFor(() => expect(screen.getByRole("alert")).toBeDefined());
    const saveCall = server.calls.findLast((c) => c.method === "setNotificationSettings");
    expect(saveCall?.params.expectedVersion).toBe(v1);
    expect(saveCall?.params.expectedVersion).not.toBe(afterDnd.version);
    expect(saved(server)?.channels).toEqual({ ch_print: { push: false, email: false } });
    expect(saved(server)?.quietHours.enabled).toBe(false);
    // Reconciled draft shows the server's muted channel and resets quiet hours until the user edits again.
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Muted channels" })).getByText("#print-queue"),
      ).toBeDefined(),
    );
    expect(screen.getByRole("switch", { name: "Quiet hours every day" }).getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(screen.getByRole("button", { name: "Save preferences" }).hasAttribute("disabled")).toBe(true);
    // A fresh edit after reconciliation saves against v3 and preserves #print-queue.
    await app.user.click(screen.getByRole("switch", { name: "Quiet hours every day" }));
    await app.user.click(screen.getByRole("button", { name: "Save preferences" }));
    expect(await screen.findByText("Preferences saved.")).toBeDefined();
    expect(saved(server)?.channels).toEqual({ ch_print: { push: false, email: false } });
    expect(saved(server)?.quietHours.enabled).toBe(true);
  });

  test("single tab editing quiet hours then enabling DND saves cleanly with the DND version (#93)", async () => {
    const server = newServer();
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("switch", { name: "Quiet hours every day" }));
    const initial = await app.runtime.api.client.api.getNotificationSettings({
      workspaceId: "workspace_birchwood",
    });
    await app.user.click(screen.getByRole("button", { name: "Turn on" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "For an hour" }));
    await waitFor(() => expect(saved(server)?.dndUntil).not.toBeNull());
    const afterDnd = await app.runtime.api.client.api.getNotificationSettings({
      workspaceId: "workspace_birchwood",
    });
    expect(afterDnd.version).not.toBe(initial.version);
    await app.user.click(screen.getByRole("button", { name: "Save preferences" }));
    expect(await screen.findByText("Preferences saved.")).toBeDefined();
    const saveCall = server.calls.findLast((c) => c.method === "setNotificationSettings");
    expect(saveCall?.params.expectedVersion).toBe(afterDnd.version);
    expect(saved(server)?.quietHours.enabled).toBe(true);
    expect(saved(server)?.dndUntil).not.toBeNull();
  });

  test("reverting quiet hours clears the draft so another tab's mute appears on DND without Save or 409 (#93)", async () => {
    const server = newServer();
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("switch", { name: "Quiet hours every day" }));
    await app.user.click(screen.getByRole("switch", { name: "Quiet hours every day" }));
    expect(screen.queryByRole("button", { name: "Save preferences" }) === null).toBe(true);
    // Another tab mutes #print-queue after the user reverted the edit.
    server.notificationSettings.set("workspace_birchwood/usr_ana", {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      channels: { ch_print: { push: false, email: false } },
    });
    // Enabling DND fetches the newer server state and must show #print-queue immediately.
    await app.user.click(screen.getByRole("button", { name: "Turn on" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "For an hour" }));
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Muted channels" })).getByText("#print-queue"),
      ).toBeDefined(),
    );
    expect(screen.queryByRole("button", { name: "Save preferences" }) === null).toBe(true);
    expect(screen.queryByRole("alert") === null).toBe(true);
    expect(saved(server)?.channels).toEqual({ ch_print: { push: false, email: false } });
    expect(saved(server)?.dndUntil).not.toBeNull();
  });

  test("reverting quiet hours clears the draft so another tab's mute appears on background refetch without Save or 409 (#93)", async () => {
    const server = newServer();
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("switch", { name: "Quiet hours every day" }));
    await app.user.click(screen.getByRole("switch", { name: "Quiet hours every day" }));
    expect(screen.queryByRole("button", { name: "Save preferences" }) === null).toBe(true);
    server.notificationSettings.set("workspace_birchwood/usr_ana", {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      channels: { ch_print: { push: false, email: false } },
    });
    const readsBefore = server.calls.filter((c) => c.method === "getNotificationSettings").length;
    await act(async () => {
      await app.runtime.queryClient.refetchQueries({ type: "active" });
    });
    expect(server.calls.filter((c) => c.method === "getNotificationSettings").length).toBeGreaterThan(
      readsBefore,
    );
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Muted channels" })).getByText("#print-queue"),
      ).toBeDefined(),
    );
    expect(screen.queryByRole("button", { name: "Save preferences" }) === null).toBe(true);
    expect(screen.queryByRole("alert") === null).toBe(true);
  });

  test("reverting quiet hours after DND brought another tab's mute adopts the newer server state (#93)", async () => {
    const server = newServer();
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("switch", { name: "Quiet hours every day" }));
    server.notificationSettings.set("workspace_birchwood/usr_ana", {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      channels: { ch_print: { push: false, email: false } },
    });
    await app.user.click(screen.getByRole("button", { name: "Turn on" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "For an hour" }));
    await waitFor(() => expect(saved(server)?.dndUntil).not.toBeNull());
    // While dirty, the other tab's mute stays hidden.
    expect(
      within(screen.getByRole("list", { name: "Muted channels" })).queryByText("#print-queue") === null,
    ).toBe(true);
    // Reverting quiet hours back to the base adopts the newer confirmed state immediately.
    await app.user.click(screen.getByRole("switch", { name: "Quiet hours every day" }));
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Muted channels" })).getByText("#print-queue"),
      ).toBeDefined(),
    );
    expect(screen.queryByRole("button", { name: "Save preferences" }) === null).toBe(true);
    expect(screen.queryByRole("alert") === null).toBe(true);
    // A fresh edit afterwards saves cleanly against the latest server version without 409.
    await app.user.click(screen.getByRole("switch", { name: "Quiet hours every day" }));
    await app.user.click(screen.getByRole("button", { name: "Save preferences" }));
    expect(await screen.findByText("Preferences saved.")).toBeDefined();
    expect(saved(server)?.channels).toEqual({ ch_print: { push: false, email: false } });
    expect(saved(server)?.quietHours.enabled).toBe(true);
  });

  test("an edit made while Save is on its way stays a draft", async () => {
    const server = newServer();
    const held = server.hold("setNotificationSettings");
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    await app.user.click(
      await screen.findByRole("switch", { name: "Push to my devices when something needs me" }),
    );
    await app.user.click(screen.getByRole("button", { name: "Save preferences" }));
    await app.user.click(screen.getByRole("switch", { name: "Quiet hours every day" }));
    held.release();
    await screen.findByText("Preferences saved.");
    expect(screen.getByRole("switch", { name: "Quiet hours every day" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(screen.getByRole("button", { name: "Save preferences" }).hasAttribute("disabled")).toBe(false);
  });

  test("undoing an edit while Save is in flight keeps the undo as a draft (#93)", async () => {
    const server = newServer();
    const held = server.hold("setNotificationSettings");
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("switch", { name: "Quiet hours every day" }));
    await app.user.click(screen.getByRole("button", { name: "Save preferences" }));
    // Disable quiet hours while the save of enabled=true is still in flight.
    await app.user.click(screen.getByRole("switch", { name: "Quiet hours every day" }));
    held.release();
    await screen.findByText("Preferences saved.");
    expect(screen.getByRole("switch", { name: "Quiet hours every day" }).getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(screen.getByRole("button", { name: "Save preferences" }).hasAttribute("disabled")).toBe(false);
    // Saving the follow-up undo succeeds against the newly saved version without 409.
    await app.user.click(screen.getByRole("button", { name: "Save preferences" }));
    await waitFor(() => expect(saved(server)?.quietHours.enabled).toBe(false));
    expect(screen.queryByRole("alert") === null).toBe(true);
  });

  test("returning to submitted values during Save clears the draft by value so later refetches apply cleanly (#93)", async () => {
    const server = newServer();
    const held = server.hold("setNotificationSettings");
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("switch", { name: "Quiet hours every day" }));
    await app.user.click(screen.getByRole("button", { name: "Save preferences" }));
    // Toggle quiet hours off and back on while Save is in flight (new object reference, same value).
    await app.user.click(screen.getByRole("switch", { name: "Quiet hours every day" }));
    await app.user.click(screen.getByRole("switch", { name: "Quiet hours every day" }));
    held.release();
    await screen.findByText("Preferences saved.");
    expect(screen.queryByRole("button", { name: "Save preferences" }) === null).toBe(true);
    // Another tab mutes #print-queue; refetch must surface it and next edit must save without 409.
    server.notificationSettings.set("workspace_birchwood/usr_ana", {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      quietHours: { ...DEFAULT_NOTIFICATION_SETTINGS.quietHours, enabled: true },
      channels: { ch_print: { push: false, email: false } },
    });
    await act(async () => {
      await app.runtime.queryClient.refetchQueries({ type: "active" });
    });
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Muted channels" })).getByText("#print-queue"),
      ).toBeDefined(),
    );
    expect(screen.queryByRole("button", { name: "Save preferences" }) === null).toBe(true);
    await app.user.click(screen.getByRole("switch", { name: "Quiet hours every day" }));
    await app.user.click(screen.getByRole("button", { name: "Save preferences" }));
    await waitFor(() => expect(saved(server)?.quietHours.enabled).toBe(false));
    expect(saved(server)?.channels).toEqual({ ch_print: { push: false, email: false } });
    expect(screen.queryByRole("alert") === null).toBe(true);
  });

  test("saving when persisted locale differs from UI locale clears the draft and keeps refetches clean (#93)", async () => {
    const server = newServer();
    server.notificationSettings.set("workspace_birchwood/usr_ana", {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      locale: "pt-BR",
    });
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("switch", { name: "Quiet hours every day" }));
    await app.user.click(screen.getByRole("button", { name: "Save preferences" }));
    await screen.findByText("Preferences saved.");
    expect(saved(server)?.locale).toBe("en");
    expect(screen.queryByRole("button", { name: "Save preferences" }) === null).toBe(true);

    // Also verify toggling off and back on during an in-flight Save with mismatched persisted locale.
    server.notificationSettings.set("workspace_birchwood/usr_ana", {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      locale: "pt-BR",
      quietHours: { ...DEFAULT_NOTIFICATION_SETTINGS.quietHours, enabled: true },
    });
    await act(async () => {
      await app.runtime.queryClient.refetchQueries({ type: "active" });
    });
    const held = server.hold("setNotificationSettings");
    await app.user.click(screen.getByRole("switch", { name: "Quiet hours every day" }));
    await app.user.click(screen.getByRole("button", { name: "Save preferences" }));
    await app.user.click(screen.getByRole("switch", { name: "Quiet hours every day" }));
    await app.user.click(screen.getByRole("switch", { name: "Quiet hours every day" }));
    held.release();
    await screen.findByText("Preferences saved.");
    expect(screen.queryByRole("button", { name: "Save preferences" }) === null).toBe(true);

    // Another tab mutes #print-queue; refetch surfaces it and a follow-up edit saves cleanly without 409.
    server.notificationSettings.set("workspace_birchwood/usr_ana", {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      locale: "en",
      quietHours: { ...DEFAULT_NOTIFICATION_SETTINGS.quietHours, enabled: false },
      channels: { ch_print: { push: false, email: false } },
    });
    await act(async () => {
      await app.runtime.queryClient.refetchQueries({ type: "active" });
    });
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Muted channels" })).getByText("#print-queue"),
      ).toBeDefined(),
    );
    expect(screen.queryByRole("button", { name: "Save preferences" }) === null).toBe(true);
    await app.user.click(screen.getByRole("switch", { name: "Quiet hours every day" }));
    await app.user.click(screen.getByRole("button", { name: "Save preferences" }));
    await waitFor(() => expect(saved(server)?.quietHours.enabled).toBe(true));
    expect(saved(server)?.channels).toEqual({ ch_print: { push: false, email: false } });
    expect(screen.queryByRole("alert") === null).toBe(true);
  });

  test("channels that fail to load say so and can be loaded again", async () => {
    const server = newServer();
    server.force("listChannels", { kind: "error", status: 500, code: "internal" }, 1 + QUERY_RETRIES);
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    const alerts = await screen.findAllByText("The channels could not be loaded, so none can be picked.");
    expect(alerts.length).toBeGreaterThan(0);
    const alert = alerts[0]?.closest("[role=alert]") as HTMLElement;
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(screen.queryByText("The channels could not be loaded, so none can be picked.") === null).toBe(
        true,
      ),
    );
  });

  test("joining one seeded channel does not join the other", async () => {
    const server = newServer();
    server.enroll("workspace_birchwood", "usr_noor", "member");
    const { runtime } = newTestRuntime({ path: PATH, signedInAs: "usr_noor", server });
    await runtime.api.client.api.joinChannel({ workspaceId: "workspace_birchwood", channelId: "ch_general" });
    const members = (id: string) => server.state.channels.find((channel) => channel.id === id)?.memberIds;
    expect(members("ch_general")).toContain("usr_noor");
    expect(members("ch_print")).not.toContain("usr_noor");
  });

  test("failed: a retry that works", async () => {
    const server = newServer();
    server.force(
      "getNotificationSettings",
      { kind: "error", status: 500, code: "internal" },
      1 + QUERY_RETRIES,
    );
    const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Your notification preferences could not be loaded");
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("heading", { level: 2, name: "How you are reached" })).toBeDefined();
  });

  test("turning push on refuses when permission is denied and never subscribes", async () => {
    await withBrowserPush(
      {
        serviceWorker: {
          register: async () => {
            throw new Error("must not register when denied");
          },
          getRegistration: async () => undefined,
        },
        notification: { permission: "default", requestPermission: async () => "denied" },
      },
      async () => {
        const server = newServer();
        server.notificationSettings.set("workspace_birchwood/usr_ana", {
          ...DEFAULT_NOTIFICATION_SETTINGS,
          push: false,
        });
        const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
        const toggle = await screen.findByRole("switch", {
          name: "Push to my devices when something needs me",
        });
        expect(toggle.getAttribute("aria-checked")).toBe("false");
        await app.user.click(toggle);
        expect(
          await screen.findByText(
            "Push notifications are blocked in this browser. Allow them in your browser settings and try again.",
          ),
        ).toBeDefined();
        expect(toggle.getAttribute("aria-checked")).toBe("false");
        expect(server.pushSubscriptions.size).toBe(0);
      },
    );
  });

  test("turning push on shows a neutral message when the prompt is dismissed", async () => {
    await withBrowserPush(
      {
        serviceWorker: {
          register: async () => {
            throw new Error("must not register when dismissed");
          },
          getRegistration: async () => undefined,
        },
        notification: { permission: "default", requestPermission: async () => "default" },
      },
      async () => {
        const server = newServer();
        server.notificationSettings.set("workspace_birchwood/usr_ana", {
          ...DEFAULT_NOTIFICATION_SETTINGS,
          push: false,
        });
        const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
        const toggle = await screen.findByRole("switch", {
          name: "Push to my devices when something needs me",
        });
        await app.user.click(toggle);
        expect(
          await screen.findByText(
            "Notification permission was not granted. You can try again whenever you want.",
          ),
        ).toBeDefined();
        expect(screen.queryByRole("alert")).toBeNull();
        expect(toggle.getAttribute("aria-checked")).toBe("false");
        expect(server.pushSubscriptions.size).toBe(0);
      },
    );
  });

  test("initial user with push enabled and permission granted auto-syncs silently", async () => {
    const pushMock = createPushMock("https://fcm.googleapis.com/fcm/send/pref-auto");
    await withBrowserPush(
      {
        serviceWorker: pushMock.serviceWorker,
        notification: {
          permission: "granted",
          requestPermission: async () => {
            throw new Error("must not prompt when already granted");
          },
        },
      },
      async () => {
        const server = newServer();
        await renderApp({ path: PATH, signedInAs: "usr_ana", server });
        expect(await screen.findByText("On for this device")).toBeDefined();
        expect(pushMock.registers()).toBe(1);
        expect(pushMock.subscribes()).toBe(1);
        expect(server.pushSubscriptions.size).toBe(1);
      },
    );
  });

  test("initial user with push enabled and default permission can enable on this device", async () => {
    const pushMock = createPushMock("https://fcm.googleapis.com/fcm/send/pref-device");
    await withBrowserPush(
      {
        serviceWorker: pushMock.serviceWorker,
        notification: { permission: "default", requestPermission: async () => "granted" },
      },
      async () => {
        const server = newServer();
        const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
        expect(await screen.findByText("Off on this device")).toBeDefined();
        const toggle = screen.getByRole("switch", {
          name: "Push to my devices when something needs me",
        });
        expect(toggle.getAttribute("aria-checked")).toBe("true");
        await app.user.click(screen.getByRole("button", { name: "Enable on this device" }));
        expect(await screen.findByText("On for this device")).toBeDefined();
        expect(toggle.getAttribute("aria-checked")).toBe("true");
        expect(pushMock.subscribes()).toBe(1);
        expect(server.pushSubscriptions.size).toBe(1);
      },
    );
  });

  test("initial user with push enabled and denied permission sees blocked status", async () => {
    const pushMock = createPushMock("https://fcm.googleapis.com/fcm/send/pref-denied");
    await withBrowserPush(
      {
        serviceWorker: pushMock.serviceWorker,
        notification: { permission: "denied", requestPermission: async () => "denied" },
      },
      async () => {
        const server = newServer();
        await renderApp({ path: PATH, signedInAs: "usr_ana", server });
        expect(await screen.findByText("Blocked in this browser")).toBeDefined();
        expect(screen.queryByRole("button", { name: "Enable on this device" })).toBeNull();
        expect(server.pushSubscriptions.size).toBe(0);
      },
    );
  });

  test("turning push on subscribes, toggling workspace switch off keeps device subscription, and disabling on this device unsubscribes", async () => {
    const pushMock = createPushMock("https://fcm.googleapis.com/fcm/send/pref-1");
    await withBrowserPush(
      {
        serviceWorker: pushMock.serviceWorker,
        notification: { permission: "default", requestPermission: async () => "granted" },
      },
      async () => {
        const server = newServer();
        server.notificationSettings.set("workspace_birchwood/usr_ana", {
          ...DEFAULT_NOTIFICATION_SETTINGS,
          push: false,
        });
        const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
        const toggle = await screen.findByRole("switch", {
          name: "Push to my devices when something needs me",
        });
        await app.user.click(toggle);
        await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
        expect(await screen.findByText("On for this device")).toBeDefined();
        expect(server.pushSubscriptions.size).toBe(1);

        // Turning off the workspace switch is only a draft change and keeps the global subscription.
        await app.user.click(toggle);
        expect(toggle.getAttribute("aria-checked")).toBe("false");
        expect(server.pushSubscriptions.size).toBe(1);
        expect(pushMock.unsubscribes()).toBe(0);

        // Explicitly disabling on this device calls DELETE and subscription.unsubscribe().
        await app.user.click(screen.getByRole("button", { name: "Disable on this device" }));
        await waitFor(() => expect(pushMock.unsubscribes()).toBe(1));
        expect(server.pushSubscriptions.size).toBe(0);
        expect(screen.queryByText("On for this device")).toBeNull();
      },
    );
  });

  test("disabling on this device shows an error and keeps subscription when server delete fails", async () => {
    const pushMock = createPushMock("https://fcm.googleapis.com/fcm/send/pref-err");
    await withBrowserPush(
      {
        serviceWorker: pushMock.serviceWorker,
        notification: { permission: "granted", requestPermission: async () => "granted" },
      },
      async () => {
        const server = newServer();
        const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
        expect(await screen.findByText("On for this device")).toBeDefined();
        expect(server.pushSubscriptions.size).toBe(1);

        server.force("clearPushSubscriptions", { kind: "error", status: 500, code: "internal" }, 1);
        await app.user.click(screen.getByRole("button", { name: "Disable on this device" }));
        expect(
          await screen.findByText("Push notifications could not be disabled on this device. Try again."),
        ).toBeDefined();
        expect(pushMock.unsubscribes()).toBe(0);
        expect(server.pushSubscriptions.size).toBe(1);
        expect(screen.getByText("On for this device")).toBeDefined();
      },
    );
  });

  test("concurrent push clicks are blocked while a push operation is in flight", async () => {
    const pushMock = createPushMock("https://fcm.googleapis.com/fcm/send/pref-busy");
    await withBrowserPush(
      {
        serviceWorker: pushMock.serviceWorker,
        notification: { permission: "default", requestPermission: async () => "granted" },
      },
      async () => {
        const server = newServer();
        const held = server.hold("createPushSubscription");
        const app = await renderApp({ path: PATH, signedInAs: "usr_ana", server });
        const enable = await screen.findByRole("button", { name: "Enable on this device" });
        const toggle = screen.getByRole("switch", {
          name: "Push to my devices when something needs me",
        });
        await app.user.click(enable);
        await waitFor(() => expect(enable.hasAttribute("disabled")).toBe(true));
        expect(toggle.hasAttribute("disabled")).toBe(true);
        await app.user.click(enable);
        await app.user.click(toggle);
        expect(pushMock.subscribes()).toBe(1);
        held.release();
        expect(await screen.findByText("On for this device")).toBeDefined();
        expect(server.pushSubscriptions.size).toBe(1);
      },
    );
  });
});

function createPushMock(endpoint: string) {
  const p256dh = Buffer.from([0x04, ...new Uint8Array(64).fill(2)]).toString("base64url");
  const auth = Buffer.from(new Uint8Array(16).fill(3)).toString("base64url");
  let registers = 0;
  let subscribes = 0;
  let unsubscribes = 0;
  let currentSub: {
    endpoint: string;
    options: { userVisibleOnly: boolean; applicationServerKey: ArrayBuffer | null };
    toJSON: () => PushSubscriptionJSON;
    unsubscribe: () => Promise<boolean>;
  } | null = null;
  const registration = {
    pushManager: {
      subscribe: async (opts: PushSubscriptionOptionsInit) => {
        subscribes += 1;
        const raw = opts.applicationServerKey;
        const keyCopy =
          raw instanceof ArrayBuffer
            ? raw.slice(0)
            : raw && ArrayBuffer.isView(raw)
              ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength).slice().buffer
              : null;
        if (currentSub) {
          throw new DOMException("Already subscribed", "InvalidStateError");
        }
        currentSub = {
          endpoint,
          options: { userVisibleOnly: true, applicationServerKey: keyCopy },
          toJSON: () => ({ endpoint, keys: { p256dh, auth } }),
          unsubscribe: async () => {
            unsubscribes += 1;
            currentSub = null;
            return true;
          },
        };
        return currentSub;
      },
      getSubscription: async () => currentSub,
    },
  };
  return {
    serviceWorker: {
      register: async () => {
        registers += 1;
        return registration;
      },
      getRegistration: async () => registration,
    },
    registers: () => registers,
    subscribes: () => subscribes,
    unsubscribes: () => unsubscribes,
  };
}

async function withBrowserPush(
  env: { serviceWorker: unknown; notification: unknown },
  run: () => Promise<void>,
) {
  const prevSw = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
  const prevNotification = Object.getOwnPropertyDescriptor(window, "Notification");
  const prevPushManager = Object.getOwnPropertyDescriptor(window, "PushManager");
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: env.serviceWorker });
  Object.defineProperty(window, "Notification", { configurable: true, value: env.notification });
  Object.defineProperty(window, "PushManager", { configurable: true, value: class PushManager {} });
  try {
    await run();
  } finally {
    if (prevSw) Object.defineProperty(navigator, "serviceWorker", prevSw);
    else Reflect.deleteProperty(navigator, "serviceWorker");
    if (prevNotification) Object.defineProperty(window, "Notification", prevNotification);
    else Reflect.deleteProperty(window, "Notification");
    if (prevPushManager) Object.defineProperty(window, "PushManager", prevPushManager);
    else Reflect.deleteProperty(window, "PushManager");
  }
}

const base: AppNotification = {
  id: "n",
  actors: [{ type: "person", id: "usr_jonas" }],
  count: 1,
  createdAt: "2026-11-14T10:00:00.000Z",
  updatedAt: "2026-11-14T10:00:00.000Z",
  critical: false,
  doneAt: null,
  kind: "mention",
  latest: {},
  mutedUntil: null,
  readAt: null,
  reason: "mentioned",
  remindAt: null,
  ruleId: null,
  savedAt: null,
  source: {},
  tab: "action_needed",
  waiting: false,
  workState: null,
};

describe("where a notice leads", () => {
  const ws = "workspace_birchwood";
  test("each source to its screen", () => {
    expect(destinationOf({ ...base, kind: "approval", source: { approvalId: "a" } }, ws)).toEqual({
      route: "decisions",
      params: { workspaceId: ws },
    });
    expect(destinationOf({ ...base, source: { debateId: "d" } }, ws)).toEqual({
      route: "debate",
      params: { workspaceId: ws, debateId: "d" },
    });
    expect(destinationOf({ ...base, source: { issueSeq: 12 } }, ws)).toEqual({
      route: "issue",
      params: { workspaceId: ws, issueSeq: "12" },
    });
    expect(destinationOf({ ...base, source: { channelId: "c", threadId: "t" } }, ws)?.route).toBe("thread");
    expect(destinationOf({ ...base, source: { channelId: "c" } }, ws)?.route).toBe("channel");
    // An agent's proposal for someone who can't read the conversation its card is in: the calendar shows it.
    expect(destinationOf({ ...base, source: { calendarProposalId: "p" } }, ws)).toEqual({
      route: "calendar",
      params: { workspaceId: ws },
    });
    expect(
      destinationOf(
        { ...base, kind: "dm", actors: [{ type: "agent", id: "agt" }], source: { dmId: "x" } },
        ws,
      ),
    ).toEqual({ route: "principal", params: { workspaceId: ws } });
    expect(
      destinationOf(
        {
          ...base,
          kind: "dm",
          actors: [{ type: "agent", id: "agt" }],
          source: { dmId: "x", threadId: "msg_root" },
        },
        ws,
      ),
    ).toEqual({ route: "principalThread", params: { workspaceId: ws, threadId: "msg_root" } });
    // Without a conversation, an agent's request is taken up with the Principal Agent.
    expect(destinationOf({ ...base, actors: [{ type: "agent", id: "agt" }] }, ws)).toEqual({
      route: "principal",
      params: { workspaceId: ws },
    });
    // A sector's own run has no actor, and no agent page to lead to.
    expect(destinationOf({ ...base, actors: [] }, ws)).toBeUndefined();
    expect(destinationOf(base, ws)).toBeUndefined();
  });

  test("pages are joined without repeating a notice", () => {
    const a = { ...base, id: "a" };
    const b = { ...base, id: "b" };
    expect(joinPages([a, b], [b, { ...base, id: "c" }]).map((n) => n.id)).toEqual(["a", "b", "c"]);
    // Two older pages that both carry the same notice.
    const c = { ...base, id: "c" };
    expect(joinPages([a], [c], [c, b]).map((n) => n.id)).toEqual(["a", "c", "b"]);
  });

  test("days and the later options follow the local calendar", () => {
    const now = new Date(2026, 10, 14, 12).getTime(); // a Saturday, noon local time
    expect(noticeDayOf(new Date(2026, 10, 14, 0, 30).toISOString(), now)).toEqual({ day: "today" });
    expect(noticeDayOf(new Date(2026, 10, 13, 23).toISOString(), now)).toEqual({ day: "yesterday" });
    expect(noticeDayOf(new Date(2026, 10, 12, 23).toISOString(), now)).toEqual({
      day: "date",
      start: new Date(2026, 10, 12).getTime(),
    });
    const at = (date: Date, id: string) => ({ id, updatedAt: date.toISOString() });
    const sections = byDay(
      [
        at(new Date(2026, 10, 14, 9), "a"),
        at(new Date(2026, 10, 14, 1), "b"),
        at(new Date(2026, 10, 13, 8), "c"),
        at(new Date(2026, 10, 9, 18), "d"),
        at(new Date(2026, 10, 9, 7), "e"),
        at(new Date(2026, 10, 2, 7), "f"),
      ],
      now,
    );
    expect(sections.map((section) => section.notices.map((notice) => notice.id))).toEqual([
      ["a", "b"],
      ["c"],
      ["d", "e"],
      ["f"],
    ]);
    const [hour, tomorrow, monday] = laterOptions(now);
    expect(hour?.at.getTime()).toBe(now + 3_600_000);
    expect(tomorrow?.at.getTime()).toBe(new Date(2026, 10, 15, 9).getTime());
    expect(monday?.at.getTime()).toBe(new Date(2026, 10, 16, 9).getTime());
    // A day with 25 hours (clocks going back) still has its whole yesterday.
    const afterShift = new Date(2026, 10, 2, 12).getTime();
    expect(noticeDayOf(new Date(2026, 10, 1, 0, 30).toISOString(), afterShift)).toEqual({ day: "yesterday" });
    // On a Monday, "Monday" is the next one.
    expect(laterOptions(new Date(2026, 10, 16, 8).getTime())[2]?.at.getTime()).toBe(
      new Date(2026, 10, 23, 9).getTime(),
    );
  });
});
