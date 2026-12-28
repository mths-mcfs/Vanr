import {
  getHotkeyManager,
  type Hotkey,
  isModifierKey,
  normalizeKeyName,
  type UseHotkeyDefinition,
  useHotkeys,
} from "@tanstack/react-hotkeys";
import { useLayoutEffect, useMemo, useRef } from "react";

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
    | "rail.conversations"
    | "route.wiki"
    | "route.files"
    | "route.assignments";
  readonly hotkeys: readonly Hotkey[];
};

export const FRAME_SHORTCUTS: readonly FrameShortcutItem[] = [
  { id: "palette", group: "general", labelKey: "palette.title", hotkeys: ["Mod+K"] },
  { id: "sidebar", group: "general", labelKey: "shortcuts.toggleSidebar", hotkeys: ["Mod+B", "Mod+\\"] },
  { id: "shortcuts", group: "general", labelKey: "shortcuts.title", hotkeys: ["?"] },
  { id: "home", group: "navigation", labelKey: "route.home", hotkeys: [["G", "H"]] },
  { id: "chat", group: "navigation", labelKey: "rail.conversations", hotkeys: [["G", "C"]] },
  { id: "wiki", group: "navigation", labelKey: "route.wiki", hotkeys: [["G", "W"]] },
  { id: "files", group: "navigation", labelKey: "route.files", hotkeys: [["G", "F"]] },
  { id: "assignments", group: "navigation", labelKey: "route.assignments", hotkeys: [["G", "A"]] },
];

function nextComposedParent(node: Node): Node | null {
  if ("assignedSlot" in node) {
    const slot = (node as Element | Text).assignedSlot;
    if (slot !== null && slot !== undefined) return slot;
  }
  if (typeof ShadowRoot !== "undefined" && node instanceof ShadowRoot) return node.host;
  return node.parentNode;
}

function someComposedAncestor(node: EventTarget | null, test: (element: Element) => boolean): boolean {
  let current: Node | null = typeof Node !== "undefined" && node instanceof Node ? node : null;
  const seen = new Set<Node>();
  while (current !== null && !seen.has(current)) {
    seen.add(current);
    if (current instanceof Element && test(current)) return true;
    current = nextComposedParent(current);
  }
  return false;
}

export function isTextSurface(node: EventTarget | null): boolean {
  return someComposedAncestor(
    node,
    (element) =>
      (element instanceof HTMLElement && element.isContentEditable) || element.matches(TEXT_SURFACE_SELECTOR),
  );
}

export function isOverlaySurface(node: EventTarget | null): boolean {
  return someComposedAncestor(node, (element) => {
    if (element.matches(OPEN_OVERLAY_SELECTOR)) return true;
    try {
      return element.matches("dialog:modal");
    } catch {
      return false;
    }
  });
}

function getDeepActiveElement(doc: Document): Element | null {
  let active = doc.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

export function hasOpenOverlay(doc: Document): boolean {
  return doc.querySelector(OPEN_OVERLAY_SELECTOR) !== null;
}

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
      // Clear stale chord prefix if prior keydown was stopped before window bubble.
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
        // Defer past full bubble chain via macrotask; microtasks run between document and window listeners.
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
