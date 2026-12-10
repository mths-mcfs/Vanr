// Code blocks (lazy @shikijs/core CSS-var highlighting, unified diff rendering, copy button,
// token contrast across themes & accents) and hardened single-owner scroll behavior.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import type { Message } from "@vanr/contract";
import { accentPalettes, contrast, readStyles } from "../../../../../packages/ui/test/tokens.ts";
import { newServer, renderApp, TEST_NOW } from "../../../test/app.tsx";
import ptBrChat from "../../messages/chat/pt-BR.ts";
import {
  CodeBlock,
  classifyDiffLine,
  classifyDiffLines,
  MAX_DIFF_LINES,
  normalizeLanguage,
} from "./CodeBlock.tsx";
import { scrollToEnd, setScrollPrepending, useFollowEnd } from "./hooks.ts";

afterEach(cleanup);

describe("CodeBlock", () => {
  test("normalizes common language aliases and returns null for unknown languages", () => {
    expect(normalizeLanguage("ts")).toBe("typescript");
    expect(normalizeLanguage("PY")).toBe("python");
    expect(normalizeLanguage("sh")).toBe("bash");
    expect(normalizeLanguage("patch")).toBe("diff");
    expect(normalizeLanguage("unknownxyz")).toBeNull();
    expect(normalizeLanguage("")).toBeNull();
    expect(normalizeLanguage(undefined)).toBeNull();
  });

  test("shows plain text immediately, then lazily highlights with CSS variables only", async () => {
    const code = 'const count: number = 42;\nexport function greet(name: string) { return "hi " + name; }';
    const { container } = render(<CodeBlock code={code} lang="ts" />);
    const root = container.querySelector(".chat-code");
    expect(root).not.toBeNull();
    // Plain text is readable immediately before Shiki resolves.
    expect(container.textContent).toContain("const count: number = 42;");

    await waitFor(() => {
      expect(root?.getAttribute("data-highlighted")).toBe("true");
    });

    const tokens = [...container.querySelectorAll<HTMLElement>(".chat-code__token")];
    expect(tokens.length).toBeGreaterThan(3);
    // Zero literal hex/rgb/hsl colors in inline styles; strictly CSS variables.
    const literal = /#[0-9a-f]{3,8}\b|\b(rgb|rgba|hsl|hsla|oklch)\(/i;
    for (const token of tokens) {
      const color = token.style.color;
      expect(literal.test(color)).toBe(false);
      if (color !== "") expect(color.startsWith("var(--chat-shiki-")).toBe(true);
    }

    // Re-mounting the same code uses the token cache synchronously without flashing plain text.
    const second = render(<CodeBlock code={code} lang="ts" />);
    expect(second.container.querySelector(".chat-code")?.getAttribute("data-highlighted")).toBe("true");
  });

  test("falls back cleanly to plain text for unknown languages and untagged fences", () => {
    const { container } = render(<CodeBlock code="echo hello" lang="totallyunknownlang" />);
    const root = container.querySelector(".chat-code");
    expect(root?.getAttribute("data-highlighted")).toBe("false");
    expect(root?.querySelector(".chat-code__lang")?.textContent).toBe("totallyunknownlang");
    expect(root?.querySelector("code")?.textContent).toBe("echo hello");

    const plain = render(<CodeBlock code="plain line" />);
    expect(plain.container.querySelector(".chat-code__lang")?.textContent).toBe("Plain text");
    expect(plain.container.querySelector("code")?.textContent).toBe("plain line");
  });

  test("renders unified diff fences with semantic add, del, hunk, meta and context lines", () => {
    const diff = [
      "diff --git a/app.ts b/app.ts",
      "--- a/app.ts",
      "+++ b/app.ts",
      "@@ -1,3 +1,3 @@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
    ].join("\n");
    expect(classifyDiffLine("+++ b/app.ts")).toBe("meta");
    expect(classifyDiffLine("--- a/app.ts")).toBe("meta");
    expect(classifyDiffLine("@@ -1,3 +1,3 @@")).toBe("hunk");
    expect(classifyDiffLine("+const b = 3;")).toBe("add");
    expect(classifyDiffLine("-const b = 2;")).toBe("del");
    expect(classifyDiffLine(" const a = 1;")).toBe("context");

    const { container } = render(<CodeBlock code={diff} lang="diff" />);
    const root = container.querySelector(".chat-code");
    expect(root?.getAttribute("data-lang")).toBe("diff");
    expect(root?.getAttribute("data-highlighted")).toBe("true");
    const lines = [...container.querySelectorAll(".chat-diff__line")].map((el) => ({
      kind: el.getAttribute("data-diff"),
      text: el.textContent,
    }));
    expect(lines).toEqual([
      { kind: "meta", text: "diff --git a/app.ts b/app.ts" },
      { kind: "meta", text: "--- a/app.ts" },
      { kind: "meta", text: "+++ b/app.ts" },
      { kind: "hunk", text: "@@ -1,3 +1,3 @@" },
      { kind: "context", text: " const a = 1;" },
      { kind: "del", text: "-const b = 2;" },
      { kind: "add", text: "+const b = 3;" },
    ]);

    const repeated = [
      "--- a/example",
      "+++ b/example",
      "@@ -1 +1 @@",
      "--- old comment",
      "+++current",
      "--- a/next",
      "+++ b/next",
      "@@ -1,2 +1,2 @@",
      " keep",
      "--- removed",
      "+++added",
    ].join("\n");
    expect(classifyDiffLines(repeated).map((entry) => entry.kind)).toEqual([
      "meta",
      "meta",
      "hunk",
      "del",
      "add",
      "meta",
      "meta",
      "hunk",
      "context",
      "del",
      "add",
    ]);
  });

  test("copy button copies raw code, toggles localized copied feedback, and handles failure", async () => {
    let copied = "";
    const original = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied = text;
        },
      },
    });
    try {
      const { container } = render(
        <CodeBlock
          code={"line 1\nline 2"}
          lang="ts"
          labels={{
            copy: ptBrChat["code.copy"],
            copied: ptBrChat["code.copied"],
            copyFailed: ptBrChat["code.copyFailed"],
            copyLabel: ptBrChat["code.copyLabel"],
            copiedLabel: ptBrChat["code.copiedLabel"],
            plain: ptBrChat["code.plain"],
            diff: ptBrChat["code.diff"],
          }}
        />,
      );
      const button = within(container).getByRole("button", { name: "Copiar código" });
      const status = within(container).getByRole("status");
      expect(status.getAttribute("aria-live")).toBe("polite");
      expect(status.textContent).toBe("");
      expect(button.textContent).toContain("Copiar");
      fireEvent.click(button);
      await waitFor(() => {
        expect(button.getAttribute("data-copied")).toBe("true");
      });
      expect(copied).toBe("line 1\nline 2");
      expect(button.textContent).toContain("Copiado");
      expect(button.getAttribute("aria-label")).toBe("Código copiado");
      expect(status.textContent).toBe("Código copiado");

      // Clipboard rejection updates the live region with the failure message.
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async () => {
            throw new Error("denied");
          },
        },
      });
      fireEvent.click(button);
      await waitFor(() => {
        expect(button.getAttribute("data-failed")).toBe("true");
      });
      expect(status.textContent).toBe(ptBrChat["code.copyFailed"]);
    } finally {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: original });
    }
  });

  test("bounds semantic diff line DOM expansion independently of Shiki highlighting", () => {
    const hugeDiff = Array.from({ length: MAX_DIFF_LINES + 1 }, (_, i) => `+line ${i}`).join("\n");
    expect(hugeDiff.length).toBeLessThan(50_000);
    const { container } = render(<CodeBlock code={hugeDiff} lang="diff" />);
    const root = container.querySelector(".chat-code");
    expect(root?.getAttribute("data-lang")).toBe("diff");
    expect(root?.getAttribute("data-highlighted")).toBe("false");
    expect(container.querySelectorAll(".chat-diff__line")).toHaveLength(0);
    expect(root?.querySelector("code")?.textContent).toBe(hugeDiff);
  });

  test("all Shiki and diff tokens in chat.css avoid --vr-decision and pass WCAG >= 4.5:1 across all themes and accents", () => {
    const chatCss = readFileSync(join(import.meta.dir, "../../styles/chat.css"), "utf8");
    const start = chatCss.indexOf(".chat-code {");
    const end = chatCss.indexOf("/* GFM pipe tables", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const codeSection = chatCss.slice(start, end);
    expect(codeSection).not.toContain("--vr-decision");

    const shikiVars = new Map(
      [...chatCss.matchAll(/(--chat-shiki-[a-z-]+)\s*:\s*var\(--vr-([a-z0-9-]+)\)/g)].map((m) => [
        m[1] ?? "",
        m[2] ?? "",
      ]),
    );
    expect(shikiVars.size).toBeGreaterThanOrEqual(14);

    const palettes = [...accentPalettes(readStyles("tokens.css"))];
    const diffPairs: [string, string][] = [
      ["success-fg", "success-wash"],
      ["danger-fg", "danger-wash"],
      ["info-fg", "info-wash"],
      ["fg-muted", "bg-sunken"],
      ["fg", "bg-sunken"],
    ];

    for (const [accent, tokens] of palettes) {
      for (const theme of ["light", "dark"] as const) {
        const bgSunken = tokens.get("bg-sunken")?.[theme];
        if (bgSunken === undefined) throw new Error(`missing bg-sunken for ${accent}/${theme}`);
        for (const [varName, tokenName] of shikiVars) {
          if (varName === "--chat-shiki-background") continue;
          const fg = tokens.get(tokenName)?.[theme];
          if (fg === undefined) throw new Error(`missing ${tokenName}`);
          expect(contrast(fg, bgSunken)).toBeGreaterThanOrEqual(4.5);
        }
        for (const [fgName, bgName] of diffPairs) {
          const fg = tokens.get(fgName)?.[theme];
          const bg = tokens.get(bgName)?.[theme];
          if (fg === undefined || bg === undefined) throw new Error(`missing ${fgName}/${bgName}`);
          expect(contrast(fg, bg)).toBeGreaterThanOrEqual(4.5);
        }
        // S6: task checkbox UI contrast >= 3:1 across both canvas and data-mine hover surfaces.
        for (const [a, b] of [
          ["line-control", "bg-canvas"],
          ["line-control", "bg-hover"],
          ["accent", "bg-canvas"],
          ["accent", "bg-hover"],
          ["on-accent", "accent"],
        ] as const) {
          const ca = tokens.get(a)?.[theme];
          const cb = tokens.get(b)?.[theme];
          if (ca === undefined || cb === undefined) throw new Error(`missing ${a}/${b}`);
          expect(contrast(ca, cb)).toBeGreaterThanOrEqual(3);
        }
      }
    }
  });
});

describe("hardened single scroll owner (useFollowEnd)", () => {
  function setupScroller() {
    let resizeCallback: ResizeObserverCallback | null = null;
    const OriginalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    const box = document.createElement("div");
    const inner = document.createElement("div");
    box.append(inner);
    let scrollHeight = 1000;
    let scrollTop = 0;
    Object.defineProperty(box, "clientHeight", { value: 200, configurable: true });
    Object.defineProperty(box, "scrollHeight", { get: () => scrollHeight, configurable: true });
    Object.defineProperty(box, "scrollTop", {
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = Math.max(0, Math.min(v, Math.max(0, scrollHeight - 200)));
      },
      configurable: true,
    });

    const hook = renderHook(({ loaded }) => useFollowEnd(loaded), { initialProps: { loaded: false } });
    hook.result.current.scroller.current = box;
    hook.result.current.content.current = inner;
    hook.rerender({ loaded: true });

    const fireResize = () => {
      resizeCallback?.([], {} as ResizeObserver);
    };
    const cleanupObserver = () => {
      hook.unmount();
      globalThis.ResizeObserver = OriginalResizeObserver;
    };
    return {
      box,
      hook,
      getScrollTop: () => scrollTop,
      setScrollHeight: (h: number) => {
        scrollHeight = h;
      },
      scrollTo: (top: number) => {
        scrollTop = top;
        act(() => {
          hook.result.current.onScroll({ currentTarget: box } as never);
        });
      },
      fireResize,
      cleanupObserver,
    };
  }

  test("follows streaming and lazy code-block reflow when at end, then detaches on first upward scroll", () => {
    const s = setupScroller();
    try {
      // Initial jump through single scroll owner syncs lastTop to 800 (1000 - 200).
      scrollToEnd(s.box);
      expect(s.getScrollTop()).toBe(800);
      expect(s.hook.result.current.atEnd.current).toBe(true);

      // Streaming text + lazy CodeBlock grows height to 1400: stays pinned to end (1200).
      s.setScrollHeight(1400);
      s.fireResize();
      expect(s.getScrollTop()).toBe(1200);
      expect(s.hook.result.current.atEnd.current).toBe(true);

      // User scrolls up immediately after programmatic follow (from 1200 to 900): must detach!
      s.scrollTo(900);
      expect(s.hook.result.current.atEnd.current).toBe(false);

      // Further streaming + CodeBlock height growth to 1800 must NOT yank user away from 900.
      s.setScrollHeight(1800);
      s.fireResize();
      expect(s.getScrollTop()).toBe(900);
      expect(s.hook.result.current.atEnd.current).toBe(false);

      // Scrolling back down within NEAR_END_PX re-attaches following.
      s.scrollTo(1580);
      expect(s.hook.result.current.atEnd.current).toBe(true);
      s.setScrollHeight(2000);
      s.fireResize();
      expect(s.getScrollTop()).toBe(1800);
    } finally {
      s.cleanupObserver();
    }
  });

  test("content that gets shorter at the end (a pill gone) keeps following what arrives next", () => {
    const s = setupScroller();
    try {
      scrollToEnd(s.box);
      expect(s.getScrollTop()).toBe(800);
      // Something under the last message goes away: the browser clamps the top from 800 to 700.
      s.setScrollHeight(900);
      s.scrollTo(700);
      expect(s.hook.result.current.atEnd.current).toBe(true);
      // The rows measured taller next are followed to the very end.
      s.setScrollHeight(1400);
      s.fireResize();
      expect(s.getScrollTop()).toBe(1200);
    } finally {
      s.cleanupObserver();
    }
  });

  test("wheel-up within NEAR_END_PX stays detached, while elastic overscroll bounce stays attached", () => {
    const s = setupScroller();
    try {
      scrollToEnd(s.box);
      expect(s.hook.result.current.atEnd.current).toBe(true);

      // Simulate WebKit/Safari elastic overscroll past maxTop (800 -> 825 -> 800): must stay attached.
      Object.defineProperty(s.box, "scrollTop", {
        get: () => bounceTop,
        set: (v: number) => {
          bounceTop = v;
        },
        configurable: true,
      });
      let bounceTop = 825;
      act(() => {
        s.hook.result.current.onScroll({ currentTarget: s.box } as never);
      });
      bounceTop = 800;
      act(() => {
        s.hook.result.current.onScroll({ currentTarget: s.box } as never);
      });
      expect(s.hook.result.current.atEnd.current).toBe(true);

      // Genuine 20px upward wheel within NEAR_END_PX detaches immediately.
      s.box.dispatchEvent(new WheelEvent("wheel", { deltaY: -20 }));
      bounceTop = 780;
      act(() => {
        s.hook.result.current.onScroll({ currentTarget: s.box } as never);
      });
      expect(s.hook.result.current.atEnd.current).toBe(false);

      s.setScrollHeight(1300);
      s.fireResize();
      expect(bounceTop).toBe(780);
    } finally {
      s.cleanupObserver();
    }
  });

  test("prepending older messages prevents ResizeObserver from yanking to the bottom", () => {
    const s = setupScroller();
    try {
      scrollToEnd(s.box);
      expect(s.hook.result.current.atEnd.current).toBe(true);

      // Older page begins loading; user was at top/near end on a short channel.
      setScrollPrepending(s.box, true);
      expect(s.hook.result.current.atEnd.current).toBe(false);

      // Older messages prepend and grow scrollHeight from 1000 to 2500.
      s.setScrollHeight(2500);
      s.fireResize();
      expect(s.getScrollTop()).toBe(800);

      // Even after prepending finishes, atEnd remains false until the user scrolls down.
      setScrollPrepending(s.box, false);
      s.setScrollHeight(2600);
      s.fireResize();
      expect(s.getScrollTop()).toBe(800);
    } finally {
      s.cleanupObserver();
    }
  });

  test("MessageLog preserves the unread New divider and shows the unseen pill when a message arrives while scrolled up", async () => {
    const server = newServer();
    const at = (minutes: number) => new Date(TEST_NOW.getTime() + minutes * 60_000).toISOString();
    const makeMessage = (id: string, body: string, minutes: number): Message => ({
      actions: [],
      agentMentionIds: [],
      author: { type: "person", id: "usr_jonas" },
      channelId: "ch_general",
      clientId: null,
      createdAt: at(minutes),
      editedAt: null,
      id,
      memories: [],
      meta: {},
      reactions: [],
      receipts: { claimedBy: [], handled: [], viewedBy: [] },
      replyCount: 0,
      runId: null,
      threadId: null,
      usage: null,
      body,
    });
    server.state.messages.push(
      makeMessage("msg_r1", "Read message", 1),
      makeMessage("msg_u1", "```ts\nconst kiln = 1;\n```", 2),
    );
    server.state.reads.set("usr_ana:ch_general", "msg_r1");
    await renderApp({
      path: "/workspace/workspace_birchwood/channel/ch_general",
      server,
      signedInAs: "usr_ana",
    });
    const log = await screen.findByRole("log", { name: "Messages" });
    expect(await within(log).findByText("New messages from here")).toBeDefined();
    // Because unreadAtOpen placed the viewport at the New line, a new message from someone else shows the unseen pill.
    await act(async () => {
      server.emit("workspace_birchwood", {
        type: "message.posted",
        message: makeMessage("msg_u2", "Arrived while reading unread", 3),
      });
    });
    expect(await within(log).findByRole("button", { name: "1 new message" })).toBeDefined();
    // The code block inside the unread message also renders with its copy button.
    expect(within(log).getByRole("button", { name: "Copy code" })).toBeDefined();
  });

  test("non-virtualized MessageLog prepend adjusts from the live scrollTop when the user scrolled between renders", async () => {
    const server = newServer();
    const at = (minutes: number) => new Date(TEST_NOW.getTime() + minutes * 60_000).toISOString();
    const makeMessage = (id: string, body: string, minutes: number): Message => ({
      actions: [],
      agentMentionIds: [],
      author: { type: "person", id: "usr_jonas" },
      channelId: "ch_general",
      clientId: null,
      createdAt: at(minutes),
      editedAt: null,
      id,
      memories: [],
      meta: {},
      reactions: [],
      receipts: { claimedBy: [], handled: [], viewedBy: [] },
      replyCount: 0,
      runId: null,
      threadId: null,
      usage: null,
      body,
    });
    server.state.messages = [makeMessage("m_2", "Second", 2), makeMessage("m_3", "Third", 3)];
    await renderApp({
      path: "/workspace/workspace_birchwood/channel/ch_general",
      server,
      signedInAs: "usr_ana",
    });
    const log = await screen.findByRole("log", { name: "Messages" });
    expect(within(log).getByText("Second")).toBeDefined();
    const box = document.querySelector<HTMLDivElement>(".chat__scroll");
    if (box === null) throw new Error("missing .chat__scroll");

    // In happy-dom clientHeight is 0, so MessageLog uses the non-virtualized prepend compensation path.
    let boxHeight = 1000;
    let boxTop = 100;
    Object.defineProperty(box, "scrollHeight", { get: () => boxHeight, configurable: true });
    Object.defineProperty(box, "scrollTop", {
      get: () => boxTop,
      set: (v: number) => {
        boxTop = v;
      },
      configurable: true,
    });

    // Trigger one render so lastMetrics records scrollHeight=1000 and scrollTop=100.
    await act(async () => {
      server.emit("workspace_birchwood", {
        type: "message.updated",
        message: makeMessage("m_2", "Second (synced)", 2),
      });
    });
    expect(within(log).getByText("Second (synced)")).toBeDefined();

    // User scrolls from 100 to 400 between renders (no React render occurs).
    boxTop = 400;
    fireEvent.scroll(box);

    // An older message prepends at the head and grows scrollHeight by +300.
    boxHeight = 1300;
    await act(async () => {
      server.emit("workspace_birchwood", {
        type: "message.posted",
        message: makeMessage("m_1", "First (older)", 1),
      });
    });
    expect(within(log).getByText("First (older)")).toBeDefined();
    // Preserves live reading position: 400 + 300 = 700 (not stale 100 + 300 = 400).
    expect(boxTop).toBe(700);

    // Without an intermediate scroll, another prepend (+200) shifts from 700 to 900.
    boxHeight = 1500;
    await act(async () => {
      server.emit("workspace_birchwood", {
        type: "message.posted",
        message: makeMessage("m_0", "Earliest (older)", 0),
      });
    });
    expect(within(log).getByText("Earliest (older)")).toBeDefined();
    expect(boxTop).toBe(900);
  });
});
