import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useEffect } from "react";
import { renderToString } from "react-dom/server";

// Radix caches DOM presence at module load time, so load it in an isolated process after registering DOM.
if (process.env.VANR_GLASS_DOM_TEST !== "1") {
  test("Liquid Glass components SSR, hydration, fallback, and scroll separation", async () => {
    const child = Bun.spawn([process.execPath, "test", import.meta.path], {
      env: { ...process.env, VANR_GLASS_DOM_TEST: "1" },
      stdout: "ignore",
      stderr: "pipe",
    });
    const output = await new Response(child.stderr).text();
    expect(await child.exited, output).toBe(0);
  }, 15000);
} else {
  GlobalRegistrator.register({ url: "http://localhost" });
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const originalMatchMedia = window.matchMedia;

  const { createRoot, hydrateRoot } = await import("react-dom/client");
  const {
    Button,
    Checkbox,
    ConfirmDialog,
    ContextMenu,
    ContextMenuContent,
    ContextMenuItem,
    ContextMenuTrigger,
    Dialog,
    DialogContent,
    DialogTrigger,
    Drawer,
    DrawerContent,
    DrawerTrigger,
    Field,
    FloatingPanel,
    Menu,
    MenuContent,
    MenuItem,
    MenuRadioGroup,
    MenuRadioItem,
    MenuTrigger,
    Popover,
    PopoverContent,
    PopoverTrigger,
    Select,
    SelectItem,
    Switch,
    Tabs,
    TabsContent,
    TabsList,
    TabsTrigger,
    ToastProvider,
    useToast,
  } = await import("../src/index.ts");
  const { themeOf } = await import("../src/liquid-glass/controls/runtime.ts");
  const { cssColorToRgb, resolveCssColor } = await import("../src/liquid-glass/controls/tokens.ts");

  const SRC = join(import.meta.dir, "..", "src");

  let logged: string[] = [];
  const originalConsole = { error: console.error, warn: console.warn };

  beforeEach(() => {
    logged = [];
    console.error = (...args: unknown[]) => logged.push(args.map(String).join(" "));
    console.warn = (...args: unknown[]) => logged.push(args.map(String).join(" "));
    window.matchMedia = originalMatchMedia;
    document.documentElement.removeAttribute("data-glass");
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-accent");
    document.documentElement.removeAttribute("data-motion");
    document.documentElement.className = "";
    document.documentElement.style.cssText = "";
    document.body.innerHTML = "";
    document.head.innerHTML = "";
  });

  afterEach(() => {
    console.error = originalConsole.error;
    console.warn = originalConsole.warn;
    window.matchMedia = originalMatchMedia;
    document.documentElement.removeAttribute("data-glass");
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-accent");
    document.documentElement.removeAttribute("data-motion");
    document.documentElement.className = "";
    document.documentElement.style.cssText = "";
  });

  afterAll(async () => {
    window.matchMedia = originalMatchMedia;
    await GlobalRegistrator.unregister();
  });

  function CompositeTree() {
    return (
      <ToastProvider label="Notifications" closeLabel="Dismiss">
        <div>
          <Button variant="primary">Primary</Button>
          <Button variant="secondary">Secondary</Button>
          <Button variant="quiet">Quiet</Button>
          <Button variant="danger">Danger</Button>
          <Button variant="ghost">Ghost</Button>
          <Button variant="primary" disabled>
            Disabled
          </Button>
          <Button variant="secondary" loading>
            Loading
          </Button>

          <Tabs defaultValue="first">
            <TabsList aria-label="Sections">
              <TabsTrigger value="first">First</TabsTrigger>
              <TabsTrigger value="second">Second</TabsTrigger>
            </TabsList>
            <TabsContent value="first">First body</TabsContent>
            <TabsContent value="second">Second body</TabsContent>
          </Tabs>

          <Field label="Preferences">
            <Checkbox label="Notify" defaultChecked />
          </Field>
          <Checkbox label="Mixed" checked="indeterminate" />
          <Checkbox label="Locked" disabled />
          <Switch label="Auto approve" defaultChecked />
          <Switch label="Disabled switch" disabled />

          <Select aria-label="Model" defaultValue="a">
            <SelectItem value="a">Model A</SelectItem>
            <SelectItem value="b">Model B</SelectItem>
          </Select>

          <FloatingPanel label="Details" onClose={() => undefined}>
            <p>Panel content</p>
          </FloatingPanel>
        </div>
      </ToastProvider>
    );
  }

  describe("Liquid Glass UI components SSR and hydration", () => {
    test("renderToString emits glass hosts on interactive controls and overlays with zero warnings", () => {
      const html = renderToString(
        <>
          <CompositeTree />
          <Dialog>
            <DialogTrigger asChild>
              <Button>Open</Button>
            </DialogTrigger>
            <DialogContent title="Rename" closeLabel="Close">
              Body
            </DialogContent>
          </Dialog>
          <ConfirmDialog
            trigger={<Button variant="danger">Delete</Button>}
            title="Delete?"
            description="Cannot be undone."
            confirmLabel="Delete"
            cancelLabel="Cancel"
            onConfirm={() => undefined}
          />
          <Popover>
            <PopoverTrigger asChild>
              <Button>Options</Button>
            </PopoverTrigger>
            <PopoverContent aria-label="Options">Settings</PopoverContent>
          </Popover>
          <Menu>
            <MenuTrigger asChild>
              <Button>Menu</Button>
            </MenuTrigger>
            <MenuContent>
              <MenuItem>Rename</MenuItem>
              <MenuRadioGroup value="light">
                <MenuRadioItem value="light">Light</MenuRadioItem>
              </MenuRadioGroup>
            </MenuContent>
          </Menu>
          <ContextMenu>
            <ContextMenuTrigger>Target</ContextMenuTrigger>
            <ContextMenuContent>
              <ContextMenuItem>Copy</ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
          <Drawer>
            <DrawerTrigger asChild>
              <Button>Edge</Button>
            </DrawerTrigger>
            <DrawerContent title="Edge" variant="edge">
              Nav
            </DrawerContent>
          </Drawer>
          <Drawer>
            <DrawerTrigger asChild>
              <Button>Float</Button>
            </DrawerTrigger>
            <DrawerContent title="Float" variant="floating">
              Details
            </DrawerContent>
          </Drawer>
        </>,
      );

      expect(logged).toEqual([]);
      expect(html).toContain('data-glass-host="" class="vr-button vr-button--primary');
      expect(html).toContain('data-glass-host="" class="vr-button vr-button--secondary');
      expect(html).toContain('data-glass-host="" class="vr-button vr-button--quiet');
      expect(html).toContain('data-glass-host="" class="vr-button vr-button--danger');
      expect(html).not.toContain('data-glass-host="" class="vr-button vr-button--ghost');
      expect(html).toContain('data-glass-host="" class="vr-tabs__list"');
      expect(html).toContain('data-glass-highlight=""');
      expect(html).toContain('data-glass-host="" class="vr-switch"');
      expect(html).toContain('data-glass-host="" class="vr-checkbox"');
      expect(html).toContain('class="vr-drawer__scroll"');
    });

    test("hydrateRoot hydrates glass-enabled controls without warnings or recoverable errors", async () => {
      const tree = <CompositeTree />;
      const html = renderToString(tree);
      const container = document.createElement("div");
      container.innerHTML = html;
      document.body.append(container);

      const recoverable: unknown[] = [];
      let root: ReturnType<typeof hydrateRoot> | null = null;
      try {
        await act(async () => {
          root = hydrateRoot(container, tree, {
            onRecoverableError: (error) => recoverable.push(error),
          });
        });

        expect(recoverable).toEqual([]);
        expect(logged).toEqual([]);
      } finally {
        await act(async () => {
          root?.unmount();
        });
        container.remove();
      }
    });
  });

  describe("Liquid Glass fallback without WebGL2 and data-glass=off", () => {
    test("controls and overlays fall back silently without WebGL2 and preserve interactions", async () => {
      function ToastTrigger() {
        const toast = useToast();
        useEffect(() => {
          toast.push({ tone: "success", title: "Saved", description: "Updated preferences." });
        }, [toast]);
        return null;
      }

      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);

      try {
        await act(async () => {
          root.render(
            <ToastProvider label="Notifications" closeLabel="Dismiss">
              <ToastTrigger />
              <CompositeTree />
              <Dialog open modal={false}>
                <DialogContent title="Dialog" closeLabel="Close">
                  <p>Dialog body</p>
                </DialogContent>
              </Dialog>
              <Popover open modal={false}>
                <PopoverTrigger asChild>
                  <Button>Popover</Button>
                </PopoverTrigger>
                <PopoverContent aria-label="Popover">
                  <p>Popover body</p>
                </PopoverContent>
              </Popover>
              <Menu open modal={false}>
                <MenuTrigger asChild>
                  <Button>Menu</Button>
                </MenuTrigger>
                <MenuContent>
                  <MenuItem>Rename</MenuItem>
                  <MenuRadioGroup value="a">
                    <MenuRadioItem value="a">Option A</MenuRadioItem>
                  </MenuRadioGroup>
                </MenuContent>
              </Menu>
              <Select open aria-label="Select" defaultValue="one">
                <SelectItem value="one">One</SelectItem>
                <SelectItem value="two">Two</SelectItem>
              </Select>
              <Drawer open modal={false}>
                <DrawerContent title="Edge drawer" variant="edge">
                  <p>Edge</p>
                </DrawerContent>
              </Drawer>
              <Drawer open modal={false}>
                <DrawerContent title="Floating drawer" variant="floating">
                  <p>Floating</p>
                </DrawerContent>
              </Drawer>
            </ToastProvider>,
          );
        });

        // Zero warnings (no console.warn from useGlassCanvas or runtime).
        expect(logged).toEqual([]);
        // Without WebGL2, no host is marked ready.
        expect(document.querySelectorAll("[data-glass-ready]").length).toBe(0);

        // Toast root is a glass host; the viewport is not.
        const toastRoot = document.querySelector(".vr-toast");
        const toastViewport = document.querySelector(".vr-toast__viewport");
        expect(toastRoot?.hasAttribute("data-glass-host")).toBe(true);
        expect(toastViewport?.hasAttribute("data-glass-host")).toBe(false);

        // Dialog is a glass host with inner .vr-dialog__body.
        const dialog = document.querySelector(".vr-dialog");
        expect(dialog?.hasAttribute("data-glass-host")).toBe(true);
        expect(dialog?.querySelector(".vr-dialog__body")).not.toBeNull();

        // Floating drawer and FloatingPanel are glass hosts with inner scroll; edge drawer is flat.
        const drawers = [...document.querySelectorAll(".vr-drawer")];
        const edgeDrawer = drawers.find((el) => !el.classList.contains("vr-drawer--floating"));
        const floatingDrawers = drawers.filter((el) => el.classList.contains("vr-drawer--floating"));
        expect(edgeDrawer).toBeDefined();
        expect(edgeDrawer?.hasAttribute("data-glass-host")).toBe(false);
        expect(floatingDrawers.length).toBeGreaterThanOrEqual(2);
        for (const drawer of floatingDrawers) {
          expect(drawer.hasAttribute("data-glass-host")).toBe(true);
          expect(drawer.querySelector(".vr-drawer__scroll")).not.toBeNull();
        }

        // Menu and Select items carry data-glass-item.
        expect(document.querySelectorAll('[role="menuitem"][data-glass-item]').length).toBeGreaterThan(0);
        expect(document.querySelectorAll('[role="menuitemradio"][data-glass-item]').length).toBeGreaterThan(
          0,
        );
        expect(document.querySelectorAll('[role="option"][data-glass-item]').length).toBeGreaterThan(0);

        // Popover and Menu place content inside .vr-popover__scroll.
        expect(document.querySelector(".vr-popover--panel > .vr-popover__scroll")).not.toBeNull();
        expect(document.querySelector(".vr-menu > .vr-popover__scroll")).not.toBeNull();

        // Uncontrolled Switch and Tabs still work interactively.
        const sw = container.querySelector<HTMLButtonElement>('[role="switch"]:not(:disabled)');
        expect(sw?.getAttribute("aria-checked")).toBe("true");
        await act(async () => {
          sw?.click();
        });
        expect(sw?.getAttribute("aria-checked")).toBe("false");

        const tabs = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
        expect(tabs[0]?.querySelector("[data-glass-highlight]")).not.toBeNull();
        expect(tabs[1]?.querySelector("[data-glass-highlight]")).toBeNull();
        await act(async () => {
          tabs[1]?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
          tabs[1]?.click();
        });
        expect(tabs[1]?.querySelector("[data-glass-highlight]")).not.toBeNull();
        expect(tabs[0]?.querySelector("[data-glass-highlight]")).toBeNull();
      } finally {
        await act(async () => {
          root.unmount();
        });
        container.remove();
      }
    });

    test('data-glass="off" skips WebGL2 initialization across controls and overlays', async () => {
      const originalGetContext = HTMLCanvasElement.prototype.getContext;
      const requested: string[] = [];
      HTMLCanvasElement.prototype.getContext = function spy(
        this: HTMLCanvasElement,
        type: string,
        ...rest: unknown[]
      ) {
        requested.push(type);
        return originalGetContext.apply(this, [type, ...rest] as Parameters<typeof originalGetContext>);
      } as typeof HTMLCanvasElement.prototype.getContext;

      document.documentElement.dataset.glass = "off";
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);

      try {
        await act(async () => {
          root.render(<CompositeTree />);
        });
        expect(requested).not.toContain("webgl2");
        expect(logged).toEqual([]);
      } finally {
        HTMLCanvasElement.prototype.getContext = originalGetContext;
        await act(async () => {
          root.unmount();
        });
        container.remove();
      }
    });
  });

  describe("Controls runtime themeOf, light-dark() resolution, and observers", () => {
    test("themeOf respects system prefers-color-scheme: dark when data-theme is absent", () => {
      const stubMedia = (dark: boolean) => {
        window.matchMedia = ((query: string) => ({
          matches: query.includes("prefers-color-scheme: dark") ? dark : false,
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
        })) as unknown as typeof window.matchMedia;
      };

      const el = document.createElement("div");
      document.body.append(el);

      stubMedia(true);
      expect(themeOf(el)).toBe("dark");

      stubMedia(false);
      expect(themeOf(el)).toBe("light");

      // Explicit data-theme on root wins over OS scheme.
      stubMedia(true);
      document.documentElement.dataset.theme = "light";
      expect(themeOf(el)).toBe("light");

      // Scoped data-theme on an ancestor wins over root.
      const scoped = document.createElement("div");
      scoped.dataset.theme = "dark";
      scoped.append(el);
      document.body.append(scoped);
      expect(themeOf(el)).toBe("dark");
    });

    test("resolveCssColor and cssColorToRgb resolve light-dark() tokens without turning black", () => {
      document.documentElement.style.setProperty("--vr-accent", "light-dark(#1e201b, #ededed)");
      const probe = document.createElement("div");
      document.body.append(probe);

      const lightColor = resolveCssColor("--vr-accent", probe, "light");
      const darkColor = resolveCssColor("--vr-accent", probe, "dark");
      expect(lightColor).toBe("#1e201b");
      expect(darkColor).toBe("#ededed");

      const lightRgb = cssColorToRgb("--vr-accent", "#000000", probe, "light");
      const darkRgb = cssColorToRgb("--vr-accent", "#000000", probe, "dark");
      expect(lightRgb[0]).toBeCloseTo(30 / 255, 3);
      expect(lightRgb[1]).toBeCloseTo(32 / 255, 3);
      expect(lightRgb[2]).toBeCloseTo(27 / 255, 3);
      expect(darkRgb[0]).toBeCloseTo(237 / 255, 3);
      expect(darkRgb[1]).toBeCloseTo(237 / 255, 3);
      expect(darkRgb[2]).toBeCloseTo(237 / 255, 3);

      // Computed rgb() strings also parse cleanly.
      const parsed = cssColorToRgb("rgb(157, 144, 248)", "#000000", probe, "dark");
      expect(parsed[0]).toBeCloseTo(157 / 255, 3);
      expect(parsed[1]).toBeCloseTo(144 / 255, 3);
      expect(parsed[2]).toBeCloseTo(248 / 255, 3);
    });

    test("controls runtime observes Vanr attributes and useGlassCanvas never calls console.warn", () => {
      const runtimeSource = readFileSync(join(SRC, "liquid-glass", "controls", "runtime.ts"), "utf8");
      const hookSource = readFileSync(join(SRC, "liquid-glass", "controls", "useGlassCanvas.ts"), "utf8");

      for (const attr of [
        "class",
        "data-theme",
        "data-accent",
        "data-depth",
        "data-grain",
        "data-glass",
        "data-motion",
      ]) {
        expect(runtimeSource).toContain(`"${attr}"`);
      }
      expect(runtimeSource).toContain('matchMedia("(prefers-color-scheme: dark)")');
      expect(runtimeSource).toContain("isReducedMotion");
      expect(hookSource).not.toContain("console.warn");
    });
  });

  describe("Overlay scroll separation", () => {
    function unwrapLayer(css: string): string {
      const start = css.indexOf("{");
      const end = css.lastIndexOf("}");
      return start !== -1 && end > start ? css.slice(start + 1, end) : css;
    }

    test("scrollable overlay hosts keep overflow: visible and delegate scrolling to inner children", () => {
      const overlaysCss = readFileSync(join(SRC, "styles", "components", "overlays.css"), "utf8");
      const style = document.createElement("style");
      style.textContent = unwrapLayer(overlaysCss);
      document.head.append(style);

      const make = (className: string) => {
        const el = document.createElement("div");
        el.className = className;
        document.body.append(el);
        return getComputedStyle(el);
      };

      // Hosts with data-glass-host must never scroll directly.
      expect(make("vr-dialog").overflow).toBe("visible");
      expect(make("vr-popover").overflow).toBe("visible");
      expect(make("vr-drawer vr-drawer--floating").overflow).toBe("visible");

      // Edge drawer stays flat and keeps its own scroll.
      expect(make("vr-drawer").overflowY).toBe("auto");

      // Inner containers own vertical scrolling with min-height: 0.
      for (const inner of [
        "vr-dialog__body",
        "vr-popover__scroll",
        "vr-select__viewport",
        "vr-drawer__scroll",
      ]) {
        const cs = make(inner);
        expect(cs.overflowY, `${inner} overflow-y`).toBe("auto");
        expect(Number.parseFloat(cs.minHeight), `${inner} min-height`).toBe(0);
      }
    });

    test("data-glass-fallback hides only on direct ready hosts, keeping disabled controls inside glass overlays visible", async () => {
      const glassCss = readFileSync(join(SRC, "styles", "glass.css"), "utf8");
      const style = document.createElement("style");
      style.textContent = glassCss.replace(/@layer\s+vanr\.components\s*\{([\s\S]*?)\n\}/, "$1");
      document.head.append(style);

      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);

      try {
        await act(async () => {
          root.render(
            <div data-glass-host="" data-glass-ready="">
              <Checkbox label="Disabled checked" checked disabled />
              <Switch label="Disabled on" checked disabled />
              <Switch label="Ready switch" checked />
            </div>,
          );
        });

        const disabledCheckboxIndicator = container.querySelector(
          ".vr-checkbox[data-disabled] [data-glass-fallback]",
        );
        const disabledSwitchThumb = container.querySelector(
          ".vr-switch[data-disabled] [data-glass-fallback]",
        );
        const readySwitch = container.querySelector(".vr-switch:not([data-disabled])");
        readySwitch?.setAttribute("data-glass-ready", "");
        const readySwitchThumb = readySwitch?.querySelector("[data-glass-fallback]");

        if (!disabledCheckboxIndicator || !disabledSwitchThumb || !readySwitchThumb) {
          throw new Error("Expected fallback elements for Checkbox and Switch");
        }
        expect(getComputedStyle(disabledCheckboxIndicator).visibility).not.toBe("hidden");
        expect(getComputedStyle(disabledSwitchThumb).visibility).not.toBe("hidden");
        expect(getComputedStyle(readySwitchThumb).visibility).toBe("hidden");
      } finally {
        await act(async () => {
          root.unmount();
        });
        container.remove();
      }
    });

    test("TabsList asChild and TabsTrigger asChild preserve Radix Slot single-child contract", async () => {
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);

      try {
        await act(async () => {
          root.render(
            <Tabs defaultValue="a">
              <TabsList asChild>
                <div data-testid="custom-tablist">
                  <TabsTrigger asChild value="a">
                    <button type="button">A</button>
                  </TabsTrigger>
                </div>
              </TabsList>
              <TabsContent value="a">Panel A</TabsContent>
            </Tabs>,
          );
        });

        const list = container.querySelector('[data-testid="custom-tablist"]');
        const trigger = container.querySelector('button[role="tab"]');
        expect(list?.getAttribute("role")).toBe("tablist");
        expect(list?.querySelector("canvas")).toBeNull();
        expect(trigger?.textContent).toBe("A");
        expect(trigger?.getAttribute("data-state")).toBe("active");
        expect(logged).toEqual([]);
      } finally {
        await act(async () => {
          root.unmount();
        });
        container.remove();
      }
    });
  });
}
