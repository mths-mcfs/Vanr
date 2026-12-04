// Workspace-wide keyboard shortcuts on @tanstack/react-hotkeys, gated before sequence matching so
// typing in inputs, rich-text editors, terminals or open overlays is never swallowed.
import {
  getHotkeyManager,
  type Hotkey,
  isModifierKey,
  normalizeKeyName,
  type UseHotkeyDefinition,
  useHotkeys,
} from "@tanstack/react-hotkeys";
import { useLayoutEffect, useMemo, useRef } from "react";

/** Elements where typing or editor shortcuts own the keyboard. */
export const TEXT_SURFACE_SELECTOR = [
  "input",
  "textarea",
  "select",
  '[contenteditable]:not([contenteditable="false"])',
  '[role="textbox"]',
  '[role="searchbox"]',
  '[role="combobox"]',
  ".cm-editor",
  ".milkdown",
  ".xterm",
].join(", ");

/** Open modals, dialogs, drawers and menus that suspend frame navigation chords. */
export const OPEN_OVERLAY_SELECTOR = [
  '[role="dialog"]:not([hidden]):not([data-state="closed"])',
  '[role="alertdialog"]:not([hidden]):not([data-state="closed"])',
  '[role="menu"]:not([hidden]):not([data-state="closed"])',
  "dialog[open]",
  '[aria-modal="true"]:not([hidden]):not([data-state="closed"])',
].join(", ");

export type ShortcutGroup = "general" | "navigation";

export type FrameShortcutItem = {
  readonly id: string;
  readonly group: ShortcutGroup;
  readonly labelKey:
    | "palette.title"
    | "shortcuts.toggleSidebar"
    | "shortcuts.title"
    | "route.home"
    | "rail.chat"
    | "route.wiki"
    | "route.files"
    | "route.assignments";
  readonly hotkeys: readonly Hotkey[];
};

/** Single source of truth for the frame shortcuts shown in ShortcutsDialog. */
export const FRAME_SHORTCUTS: readonly FrameShortcutItem[] = [
  { id: "palette", group: "general", labelKey: "palette.title", hotkeys: ["Mod+K"] },
  { id: "sidebar", group: "general", labelKey: "shortcuts.toggleSidebar", hotkeys: ["Mod+B", "Mod+\\"] },
  { id: "shortcuts", group: "general", labelKey: "shortcuts.title", hotkeys: ["?"] },
  { id: "home", group: "navigation", labelKey: "route.home", hotkeys: [["G", "H"]] },
  { id: "chat", group: "navigation", labelKey: "rail.chat", hotkeys: [["G", "C"]] },
  { id: "wiki", group: "navigation", labelKey: "route.wiki", hotkeys: [["G", "W"]] },
  { id: "files", group: "navigation", labelKey: "route.files", hotkeys: [["G", "F"]] },
  { id: "assignments", group: "navigation", labelKey: "route.assignments", hotkeys: [["G", "A"]] },
];

/** Whether a node or any of its ancestors (across shadow roots) is a text/editor/terminal surface. */
export function isTextSurface(node: EventTarget | null): boolean {
  let current: EventTarget | null = node;
  while (current !== null) {
    if (current instanceof Element) {
      if (
        (current instanceof HTMLElement && current.isContentEditable) ||
        current.closest(TEXT_SURFACE_SELECTOR) !== null
      ) {
        return true;
      }
      const root = current.getRootNode();
      current = typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot ? root.host : null;
      continue;
    }
    if (typeof Node !== "undefined" && current instanceof Node) {
      current = current.parentElement;
      continue;
    }
    return false;
  }
  return false;
}

/** Whether a modal dialog, drawer, alertdialog or menu is currently open in the document. */
export function hasOpenOverlay(doc: Document): boolean {
  return doc.querySelector(OPEN_OVERLAY_SELECTOR) !== null;
}

/**
 * Pre-dispatch gate for guarded frame shortcuts (chords, `?`, sidebar toggle).
 * Returns true whenever the event or focus belongs to a text surface, rich editor, terminal, open
 * overlay, IME composition, key repeat or an already-handled (`defaultPrevented`) event.
 */
export function shouldBlockFrameShortcut(event: KeyboardEvent | null, doc: Document = document): boolean {
  if (event !== null) {
    if (event.defaultPrevented || event.isComposing || event.repeat) return true;
    if (isTextSurface(event.target)) return true;
    if (
      typeof event.composedPath === "function" &&
      event.composedPath().some((node) => isTextSurface(node))
    ) {
      return true;
    }
  }
  if (isTextSurface(doc.activeElement)) return true;
  if (hasOpenOverlay(doc)) return true;
  return false;
}

export type FrameHotkeyActions = {
  togglePalette: () => void;
  toggleList: () => void;
  openShortcuts: () => void;
  goHome: () => void;
  goChat: () => void;
  goWiki: () => void;
  goFiles: () => void;
  goWork: () => void;
};

/**
 * Registers all workspace-frame shortcuts through one centralized @tanstack/react-hotkeys call.
 * Guarded shortcuts evaluate `shouldBlockFrameShortcut` before sequence/chord matching runs so the
 * first key of a sequence (`g`) is never swallowed inside editors, inputs, terminals or modals.
 */
export function useFrameHotkeys(actions: FrameHotkeyActions): void {
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const activeKeydown = useRef<KeyboardEvent | null>(null);

  useLayoutEffect(() => {
    const onCapture = (event: KeyboardEvent) => {
      activeKeydown.current = event;
      if (!isModifierKey(normalizeKeyName(event.key)) && shouldBlockFrameShortcut(event, document)) {
        getHotkeyManager().resetSequenceProgress();
      }
    };
    const onBubble = (event: KeyboardEvent) => {
      if (activeKeydown.current === event) activeKeydown.current = null;
    };
    window.addEventListener("keydown", onCapture, true);
    document.addEventListener("keydown", onCapture, true);
    window.addEventListener("keydown", onBubble, false);
    return () => {
      window.removeEventListener("keydown", onCapture, true);
      document.removeEventListener("keydown", onCapture, true);
      window.removeEventListener("keydown", onBubble, false);
      activeKeydown.current = null;
    };
  }, []);

  const hotkeys = useMemo<readonly UseHotkeyDefinition[]>(() => {
    const currentEvent = () => {
      const event = activeKeydown.current;
      return event !== null && event.eventPhase !== 0 ? event : null;
    };
    const guardedEnabled = () => !shouldBlockFrameShortcut(currentEvent(), document);
    const paletteEnabled = () => {
      const event = currentEvent();
      return event === null || (!event.defaultPrevented && !event.isComposing && !event.repeat);
    };
    const guardedOptions = {
      enabled: guardedEnabled,
      ignoreInputs: true,
      ignoreDefaultPrevented: true,
      preventDefault: true,
      stopPropagation: false,
    } as const;

    return [
      {
        hotkey: "Mod+K",
        callback: () => actionsRef.current.togglePalette(),
        options: {
          enabled: paletteEnabled,
          ignoreInputs: false,
          ignoreDefaultPrevented: true,
          preventDefault: true,
          stopPropagation: false,
        },
      },
      {
        hotkey: "Mod+B",
        callback: () => actionsRef.current.toggleList(),
        options: guardedOptions,
      },
      {
        hotkey: "Mod+\\",
        callback: () => actionsRef.current.toggleList(),
        options: guardedOptions,
      },
      {
        hotkey: "?",
        callback: () => actionsRef.current.openShortcuts(),
        options: guardedOptions,
      },
      {
        hotkey: ["G", "H"],
        callback: () => actionsRef.current.goHome(),
        options: guardedOptions,
      },
      {
        hotkey: ["G", "C"],
        callback: () => actionsRef.current.goChat(),
        options: guardedOptions,
      },
      {
        hotkey: ["G", "W"],
        callback: () => actionsRef.current.goWiki(),
        options: guardedOptions,
      },
      {
        hotkey: ["G", "F"],
        callback: () => actionsRef.current.goFiles(),
        options: guardedOptions,
      },
      {
        hotkey: ["G", "A"],
        callback: () => actionsRef.current.goWork(),
        options: guardedOptions,
      },
    ];
  }, []);

  useHotkeys(hotkeys);
}
