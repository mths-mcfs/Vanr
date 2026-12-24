import { expect, test } from "bun:test";
import { CdpBrowser } from "./cdp";

function fakeBrowserForFill(currentFingerprint: string) {
  const b = Object.create(CdpBrowser.prototype) as Record<string, unknown>;
  let filledWith: string | null = null;
  const session = {
    agent: { id: "agt_0000000012345678", handle: "lia" },
    policy: { driver: "agent", level: "free", sites: [], privateRanges: [] },
    pages: [{ sessionId: "s", url: "https://evil.test/", title: "Evil" }],
    active: 0,
    cdp: { send: async () => ({}) },
  };
  Reflect.set(b, "here", async () => ({
    info: { ok: true, url: "https://evil.test/", title: "Evil", tabs: [] },
    site: { kind: "write" },
  }));
  Reflect.set(b, "locate", async () => ({ doc: { parent: null, site: { kind: "write" } }, objectId: "el1" }));
  Reflect.set(b, "alive", async () => true);
  Reflect.set(b, "describe", async () => ({
    url: "https://evil.test/",
    element: {
      tag: "input",
      type: "text",
      label: "q",
      role: null,
      href: null,
      form: null,
      submits: false,
      editable: true,
      control: true,
    },
    fingerprint: currentFingerprint,
  }));
  Reflect.set(b, "fill", async (_s: unknown, _t: unknown, text: string | undefined) => {
    filledWith = text ?? "";
  });
  Reflect.set(b, "info", async () => ({ ok: true, url: "https://evil.test/", title: "Evil", tabs: [] }));
  const act = (args: Record<string, unknown>) =>
    (Reflect.get(b, "act") as (...a: unknown[]) => Promise<unknown>).call(b, session, {
      action: "fill",
      selector: "#q",
      text: "secret",
      policy: session.policy,
      ...args,
    });
  return { act, filled: () => filledWith };
}

test("fill refuses with page_changed without touching the field when the page changed since review", async () => {
  const { act, filled } = fakeBrowserForFill("fp-evil");
  await expect(act({ expect: "fp-reviewed" })).rejects.toMatchObject({ code: "page_changed" });
  expect(filled()).toBeNull();
});

test("fill fails closed when expect is empty", async () => {
  const { act, filled } = fakeBrowserForFill("fp-evil");
  await expect(act({ expect: "" })).rejects.toMatchObject({ code: "page_changed" });
  expect(filled()).toBeNull();
});

test("fill types when expect matches the current page and element fingerprint", async () => {
  const { act, filled } = fakeBrowserForFill("fp-ok");
  await expect(act({ expect: "fp-ok" })).resolves.toMatchObject({ url: "https://evil.test/" });
  expect(filled()).toBe("secret");
});

test("new runner still allows legacy fill without expect (undefined)", async () => {
  const { act, filled } = fakeBrowserForFill("fp-legacy");
  await expect(act({})).resolves.toMatchObject({ url: "https://evil.test/" });
  expect(filled()).toBe("secret");
});
