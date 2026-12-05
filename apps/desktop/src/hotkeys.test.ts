import { describe, expect, test } from "bun:test";
import { createHeadlessDesktopRuntime } from "./electrobun-adapter.ts";
import {
  DEFAULT_QUICK_OPEN_HOTKEY,
  HotkeyError,
  QuickOpenHotkeyManager,
  type ShortcutBackend,
  validateAccelerator,
} from "./hotkeys.ts";

describe("global quick-open hotkeys", () => {
  test("validates and canonicalizes valid accelerators", () => {
    expect(validateAccelerator(DEFAULT_QUICK_OPEN_HOTKEY)).toBe("CommandOrControl+Shift+Space");
    expect(validateAccelerator("cmdorctrl+shift+space")).toBe("CommandOrControl+Shift+Space");
    expect(validateAccelerator("ctrl+alt+k")).toBe("Control+Alt+K");
    expect(validateAccelerator("Option+F12")).toBe("Alt+F12");
    expect(validateAccelerator("Super+Shift+Slash")).toBe("Super+Shift+Slash");
  });

  test("rejects bare keys, duplicate/conflicting modifiers, and malformed strings", () => {
    const invalid = [
      "",
      "   ",
      "Space",
      "K",
      "CommandOrControl",
      "CommandOrControl+Shift",
      "Shift+Shift+K",
      "Ctrl+Control+K",
      "CommandOrControl+Control+K",
      "CommandOrControl+Command+K",
      "Ctrl++K",
      "+K",
      "Ctrl+",
      "Ctrl+Space\n",
      "Ctrl + K",
      "UnknownMod+K",
      "Ctrl+InvalidKey",
      "Ctrl+F25",
    ];
    for (const acc of invalid) {
      expect(() => validateAccelerator(acc)).toThrow(HotkeyError);
    }
  });

  test("unregisters previous binding before rebinding and cleans up on dispose", () => {
    const events: string[] = [];
    const active = new Map<string, () => void>();
    const backend: ShortcutBackend = {
      register(acc, cb) {
        events.push(`register:${acc}`);
        active.set(acc, cb);
        return true;
      },
      unregister(acc) {
        events.push(`unregister:${acc}`);
        active.delete(acc);
      },
    };

    const mgr = new QuickOpenHotkeyManager(backend);
    let hits = 0;

    expect(mgr.register("cmdorctrl+shift+space", () => hits++)).toBe(true);
    expect(mgr.currentAccelerator).toBe("CommandOrControl+Shift+Space");
    active.get("CommandOrControl+Shift+Space")?.();
    expect(hits).toBe(1);

    expect(mgr.rebind("ctrl+alt+p")).toBe(true);
    expect(mgr.currentAccelerator).toBe("Control+Alt+P");
    expect(events).toEqual([
      "register:CommandOrControl+Shift+Space",
      "unregister:CommandOrControl+Shift+Space",
      "register:Control+Alt+P",
    ]);
    expect(active.has("CommandOrControl+Shift+Space")).toBe(false);
    expect(active.has("Control+Alt+P")).toBe(true);

    active.get("Control+Alt+P")?.();
    expect(hits).toBe(2);

    mgr.dispose();
    expect(mgr.currentAccelerator).toBeNull();
    expect(active.size).toBe(0);
    // Dispose is idempotent and blocks future registrations.
    mgr.dispose();
    expect(mgr.register("Control+K", () => hits++)).toBe(false);
  });

  test("rolls back to previous binding if OS rejects new shortcut registration", () => {
    const runtime = createHeadlessDesktopRuntime();
    const mgr = new QuickOpenHotkeyManager(runtime.shortcuts);
    let hits = 0;

    expect(mgr.register(DEFAULT_QUICK_OPEN_HOTKEY, () => hits++)).toBe(true);
    runtime.rejectShortcutRegistration = true;

    expect(mgr.rebind("Control+Alt+O")).toBe(false);
    // Reject flag was true during rollback too; now allow rollback on a targeted reject backend:
    mgr.dispose();

    const active = new Set<string>();
    const selectiveBackend: ShortcutBackend = {
      register(acc) {
        if (acc === "Control+Alt+O") return false;
        active.add(acc);
        return true;
      },
      unregister(acc) {
        active.delete(acc);
      },
    };
    const mgr2 = new QuickOpenHotkeyManager(selectiveBackend);
    expect(mgr2.register(DEFAULT_QUICK_OPEN_HOTKEY, () => {})).toBe(true);
    expect(mgr2.rebind("Control+Alt+O")).toBe(false);
    expect(mgr2.currentAccelerator).toBe(DEFAULT_QUICK_OPEN_HOTKEY);
    expect([...active]).toEqual([DEFAULT_QUICK_OPEN_HOTKEY]);
    mgr2.dispose();
    expect(active.size).toBe(0);
  });
});
