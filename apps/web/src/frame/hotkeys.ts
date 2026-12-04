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

/** Whether a node or any of its ancestors (across shadow roots) is an open modal/dialog/menu overlay. */
export function isOverlaySurface(node: EventTarget | null): boolean {
  let current: EventTarget | null = node;
  while (current !== null) {
    if (current instanceof Element) {
      if (current.closest(OPEN_OVERLAY_SELECTOR) !== null) return true;
      try {
        if (current.closest("dialog:modal") !== null) return true;
      } catch {
        // Environments without :modal pseudo-class support fall back to OPEN_OVERLAY_SELECTOR.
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

/** Resolves the deepest focused element across nested open shadow roots. */
function getDeepActiveElement(doc: Document): Element | null {
  let active = doc.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

/** Whether a modal dialog, drawer, alertdialog or menu is currently open in the document. */
export function hasOpenOverlay(doc: Document): boolean {
  return doc.querySelector(OPEN_OVERLAY_SELECTOR) !== null;
}

/**
 * Pre-dispatch gate for guarded frame shortcuts (chords, `?`, sidebar toggle).
 * Returns true whenever the event or focus belongs to a text surface, rich editor, terminal, open
 * overlay (including inside shadow DOM), IME composition, key repeat or an already-handled
 * (`defaultPrevented`) event.
 */
export function shouldBlockFrameShortcut(event: KeyboardEvent | null, doc: Document = document): boolean {
  if (event !== null) {
    if (event.defaultPrevented || event.isComposing || event.repeat) return true;
    if (isTextSurface(event.target) || isOverlaySurface(event.target)) return true;
    if (
      typeof event.composedPath === "function" &&
      event.composedPath().some((node) => isTextSurface(node) || isOverlaySurface(node))
    ) {
      return true;
    }
  }
  const active = getDeepActiveElement(doc);
  if (isTextSurface(active) || isOverlaySurface(active)) return true;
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
  const pendingBubbleKeydown = useRef<KeyboardEvent | null>(null);
  const lastResetEvent = useRef<KeyboardEvent | null>(null);
  const mounted = useRef(true);
  const pendingShortcutsTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useLayoutEffect(() => {
    mounted.current = true;
    const resetOnce = (event: KeyboardEvent) => {
      if (lastResetEvent.current === event) return;
      lastResetEvent.current = event;
      getHotkeyManager().resetSequenceProgress();
    };
    const onCapture = (event: KeyboardEvent) => {
      activeKeydown.current = event;
      if (isModifierKey(normalizeKeyName(event.key))) return;
      // If the prior non-modifier bubbling keydown never reached window bubble (stopPropagation),
      // clear any pending chord prefix before the matcher sees this key.
      const prev = pendingBubbleKeydown.current;
      if (prev !== null && prev !== event) {
        pendingBubbleKeydown.current = null;
        resetOnce(prev);
      }
      if (event.bubbles) pendingBubbleKeydown.current = event;
      if (shouldBlockFrameShortcut(event, document)) resetOnce(event);
    };
    const onBubble = (event: KeyboardEvent) => {
      if (activeKeydown.current === event) activeKeydown.current = null;
      if (pendingBubbleKeydown.current === event) pendingBubbleKeydown.current = null;
    };
    window.addEventListener("keydown", onCapture, true);
    document.addEventListener("keydown", onCapture, true);
    window.addEventListener("keydown", onBubble, false);
    return () => {
      mounted.current = false;
      if (pendingShortcutsTimer.current !== null) {
        clearTimeout(pendingShortcutsTimer.current);
        pendingShortcutsTimer.current = null;
      }
      window.removeEventListener("keydown", onCapture, true);
      document.removeEventListener("keydown", onCapture, true);
      window.removeEventListener("keydown", onBubble, false);
      activeKeydown.current = null;
      pendingBubbleKeydown.current = null;
      lastResetEvent.current = null;
    };
  }, []);

  const hotkeys = useMemo<readonly UseHotkeyDefinition[]>(() => {
    const currentEvent = () => {
      const event = activeKeydown.current;
      return event !== null && event.eventPhase !== 0 ? event : null;
    };
    const guardedEnabled = () => {
      const event = currentEvent();
      if (event?.defaultPrevented && !isModifierKey(normalizeKeyName(event.key))) {
        if (lastResetEvent.current !== event) {
          lastResetEvent.current = event;
          getHotkeyManager().resetSequenceProgress();
        }
        return false;
      }
      return !shouldBlockFrameShortcut(event, document);
    };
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
        // Defer past the full DOM bubble chain (including window listeners like Issues board's `?`)
        // using a macrotask; microtasks drain between document and window listeners in browsers.
        hotkey: "?",
        callback: (event) => {
          if (pendingShortcutsTimer.current !== null) clearTimeout(pendingShortcutsTimer.current);
          pendingShortcutsTimer.current = setTimeout(() => {
            pendingShortcutsTimer.current = null;
            if (!mounted.current || event.defaultPrevented || shouldBlockFrameShortcut(event, document)) {
              return;
            }
            actionsRef.current.openShortcuts();
          }, 0);
        },
        options: {
          ...guardedOptions,
          preventDefault: false,
        },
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
