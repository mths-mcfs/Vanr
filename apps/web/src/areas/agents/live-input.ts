// The live view's pure parts: what a watcher sees (`applyLive` folds the server's live view events into
// it) and what the person in control sends (mouse, touch, keys and paste become the runner's input events).
import type { AnyRealtimeEvent } from "@vanr/client";

export interface LiveDialog {
  /** The answer goes with the id: the runner answers only the dialog the person saw. */
  id: string;
  type: "alert" | "confirm" | "prompt" | "beforeunload";
  message: string;
  defaultPrompt?: string;
}

export type Unavailable = "forbidden" | "no_environment" | "offline" | "unavailable";

export interface LiveView {
  /** The frame on screen, as an object URL the component owns. */
  src: string | null;
  width: number;
  height: number;
  url: string | null;
  mode: "watch" | "control";
  controllingUserId: string | null;
  unavailable: Unavailable | null;
  ended: boolean;
  dialog: LiveDialog | null;
}

export const EMPTY_VIEW: LiveView = {
  src: null,
  width: 1280,
  height: 800,
  url: null,
  mode: "watch",
  controllingUserId: null,
  unavailable: null,
  ended: false,
  dialog: null,
};

const UNAVAILABLE = new Set<string>(["forbidden", "no_environment", "offline", "unavailable"]);

/**
 * The view after one of the server's live view events. Another agent's event changes nothing; a frame
 * arrives with `src` already made from its bytes. A stopped stream (nobody watched) keeps the dialog; a
 * closed browser takes it along.
 */
export function applyLive(view: LiveView, event: AnyRealtimeEvent, agentId: string, src?: string): LiveView {
  switch (event.type) {
    case "live_view.frame": {
      const p = event.payload;
      if (p.agentId !== agentId || src === undefined) return view;
      return {
        ...view,
        src,
        width: p.metadata.deviceWidth,
        height: p.metadata.deviceHeight,
        url: p.metadata.url ?? view.url,
        unavailable: null,
        ended: false,
      };
    }
    case "live_view.status": {
      const p = event.payload;
      if (p.agentId !== agentId) return view;
      return { ...view, mode: p.mode, controllingUserId: p.controllingUserId, unavailable: null };
    }
    case "live_view.unavailable": {
      const p = event.payload;
      if (p.agentId !== agentId) return view;
      const reason = p.reason ?? "unavailable";
      return { ...view, unavailable: UNAVAILABLE.has(reason) ? (reason as Unavailable) : "unavailable" };
    }
    case "live_view.dialog_waiting": {
      // The screen asks for the text; the dialog shown until then is no longer the one waiting.
      const p = event.payload;
      if (p.agentId !== agentId || p.dialogId === view.dialog?.id) return view;
      return { ...view, dialog: null };
    }
    case "live_view.dialog": {
      const p = event.payload;
      if (p.agentId !== agentId) return view;
      // The server sends a dialog only to whom it just checked: the view is live again.
      return { ...view, dialog: p.dialog, unavailable: null };
    }
    case "live_view.ended": {
      const p = event.payload;
      if (p.agentId !== agentId) return view;
      return { ...view, ended: true, dialog: p.reason === "stopped" ? view.dialog : null };
    }
    default:
      return view;
  }
}

const SPECIAL_KEYS = new Set([
  "Enter",
  "Tab",
  "Escape",
  "Backspace",
  "Delete",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

type Mods = { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean };

/** Alt=1, Ctrl=2, Meta/Cmd=4, Shift=8, as in CDP. The runner turns Cmd into Ctrl off a Mac. */
export function modifiersOf(e: Mods): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

/**
 * What a key becomes in the agent's browser, or `null` when it stays with the watcher's screen. A letter
 * without Ctrl/Cmd is text; with Ctrl/Cmd it is a shortcut (Ctrl+A, Cmd+Z), except paste, which goes
 * through the `paste` event with the watcher's clipboard text. AltGr on Windows arrives as Ctrl+Alt and
 * writes its character.
 */
export function keyEvents(e: Mods & { key: string; code: string }): Record<string, unknown>[] | null {
  const shortcut = (e.ctrlKey || e.metaKey) && !(e.ctrlKey && e.altKey);
  if (e.key.length === 1 && !shortcut) return [{ type: "text", text: e.key }];
  if (shortcut && e.key.toLowerCase() === "v") return null;
  if (e.key.length !== 1 && !SPECIAL_KEYS.has(e.key)) return null;
  const mods = modifiersOf(e);
  const base = { type: "key", key: e.key, code: e.code, ...(mods ? { modifiers: mods } : {}) };
  return [
    { ...base, action: "down" },
    { ...base, action: "up" },
  ];
}

/** Pasted text in pieces that fit the input (2000 per event, at most 50 pieces). */
export function pasteEvents(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < text.length && out.length < 50; ) {
    let end = Math.min(i + 2000, text.length);
    // An emoji is two UTF-16 units: the cut never falls between them.
    if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end -= 1;
    out.push({ type: "text", text: text.slice(i, end) });
    i = end;
  }
  return out;
}

/**
 * The point on the agent's page under a pointer on the shown frame. The frame is drawn whole and centered in
 * its box (`object-fit: contain`), so a box of another shape has empty bands that are not the page.
 */
export function pagePoint(
  e: { clientX: number; clientY: number },
  rect: { left: number; top: number; width: number; height: number } | undefined,
  view: Pick<LiveView, "width" | "height">,
): { x: number; y: number } {
  if (!rect || rect.width === 0 || rect.height === 0 || view.width === 0 || view.height === 0)
    return { x: 0, y: 0 };
  const scale = Math.min(rect.width / view.width, rect.height / view.height);
  const left = rect.left + (rect.width - view.width * scale) / 2;
  const top = rect.top + (rect.height - view.height * scale) / 2;
  const clamp = (v: number, max: number) => Math.min(max, Math.max(0, Math.round(v)));
  return {
    x: clamp((e.clientX - left) / scale, view.width),
    y: clamp((e.clientY - top) / scale, view.height),
  };
}
