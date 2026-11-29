import { expect, test } from "bun:test";
import type { AnyRealtimeEvent } from "@vanr/client";
import { applyLive, EMPTY_VIEW, keyEvents, modifiersOf, pagePoint, pasteEvents } from "./live-input.ts";

const press = (
  key: string,
  mods: Partial<Record<"altKey" | "ctrlKey" | "metaKey" | "shiftKey", boolean>> = {},
) =>
  keyEvents({
    key,
    code: `Key${key.toUpperCase()}`,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    ...mods,
  });

const ev = (type: string, payload: Record<string, unknown>) =>
  ({ type, payload, scope: { kind: "workspace" } }) as unknown as AnyRealtimeEvent;

test("a letter is text; Ctrl or Cmd with a letter is a shortcut with its modifier; paste waits for the paste event", () => {
  expect(press("a")).toEqual([{ type: "text", text: "a" }]);
  expect(press("A", { shiftKey: true })).toEqual([{ type: "text", text: "A" }]);
  expect(press("a", { ctrlKey: true })).toEqual([
    { type: "key", key: "a", code: "KeyA", modifiers: 2, action: "down" },
    { type: "key", key: "a", code: "KeyA", modifiers: 2, action: "up" },
  ]);
  expect(press("z", { metaKey: true, shiftKey: true })?.[0]).toMatchObject({ key: "z", modifiers: 4 | 8 });
  expect(press("v", { ctrlKey: true }) === null).toBe(true);
  expect(press("v", { metaKey: true }) === null).toBe(true);
  // AltGr on Windows arrives as Ctrl+Alt: it writes the character.
  expect(press("@", { ctrlKey: true, altKey: true })).toEqual([{ type: "text", text: "@" }]);
  // Special keys carry the modifier (Shift+Tab goes back, Shift+arrow selects); the others stay.
  const special = (key: string, shiftKey = false) =>
    keyEvents({ key, code: key, altKey: false, ctrlKey: false, metaKey: false, shiftKey });
  expect(special("Tab", true)?.[0]).toMatchObject({ key: "Tab", modifiers: 8 });
  expect(special("Enter")?.[0]).toEqual({ type: "key", key: "Enter", code: "Enter", action: "down" });
  expect(special("F5") === null).toBe(true);
  expect(modifiersOf({ altKey: true, ctrlKey: true, metaKey: true, shiftKey: true })).toBe(15);
});

test("pasted text goes in pieces of 2000", () => {
  expect(pasteEvents("x".repeat(4500)).map((e) => String(e.text).length)).toEqual([2000, 2000, 500]);
  expect(pasteEvents("")).toEqual([]);
  expect(pasteEvents("x".repeat(200_000))).toHaveLength(50);
  // An emoji across the cut goes whole into the next piece.
  const pieces = pasteEvents(`${"x".repeat(1999)}😀y`).map((e) => String(e.text));
  expect(pieces).toEqual(["x".repeat(1999), "😀y"]);
});

test("a pointer on the shown frame lands on the same spot of the agent's page", () => {
  const rect = { left: 100, top: 50, width: 640, height: 400 };
  expect(pagePoint({ clientX: 420, clientY: 250 }, rect, { width: 1280, height: 800 })).toEqual({
    x: 640,
    y: 400,
  });
  expect(pagePoint({ clientX: 1, clientY: 1 }, undefined, { width: 1280, height: 800 })).toEqual({
    x: 0,
    y: 0,
  });
  // A box wider than the frame: the frame sits in the middle, between empty bands that map to its edges.
  const wide = { left: 0, top: 0, width: 1000, height: 400 };
  const frame = { width: 800, height: 400 };
  expect(pagePoint({ clientX: 100, clientY: 200 }, wide, frame)).toEqual({ x: 0, y: 200 });
  expect(pagePoint({ clientX: 500, clientY: 200 }, wide, frame)).toEqual({ x: 400, y: 200 });
  expect(pagePoint({ clientX: 990, clientY: 0 }, wide, frame)).toEqual({ x: 800, y: 0 });
});

test("a frame, a dialog that comes and goes, and a closed browser takes the dialog along", () => {
  const metadata = { deviceWidth: 800, deviceHeight: 600, url: "https://shop.test/" };
  let v = applyLive(EMPTY_VIEW, ev("live_view.frame", { agentId: "a", seq: 1, metadata }), "a", "blob:x/1");
  expect([v.src, v.width, v.url]).toEqual(["blob:x/1", 800, "https://shop.test/"]);
  expect(applyLive(v, ev("live_view.frame", { agentId: "b", seq: 2, metadata }), "a", "blob:x/2").src).toBe(
    "blob:x/1",
  );
  v = applyLive(
    v,
    ev("live_view.status", { agentId: "a", mode: "control", controllingUserId: "u", intervention: null }),
    "a",
  );
  expect([v.mode, v.controllingUserId]).toEqual(["control", "u"]);
  const dialog = { id: "dlg_1", type: "confirm" as const, message: "Delete the account?" };
  v = applyLive(v, ev("live_view.dialog", { agentId: "a", dialog }), "a");
  expect(v.dialog).toEqual(dialog);
  expect(applyLive(v, ev("live_view.dialog", { agentId: "b", dialog: null }), "a").dialog).toEqual(dialog);
  // A stopped stream (nobody watching) doesn't close the dialog; a closed browser does.
  expect(applyLive(v, ev("live_view.ended", { agentId: "a", reason: "stopped" }), "a").dialog).toEqual(
    dialog,
  );
  const closed = applyLive(v, ev("live_view.ended", { agentId: "a", reason: "closed" }), "a");
  expect([closed.dialog, closed.ended]).toEqual([null, true]);
  expect(applyLive(v, ev("live_view.dialog", { agentId: "a", dialog: null }), "a").dialog).toBeNull();
  expect(applyLive(v, ev("live_view.unavailable", { agentId: "a", reason: "weird" }), "a").unavailable).toBe(
    "unavailable",
  );
  expect(
    applyLive(v, ev("live_view.unavailable", { agentId: "a", reason: "offline" }), "a").unavailable,
  ).toBe("offline");
});

test("a signal for another dialog takes the one shown away until its text comes", () => {
  const dialog = { id: "dlg_1", type: "confirm" as const, message: "Delete the account?" };
  const v = applyLive(EMPTY_VIEW, ev("live_view.dialog", { agentId: "a", dialog }), "a");
  expect(
    applyLive(v, ev("live_view.dialog_waiting", { agentId: "a", dialogId: "dlg_1" }), "a").dialog,
  ).toEqual(dialog);
  expect(applyLive(v, ev("live_view.dialog_waiting", { agentId: "b", dialogId: null }), "a").dialog).toEqual(
    dialog,
  );
  for (const dialogId of ["dlg_2", null])
    expect(
      applyLive(v, ev("live_view.dialog_waiting", { agentId: "a", dialogId }), "a").dialog === null,
    ).toBe(true);
});

test("a dialog after a failed check shows: the server sends it only to whom it just checked", () => {
  const dialog = { id: "dlg_2", type: "confirm" as const, message: "Delete the account?" };
  let v = applyLive(EMPTY_VIEW, ev("live_view.unavailable", { agentId: "a", reason: "unavailable" }), "a");
  v = applyLive(v, ev("live_view.dialog", { agentId: "a", dialog }), "a");
  expect([v.dialog?.id, v.unavailable]).toEqual(["dlg_2", null]);
});
