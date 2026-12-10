import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { copy } from "../gallery/copy/index.ts";
import { mirrorPointerStates } from "../gallery/forceStates.ts";
import { contrast, parseColorTokens, readStyles } from "./tokens.ts";

// Radix must load after the DOM exists, independently of the server-render specs' module cache.
if (process.env.VANR_DOM_TEST !== "1") {
  test("interactive regressions in an isolated DOM", async () => {
    const child = Bun.spawn([process.execPath, "test", import.meta.path], {
      env: { ...process.env, VANR_DOM_TEST: "1" },
      stdout: "ignore",
      stderr: "pipe",
    });
    const output = await new Response(child.stderr).text();
    expect(await child.exited, output).toBe(0);
  }, 15000);
} else {
  GlobalRegistrator.register({ url: "http://localhost" });
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const { createRoot } = await import("react-dom/client");
  const { App } = await import("../gallery/App.tsx");
  const { AgentSigil, Button, ConfirmDialog, KillSwitchToggle, SwitchRow } = await import("../src/index.ts");
  const { useState } = await import("react");
  const tokens = parseColorTokens(readStyles("tokens.css"));
  const style = document.createElement("style");
  // Happy DOM lacks cascade layers. Preserve their order while testing the actual declarations.
  style.textContent = [
    // Happy DOM misserializes var() colors in outline shorthands when cloning via CSSOM.
    readStyles("base.css")
      .match(/:focus-visible\s*\{[^}]*\}/)?.[0]
      ?.replace("var(--vr-focus)", tokens.get("focus")?.light ?? ""),
    ...["controls", "overlays", "display"].map((file) => {
      const css = readStyles(`components/${file}.css`);
      return css.slice(css.indexOf("{") + 1, css.lastIndexOf("}"));
    }),
  ].join("\n");
  document.head.append(style);
  document.documentElement.style.setProperty(
    "--vr-ring",
    readStyles("tokens.css").match(/--vr-ring:\s*([^;]+)/)?.[1] ?? "",
  );
  mirrorPointerStates();
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  beforeEach(() => {
    history.replaceState(null, "", "/#states");
    for (const [name, value] of tokens)
      document.documentElement.style.setProperty(`--vr-${name}`, value.light);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(() => root.unmount());
    container.remove();
  });
  afterAll(async () => GlobalRegistrator.unregister());

  test("navigation starts the new page at the main landmark", async () => {
    history.replaceState(null, "", "/#components");
    await act(() => root.render(<App />));
    window.scrollTo(0, 1740);
    expect(window.scrollY).toBe(1740);
    await act(() => {
      window.location.hash = "#states";
      window.dispatchEvent(new Event("hashchange"));
    });
    expect(container.querySelector("h1")?.textContent).toBe("States");
    expect(window.scrollY).toBe(0);
    expect(document.activeElement === container.querySelector("main")).toBe(true);
  });

  test("the context menu target participates in keyboard focus", async () => {
    history.replaceState(null, "", "/#components");
    await act(() => root.render(<App />));
    const target = container.querySelector<HTMLElement>(".g-context");
    expect(target?.tabIndex).toBe(0);
    target?.focus();
    expect(document.activeElement === target).toBe(true);
  });

  test("the pressed primary specimen paints the hovered fill during a pointer press", async () => {
    await act(() => root.render(<App />));
    const pressed = container.querySelector("tbody tr:first-child td:nth-of-type(4) button");
    expect(pressed).not.toBeNull();
    if (pressed)
      expect(getComputedStyle(pressed).backgroundColor).toBe(tokens.get("accent-hover")?.light ?? "");
  });

  test("the removable chip paints hover and focus on its remove button", async () => {
    await act(() => root.render(<App />));
    const row = [...container.querySelectorAll("tr")].find(
      (row) => row.querySelector("th")?.textContent === "Chip removable",
    );
    const hovered = row?.querySelector("td:nth-of-type(2) button");
    const focused = row?.querySelector("td:nth-of-type(3) button");
    expect(hovered).toBeTruthy();
    expect(focused).toBeTruthy();
    if (hovered) expect(getComputedStyle(hovered).backgroundColor).toBe(tokens.get("bg-hover")?.light ?? "");
    if (focused) {
      expect(getComputedStyle(focused).outlineStyle).toBe("solid");
      expect(getComputedStyle(focused).outlineOffset).toBe("0");
      expect(getComputedStyle(focused.parentElement ?? focused).outlineStyle).not.toBe("solid");
    }
  });

  test("keyboard focus on a floating item paints a contrasting ring in both themes", () => {
    const item = document.createElement("div");
    item.className = "vr-menu-item";
    item.tabIndex = -1;
    item.setAttribute("data-highlighted", "");
    container.append(item);
    item.focus();
    for (const theme of ["light", "dark"] as const) {
      for (const [name, value] of tokens)
        document.documentElement.style.setProperty(`--vr-${name}`, value[theme]);
      const css = getComputedStyle(item);
      expect(css.outlineStyle).toBe("solid");
      expect(Number.parseFloat(css.outlineWidth)).toBeGreaterThan(0);
      expect(contrast(css.outlineColor, css.backgroundColor)).toBeGreaterThanOrEqual(3);
      expect(contrast(css.outlineColor, tokens.get("bg-overlay")?.[theme] ?? "")).toBeGreaterThanOrEqual(3);
    }
  });

  test("changing language replaces editable specimen values", async () => {
    await act(() => root.render(<App />));
    const textareas = [...container.querySelectorAll("textarea")];
    expect(textareas).toHaveLength(5);
    textareas[0]?.focus();
    if (textareas[0]) textareas[0].value = "Edited specimen";
    const longInput = container.querySelector<HTMLInputElement>(".g-narrow input");
    if (longInput) longInput.value = "Edited channel";
    const language = container.querySelector('[role="combobox"][aria-label="Language"]');
    await act(() =>
      language?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })),
    );
    const portuguese = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (node) => node.textContent === "Português (Brasil)",
    );
    expect(portuguese).toBeDefined();
    await act(() => portuguese?.click());
    expect(document.documentElement.lang).toBe("pt-BR");
    for (const textarea of container.querySelectorAll("textarea")) {
      expect(textarea.value).toBe(copy["pt-BR"].typeSpecimen.paragraph);
      expect(textarea.readOnly).toBe(false);
    }
    expect(container.querySelector<HTMLInputElement>(".g-narrow input")?.value).toBe(
      copy["pt-BR"].stateMatrix.longSampleText,
    );
  });

  test("synchronous uncontrolled confirmation closes and returns focus to the trigger", async () => {
    let confirmed = 0;
    await act(() =>
      root.render(
        <ConfirmDialog
          trigger={<Button>Open</Button>}
          title="Confirm?"
          description="An action"
          confirmLabel="Confirm"
          cancelLabel="Cancel"
          onConfirm={() => confirmed++}
        />,
      ),
    );
    const trigger = container.querySelector("button");
    trigger?.focus();
    await act(() => trigger?.click());
    expect(document.querySelectorAll('[role="alertdialog"]')).toHaveLength(1);
    const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find(
      (button) => button.textContent === "Confirm",
    );
    await act(() => confirm?.click());
    expect(confirmed).toBe(1);
    expect(document.querySelectorAll('[role="alertdialog"]')).toHaveLength(0);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(document.activeElement === trigger).toBe(true);
  });

  test("caller-managed confirmation stays open and blocks repeats while busy", async () => {
    let confirmed = 0;
    function AsyncConfirm() {
      const [confirming, setConfirming] = useState(false);
      return (
        <ConfirmDialog
          defaultOpen
          title="Confirm?"
          description="An action"
          confirmLabel="Confirm"
          cancelLabel="Cancel"
          confirming={confirming}
          onConfirm={() => {
            confirmed++;
            setConfirming(true);
          }}
        />
      );
    }
    await act(() => root.render(<AsyncConfirm />));
    const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find(
      (button) => button.textContent === "Confirm",
    );
    await act(() => confirm?.click());
    expect(document.querySelectorAll('[role="alertdialog"]')).toHaveLength(1);
    expect(confirm?.getAttribute("aria-busy")).toBe("true");
    await act(() => confirm?.click());
    expect(confirmed).toBe(1);
  });

  test("the kill switch pauses and resumes, and its state word follows", async () => {
    const changes: boolean[] = [];
    function Sector() {
      const [paused, setPaused] = useState(false);
      return (
        <KillSwitchToggle
          label="Finance"
          paused={paused}
          onPausedChange={(next) => {
            changes.push(next);
            setPaused(next);
          }}
          stateLabels={{ running: "Running", paused: "Paused" }}
        />
      );
    }
    await act(() => root.render(<Sector />));
    const control = container.querySelector<HTMLButtonElement>('[role="switch"]');
    const word = () => container.querySelector(".vr-killswitch-field__state")?.textContent;
    expect(control?.getAttribute("aria-checked")).toBe("true");
    expect(word()).toBe("Running");
    await act(() => control?.click());
    expect(control?.getAttribute("aria-checked")).toBe("false");
    expect(word()).toBe("Paused");
    await act(() => control?.click());
    expect(changes).toEqual([true, false]);
    expect(word()).toBe("Running");
  });

  test("a disabled kill switch stays a native button and ignores clicks, even spread an asChild", async () => {
    const changes: boolean[] = [];
    const fromWrapper = { asChild: true, disabled: true };
    await act(() =>
      root.render(
        <KillSwitchToggle
          {...fromWrapper}
          label="Finance"
          paused={false}
          onPausedChange={(next) => changes.push(next)}
          stateLabels={{ running: "Running", paused: "Paused" }}
        />,
      ),
    );
    const control = container.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(control?.tagName).toBe("BUTTON");
    expect(control?.disabled).toBe(true);
    await act(() => control?.click());
    await act(() => container.querySelector("label")?.click());
    expect(changes).toEqual([]);
    expect(control?.getAttribute("aria-checked")).toBe("true");
  });

  test("a switch row toggles from its title, and a disabled one does not", async () => {
    const changes: boolean[] = [];
    await act(() =>
      root.render(
        <>
          <SwitchRow title="Publish new processes" onCheckedChange={(next) => changes.push(next)} />
          <SwitchRow title="Go over the budget" disabled onCheckedChange={(next) => changes.push(next)} />
        </>,
      ),
    );
    const [open, locked] = container.querySelectorAll<HTMLButtonElement>('[role="switch"]');
    const [openTitle, lockedTitle] = container.querySelectorAll<HTMLLabelElement>("label.vr-row__title");
    await act(() => openTitle?.click());
    expect(open?.getAttribute("aria-checked")).toBe("true");
    await act(() => open?.click());
    expect(open?.getAttribute("aria-checked")).toBe("false");
    await act(() => lockedTitle?.click());
    await act(() => locked?.click());
    expect(locked?.getAttribute("aria-checked")).toBe("false");
    expect(changes).toEqual([true, false]);
  });

  test("a face's eyes turn to the pointer, go back when it leaves, and stay still for reduced motion", async () => {
    const look = { color: "lavanda", eyes: "oval", adornment: "none" };
    let reduced = false;
    const matchMedia = window.matchMedia;
    window.matchMedia = () => ({ matches: reduced }) as MediaQueryList;
    const point = async (type: string, clientX = 0, clientY = 0) => {
      const target = type === "pointerleave" ? document.documentElement : window;
      target.dispatchEvent(new PointerEvent(type, { clientX, clientY }));
      await new Promise((done) => requestAnimationFrame(done));
    };
    const draw = (following: boolean) =>
      act(async () =>
        root.render(
          <>
            <AgentSigil agentId="a" name="Scout" appearance={look} followPointer={following} />
            <AgentSigil agentId="b" name="Tally" appearance={look} />
          </>,
        ),
      );
    await draw(true);
    const [scout, tally] = container.querySelectorAll<SVGGElement>(".vr-sigil__eyes");
    if (scout === undefined || tally === undefined) throw new Error("both faces have eyes");
    // Happy DOM has no layout: the tile is where the test says it is.
    const tile = scout.ownerSVGElement;
    if (tile === null) throw new Error("the eyes are in a tile");
    tile.getBoundingClientRect = () => new DOMRect(100, 100, 40, 40);

    await point("pointermove", 1120, 120);
    expect(scout.style.translate).toBe("3.40px 0.00px");
    expect(tally.style.translate).toBe("");
    await point("pointerleave");
    expect(scout.style.translate).toBe("");

    reduced = true;
    await point("pointermove", 1120, 120);
    expect(scout.style.translate).toBe("");
    reduced = false;
    await point("pointermove", 120, 1120);
    expect(scout.style.translate).toBe("0.00px 3.40px");
    // Turned off, the eyes go back to rest and the pointer moves nothing.
    await draw(false);
    await point("pointermove", 1120, 120);
    expect(scout.style.translate).toBe("");
    window.matchMedia = matchMedia;
  });

  test("one face blinks at a time, none for reduced motion, and nothing runs once the faces are gone", async () => {
    const look = { color: "lavanda", eyes: "oval", adornment: "none" };
    let reduced = false;
    const real = {
      matchMedia: window.matchMedia,
      set: globalThis.setInterval,
      clear: globalThis.clearInterval,
    };
    window.matchMedia = () => ({ matches: reduced }) as MediaQueryList;
    const timers = new Map<number, () => void>();
    Object.assign(globalThis, {
      setInterval: (run: () => void) => timers.set(timers.size + 1, run).size,
      clearInterval: (id: number) => timers.delete(id),
    });
    try {
      await act(async () =>
        root.render(
          ["a", "b", "c"].map((id) => <AgentSigil key={id} agentId={id} name={id} appearance={look} />),
        ),
      );
      let blinks = 0;
      for (const eyes of container.querySelectorAll<SVGGElement>(".vr-sigil__eyes"))
        Object.assign(eyes, { animate: () => blinks++ });
      expect(timers.size).toBe(1);
      const tick = () => [...timers.values()][0]?.();
      tick();
      expect(blinks).toBe(1);
      reduced = true;
      tick();
      expect(blinks).toBe(1);
      await act(async () => root.render(null));
      expect(timers.size).toBe(0);
    } finally {
      window.matchMedia = real.matchMedia;
      Object.assign(globalThis, { setInterval: real.set, clearInterval: real.clear });
    }
  });
}
