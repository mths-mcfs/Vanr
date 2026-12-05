// Global quick-open hotkey validation and lifecycle management.
// Validates accelerators strictly (at least one modifier + one primary key) and unregisters previous
// bindings before re-binding or on shutdown so zero system shortcuts are leaked.

export const DEFAULT_QUICK_OPEN_HOTKEY = "CommandOrControl+Shift+Space";

export interface ShortcutBackend {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
}

export class HotkeyError extends Error {
  constructor(
    readonly code: "invalid_accelerator" | "not_registered",
    message: string,
  ) {
    super(message);
    this.name = "HotkeyError";
  }
}

interface ModifierDef {
  readonly canonical: string;
  readonly group: string;
}

const MODIFIERS: Readonly<Record<string, ModifierDef>> = {
  commandorcontrol: { canonical: "CommandOrControl", group: "cmdorctrl" },
  cmdorctrl: { canonical: "CommandOrControl", group: "cmdorctrl" },
  command: { canonical: "Command", group: "command" },
  cmd: { canonical: "Command", group: "command" },
  control: { canonical: "Control", group: "control" },
  ctrl: { canonical: "Control", group: "control" },
  alt: { canonical: "Alt", group: "alt" },
  option: { canonical: "Alt", group: "alt" },
  altgr: { canonical: "AltGr", group: "altgr" },
  shift: { canonical: "Shift", group: "shift" },
  super: { canonical: "Super", group: "super" },
  meta: { canonical: "Super", group: "super" },
};

const NAMED_KEYS: Readonly<Record<string, string>> = {
  space: "Space",
  tab: "Tab",
  enter: "Enter",
  return: "Return",
  escape: "Escape",
  esc: "Escape",
  backspace: "Backspace",
  delete: "Delete",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  plus: "Plus",
  minus: "Minus",
  slash: "Slash",
  backslash: "Backslash",
  comma: "Comma",
  period: "Period",
  semicolon: "Semicolon",
  quote: "Quote",
  bracketleft: "BracketLeft",
  bracketright: "BracketRight",
  backquote: "Backquote",
};

const MAX_ACCELERATOR_LENGTH = 128;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function canonicalPrimaryKey(token: string): string | null {
  if (/^[a-zA-Z0-9]$/.test(token)) return token.toUpperCase();
  const fnMatch = /^[fF]([1-9]|1[0-9]|2[0-4])$/.exec(token);
  if (fnMatch) return `F${fnMatch[1]}`;
  return NAMED_KEYS[token.toLowerCase()] ?? null;
}

/**
 * Validates and canonicalizes a desktop shortcut accelerator such as `CommandOrControl+Shift+Space`.
 * Rejects bare keys without modifiers, duplicate or conflicting modifiers, empty segments, and control chars.
 */
export function validateAccelerator(input: string): string {
  if (typeof input !== "string") {
    throw new HotkeyError("invalid_accelerator", "Shortcut accelerator must be a string");
  }
  if (hasControlChars(input)) {
    throw new HotkeyError(
      "invalid_accelerator",
      "Shortcut accelerator cannot contain whitespace or control chars",
    );
  }
  const trimmed = input.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ACCELERATOR_LENGTH) {
    throw new HotkeyError(
      "invalid_accelerator",
      `Shortcut accelerator must be 1 to ${MAX_ACCELERATOR_LENGTH} characters`,
    );
  }
  if (/\s/.test(trimmed)) {
    throw new HotkeyError(
      "invalid_accelerator",
      "Shortcut accelerator cannot contain whitespace or control chars",
    );
  }
  const parts = trimmed.split("+");
  if (parts.length < 2) {
    throw new HotkeyError(
      "invalid_accelerator",
      "Shortcut accelerator requires at least one modifier and a key",
    );
  }
  if (parts.some((part) => part.length === 0)) {
    throw new HotkeyError("invalid_accelerator", "Shortcut accelerator contains an empty token");
  }

  const modifierTokens = parts.slice(0, -1);
  const keyToken = parts[parts.length - 1] ?? "";
  const seenGroups = new Set<string>();
  const canonicalModifiers: string[] = [];

  for (const raw of modifierTokens) {
    const def = MODIFIERS[raw.toLowerCase()];
    if (!def) {
      throw new HotkeyError("invalid_accelerator", `Unknown modifier "${raw}" in shortcut accelerator`);
    }
    if (seenGroups.has(def.group)) {
      throw new HotkeyError(
        "invalid_accelerator",
        `Duplicate modifier "${def.canonical}" in shortcut accelerator`,
      );
    }
    seenGroups.add(def.group);
    canonicalModifiers.push(def.canonical);
  }

  if (seenGroups.has("cmdorctrl") && (seenGroups.has("command") || seenGroups.has("control"))) {
    throw new HotkeyError(
      "invalid_accelerator",
      "CommandOrControl cannot be combined with Command or Control",
    );
  }

  const key = canonicalPrimaryKey(keyToken);
  if (!key) {
    throw new HotkeyError("invalid_accelerator", `Invalid primary key "${keyToken}" in shortcut accelerator`);
  }

  return [...canonicalModifiers, key].join("+");
}

export class QuickOpenHotkeyManager {
  private current: { accelerator: string; handler: () => void } | null = null;
  private disposed = false;

  constructor(private readonly shortcuts: ShortcutBackend) {}

  get currentAccelerator(): string | null {
    return this.current?.accelerator ?? null;
  }

  /**
   * Registers the global quick-open accelerator.
   * Any previous binding is unregistered before registering the new one; if the OS rejects the new binding,
   * the previous binding is restored so the app does not lose or leak shortcuts.
   */
  register(accelerator: string, handler: () => void): boolean {
    if (this.disposed) return false;
    const canonical = validateAccelerator(accelerator);
    const previous = this.current;

    if (previous) {
      this.shortcuts.unregister(previous.accelerator);
      this.current = null;
    }

    const ok = this.shortcuts.register(canonical, () => {
      if (this.disposed) return;
      handler();
    });

    if (ok) {
      this.current = { accelerator: canonical, handler };
      return true;
    }

    if (previous) {
      const restored = this.shortcuts.register(previous.accelerator, () => {
        if (this.disposed) return;
        previous.handler();
      });
      if (restored) this.current = previous;
    }
    return false;
  }

  /** Changes the active accelerator while preserving the existing callback. */
  rebind(accelerator: string): boolean {
    if (!this.current) {
      throw new HotkeyError("not_registered", "Cannot rebind before a quick-open handler is registered");
    }
    return this.register(accelerator, this.current.handler);
  }

  /** Unregisters the active shortcut if one is registered. Safe to call repeatedly. */
  unregister(): void {
    if (!this.current) return;
    const active = this.current;
    this.current = null;
    this.shortcuts.unregister(active.accelerator);
  }

  /** Unregisters any active shortcut and prevents further registrations. */
  dispose(): void {
    this.disposed = true;
    this.unregister();
  }
}
