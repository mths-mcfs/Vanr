// The open tabs: which address is which tab, and whose they are.
import { describe, expect, test } from "bun:test";
import { memoryStore, STORAGE_KEYS } from "../platform/storage.ts";
import type { RouteId } from "../routes.ts";
import { arrive, createTabStore, MAX_TABS, type Tab, tabId } from "./TabStore.ts";

const WS = "workspace_a";
const at = (
  routeId: RouteId,
  params: Record<string, string> = {},
  search: Record<string, string> = {},
): Tab => ({
  routeId,
  params: { workspaceId: WS, ...params },
  search,
});
const ids = (tabs: readonly Tab[]) => tabs.map(tabId);

describe("which address is which tab", () => {
  test("two channels, two settings sections and two views of a base are tabs of their own", () => {
    const places = [
      at("channel", { channelId: "ch_a" }),
      at("channel", { channelId: "ch_b" }),
      at("settings", { section: "members" }),
      at("settings", { section: "profile" }),
      at("base", { baseId: "b1" }, { view: "v1" }),
      at("base", { baseId: "b1" }, { view: "v2" }),
    ];
    const tabs = places.reduce<readonly Tab[]>((open, place) => arrive(open, place), []);
    expect(new Set(ids(tabs)).size).toBe(6);
  });

  test("another state of the same screen keeps its tab, with the latest state", () => {
    const tabs = arrive([at("issues"), at("wiki")], at("issues", {}, { q: "kiln" }));
    expect(tabs).toEqual([at("issues", {}, { q: "kiln" }), at("wiki")]);
  });

  test("a correction of the address takes the tab over instead of opening one", () => {
    const base = at("base", { baseId: "b1" });
    const tabs = arrive([at("home"), base], at("base", { baseId: "b1" }, { view: "v1" }), tabId(base));
    expect(tabs).toEqual([at("home"), at("base", { baseId: "b1" }, { view: "v1" })]);
  });

  test("a correction that leads to a place with a tab already leaves only that one", () => {
    const base = at("base", { baseId: "b1" });
    const grid = at("base", { baseId: "b1" }, { view: "v1" });
    expect(arrive([grid, at("wiki"), base], grid, tabId(base))).toEqual([grid, at("wiki")]);
  });

  test("past the limit the oldest one closes", () => {
    let tabs: readonly Tab[] = [];
    for (let n = 0; n <= MAX_TABS; n++) tabs = arrive(tabs, at("channel", { channelId: `ch_${n}` }));
    expect(tabs).toHaveLength(MAX_TABS);
    expect(tabs[0]?.params.channelId).toBe("ch_1");
    expect(tabs.at(-1)?.params.channelId).toBe(`ch_${MAX_TABS}`);
  });

  test("what an address does once is not repeated when its tab is opened again", () => {
    expect(arrive([], at("notifications", {}, { open: "ntf_1", filter: "waiting" }))).toEqual([
      at("notifications", {}, { filter: "waiting" }),
    ]);
  });
});

describe("whose tabs they are", () => {
  test("each person and workspace has its own", () => {
    const store = createTabStore(memoryStore());
    store.claim("usr_ana");
    store.write("usr_ana", WS, [at("wiki")]);
    expect(store.read("usr_ana", WS)).toEqual([at("wiki")]);
    expect(store.read("usr_ana", "workspace_b")).toEqual([]);
    expect(store.read("usr_iris", WS)).toEqual([]);
  });

  test("signing out drops them, and so does someone else signing in", () => {
    const store = createTabStore(memoryStore());
    store.write("usr_ana", WS, [at("wiki")]);
    store.claim("usr_ana");
    expect(store.read("usr_ana", WS)).toHaveLength(1);
    store.claim("usr_iris");
    store.claim("usr_ana");
    expect(store.read("usr_ana", WS)).toEqual([]);
    store.write("usr_ana", WS, [at("wiki")]);
    store.clear();
    expect(store.read("usr_ana", WS)).toEqual([]);
  });

  test("what is stored and is not a tab of this workspace is left out, and the rest stays", () => {
    const kept = memoryStore();
    const broken = [
      at("wiki"),
      { routeId: "no-such-route", params: {}, search: {} },
      { ...at("channel"), params: { workspaceId: WS } },
      { ...at("files"), params: { workspaceId: "workspace_b" } },
      { routeId: "login", params: {}, search: {} },
      null,
    ];
    kept.setItem(STORAGE_KEYS.tabs, JSON.stringify({ owner: "usr_ana", workspaces: { [WS]: broken } }));
    expect(createTabStore(kept).read("usr_ana", WS)).toEqual([at("wiki")]);
    kept.setItem(STORAGE_KEYS.tabs, "not json");
    expect(createTabStore(kept).read("usr_ana", WS)).toEqual([]);
  });
});
