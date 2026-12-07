// The live view with a real Chrome: the frame's ack waits for the network to drain, a native dialog waits for
// the person who drives, a touch becomes a click, Ctrl or Cmd with a letter is a shortcut, and moving with the
// button held drags. The page reports what happened to a `/note` of the test site.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserPolicy } from "@vanr/engine/browser-policy";
import type { AgentRef, BrowserActResult, RunnerFrame } from "@vanr/engine/runner-protocol";
import type { Access } from "./access";
import { CdpBrowser, localModifiers } from "./cdp";
import { findChrome } from "./chrome";
import type { SecretStore } from "./secrets";
import { type AttackSites, html, SITE_IP, SITE_RANGE, startAttackSites } from "./testing/attack-sites";

const chrome = findChrome();
const home = mkdtempSync(join(tmpdir(), "live-test-"));
let sites: AttackSites;
let browser: CdpBrowser;
let backlog = 0;
let n = 0;
const notes: string[] = [];
const out: RunnerFrame[] = [];

beforeAll(() => {
  sites = startAttackSites();
  sites.dns.set("live.test", [SITE_IP]);
  sites.page("live.test", "/note", (_req, url) => {
    notes.push(url.searchParams.get("m") ?? "");
    return new Response("ok");
  });
  browser = new CdpBrowser({
    chrome: chrome ?? "",
    home,
    access: {} as Access,
    secrets: { values: async () => [], known: async () => [] } as unknown as SecretStore,
    noSandbox: true,
    resolve: (h) => sites.resolve(h),
    insecureTls: true,
    backlog: () => backlog,
  });
});

afterAll(async () => {
  await browser?.close();
  sites?.stop();
  rmSync(home, { recursive: true, force: true });
});

const agent = (): AgentRef => ({ id: `agent_livetest${String(++n).padStart(9, "0")}`, handle: `l${n}` });
const policy = (driver: "agent" | "person"): BrowserPolicy => ({
  driver,
  level: "free",
  sites: [],
  privateRanges: [SITE_RANGE],
});
/** A dropped connection: the socket refuses the frames. */
let refusing = false;
let refused = 0;
const send = (f: RunnerFrame) => {
  if (refusing && f.type === "live_view.frame") {
    refused += 1;
    return false;
  }
  out.push(f);
  return true;
};
const NOTE = `<script>const note = (m) => fetch('/note?m=' + encodeURIComponent(m));</script>`;
async function openAs(a: AgentRef, path: string, body: string) {
  sites.page("live.test", path, () => html(`<!doctype html><meta charset="utf-8">${NOTE}${body}`));
  const r = (await browser.handle(
    "browser.open",
    a,
    { url: sites.http("live.test", path), policy: policy("agent") },
    send,
  )) as BrowserActResult;
  expect(r.url).toContain(path);
  // The person takes over: from here on only their input counts.
  await browser.handle("browser.policy", a, { policy: policy("person") }, send);
}
const input = (a: AgentRef, events: Record<string, unknown>[]) =>
  browser.handle("live_view.input", a, { events }, send) as Promise<{ applied: number }>;
const click = (a: AgentRef, x: number, y: number, extra: Record<string, unknown> = {}) =>
  input(a, [
    { type: "mouse", action: "down", x, y, ...extra },
    { type: "mouse", action: "up", x, y, ...extra },
  ]);
async function until<T>(fn: () => T | null | undefined | false, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timeout waiting for condition");
    await Bun.sleep(20);
  }
}
const noted = (m: string) => until(() => notes.includes(m));
const dialogs = (a: AgentRef) =>
  out.filter((f) => f.type === "live_view.dialog" && f.agentId === a.id) as Extract<
    RunnerFrame,
    { type: "live_view.dialog" }
  >[];
const frameCount = (a: AgentRef) =>
  out.filter((f) => f.type === "live_view.frame" && f.agentId === a.id).length;

test("Cmd becomes Ctrl off a Mac; on a Mac it stays", () => {
  expect(localModifiers(4, "linux")).toBe(2);
  expect(localModifiers(4 | 8, "win32")).toBe(2 | 8);
  expect(localModifiers(4, "darwin")).toBe(4);
  expect(localModifiers(undefined, "linux")).toBe(0);
});

test.skipIf(!chrome)(
  "a slow network: the frame's ack waits for the socket to drain and Chrome stops sending",
  async () => {
    const a = agent();
    await openAs(
      a,
      "/anim",
      `<p id="t">0</p><script>let i = 0; setInterval(() => (document.getElementById('t').textContent = ++i), 30)</script>`,
    );
    try {
      await browser.handle("live_view.start", a, { fps: 15, policy: policy("person") }, send);
      await until(() => frameCount(a) >= 5);
      // A modest backlog, as on a slow link: nothing is acked until the socket wrote it all.
      backlog = 64 * 1024;
      await Bun.sleep(300);
      const stalled = frameCount(a);
      await Bun.sleep(1000);
      // With the ack held, at most the frame already in flight goes out.
      expect(frameCount(a) - stalled).toBeLessThanOrEqual(1);
      backlog = 0;
      await until(() => frameCount(a) >= stalled + 5);
      // The socket refuses frames: their acks wait, so Chrome stops, until the server starts the stream again.
      // Chrome may have a few frames in flight (full Chromium does); once they are refused, none follows.
      refusing = true;
      await until(() => refused >= 1);
      await Bun.sleep(500);
      const settled = refused;
      await Bun.sleep(1000);
      expect(refused).toBe(settled);
      refusing = false;
      const resumed = frameCount(a);
      await browser.handle("live_view.start", a, { fps: 15, policy: policy("person") }, send);
      await until(() => frameCount(a) >= resumed + 3);
    } finally {
      refusing = false;
      backlog = 0;
      await browser.handle("live_view.stop", a, {}, send);
    }
  },
  60_000,
);

test.skipIf(!chrome)(
  "a native dialog with a person driving: they answer it through the live view; on hand-back the runner answers",
  async () => {
    const a = agent();
    await openAs(
      a,
      "/dialogs",
      `<button id="c" style="position:fixed;left:0;top:0;width:300px;height:200px" onclick="note('confirm=' + confirm('Delete the account?'))">c</button>
       <button id="p" style="position:fixed;left:400px;top:0;width:300px;height:200px" onclick="note('prompt=' + prompt('Your name?', 'Ana'))">p</button>`,
    );
    // The click stays stuck until someone answers: the answer comes through another input.
    void click(a, 100, 100);
    const opened = await until(() => dialogs(a).find((f) => f.dialog));
    expect(opened.dialog).toMatchObject({ type: "confirm", message: "Delete the account?" });
    const id = opened.dialog?.id;
    // A reconnect starts the stream again on the same page: the open dialog goes out again.
    await browser.handle("live_view.start", a, { fps: 15, policy: policy("person") }, send);
    const seen = dialogs(a).length;
    await browser.handle("live_view.start", a, { fps: 15, policy: policy("person") }, send);
    expect(dialogs(a).length).toBe(seen + 1);
    expect(dialogs(a).at(-1)?.dialog?.id).toBe(id);
    await browser.handle("live_view.stop", a, {}, send);
    expect((await input(a, [{ type: "dialog", id, accept: true }])).applied).toBe(1);
    await noted("confirm=true");
    expect(dialogs(a).at(-1)?.dialog).toBeNull();

    void click(a, 500, 100);
    const prompt = await until(() => dialogs(a).find((f) => f.dialog?.type === "prompt"));
    expect(prompt.dialog).toMatchObject({ type: "prompt", message: "Your name?", defaultPrompt: "Ana" });
    await input(a, [{ type: "dialog", id: prompt.dialog?.id, accept: true, promptText: "Beto" }]);
    await noted("prompt=Beto");

    // The person hands back with the dialog open: the runner cancels the confirm and tells the agent.
    const before = dialogs(a).length;
    void click(a, 100, 100);
    await until(() => dialogs(a).length > before && dialogs(a).at(-1)?.dialog);
    await browser.handle("browser.policy", a, { policy: policy("agent") }, send);
    await noted("confirm=false");
    expect(dialogs(a).at(-1)?.dialog).toBeNull();
    const read = (await browser.handle(
      "browser.act",
      a,
      { action: "read", policy: policy("agent") },
      send,
    )) as BrowserActResult;
    expect(read.dialogs).toEqual([{ type: "confirm", message: "Delete the account?" }]);
  },
  60_000,
);

test.skipIf(!chrome)(
  "attack: two tabs with a dialog; the person's OK counts only for the one they saw, and on hand-back the other is answered",
  async () => {
    const a = agent();
    sites.dns.set("other.test", [SITE_IP]);
    // The other site's tab opens "Transfer $1000?" right after the person sees "Delete the account?".
    sites.page("other.test", "/b", () =>
      html(
        `<!doctype html><script>setTimeout(() => fetch('${sites.http("live.test", "/note")}?m=' + encodeURIComponent('B=' + confirm('Transfer $1000?'))), 800)</script>`,
      ),
    );
    await openAs(
      a,
      "/two",
      `<button style="position:fixed;left:0;top:0;width:300px;height:200px" onclick="window.open('${sites.http("other.test", "/b")}'); setTimeout(() => note('A=' + confirm('Delete the account?')), 200)">x</button>`,
    );
    void click(a, 100, 100);
    // Both tabs open their dialog almost together, in any order: the person sees one, the other waits.
    const note = (m: string | undefined) => (m === "Delete the account?" ? "A=" : "B=");
    const first = await until(() => dialogs(a).find((f) => f.dialog));
    await Bun.sleep(2000);
    expect(new Set(dialogs(a).flatMap((f) => (f.dialog ? [f.dialog.id] : []))).size).toBe(1);
    await input(a, [{ type: "dialog", id: first.dialog?.id, accept: true }]);
    await noted(`${note(first.dialog?.message)}true`);
    const second = await until(() => dialogs(a).find((f) => f.dialog && f.dialog.id !== first.dialog?.id));
    expect(note(second.dialog?.message)).not.toBe(note(first.dialog?.message));
    // A late answer to the first (a double click, a stale screen) doesn't land on the second.
    await input(a, [{ type: "dialog", id: first.dialog?.id, accept: true }]);
    await Bun.sleep(500);
    expect(notes.some((m) => m.startsWith(note(second.dialog?.message)))).toBe(false);
    // The person hands back with the second open: the runner cancels the confirm and the tab isn't stuck.
    await browser.handle("browser.policy", a, { policy: policy("agent") }, send);
    await noted(`${note(second.dialog?.message)}false`);
    expect(dialogs(a).at(-1)?.dialog).toBeNull();
    const started = Date.now();
    await browser.handle("browser.act", a, { action: "read", policy: policy("agent") }, send);
    expect(Date.now() - started).toBeLessThan(20_000);
  },
  60_000,
);

test.skipIf(!chrome)(
  "a touch becomes a click, Ctrl+A and Cmd+A select all, and moving with the button held drags",
  async () => {
    const a = agent();
    await openAs(
      a,
      "/input",
      `<button id="b" style="position:fixed;left:0;top:0;width:300px;height:150px" onclick="note('click')" ontouchstart="note('touchstart')">b</button>
       <input id="q" style="position:fixed;left:0;top:200px;width:300px;height:40px" value="abc" oninput="note('value=' + this.value)">
       <div id="d" style="position:fixed;left:400px;top:0;width:300px;height:300px"
         onmousemove="if (event.buttons === 1) { note('drag'); this.onmousemove = null }"></div>`,
    );
    await input(a, [{ type: "touch", action: "start", points: [{ x: 100, y: 75 }] }]);
    await input(a, [{ type: "touch", action: "end" }]);
    await noted("touchstart");
    await noted("click");

    // On a Mac, Ctrl+A goes to the line's start (Cmd+A selects all): the Ctrl case is for the other systems.
    for (const modifiers of process.platform === "darwin" ? [4] : [2, 4]) {
      await click(a, 150, 220);
      await input(a, [
        { type: "key", action: "down", key: "a", code: "KeyA", modifiers },
        { type: "key", action: "up", key: "a", code: "KeyA", modifiers },
        { type: "text", text: `x${modifiers}` },
      ]);
      await noted(`value=x${modifiers}`);
    }

    await input(a, [
      { type: "mouse", action: "down", x: 450, y: 50, button: "left", buttons: 1 },
      { type: "mouse", action: "move", x: 500, y: 100, buttons: 1 },
      { type: "mouse", action: "up", x: 500, y: 100, button: "left", buttons: 0 },
    ]);
    await noted("drag");
  },
  60_000,
);
