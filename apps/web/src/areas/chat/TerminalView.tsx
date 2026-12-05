// A command's terminal: the PTY's raw output in xterm.js, read-only by default, with opt-in interactive
// keyboard takeover and ResizeObserver-driven PTY sizing. Loaded on demand (`lazy` in RunStepsView).
import "@xterm/xterm/css/xterm.css";
import "../../styles/terminal.css";
import {
  TERMINAL_COLS_MAX,
  TERMINAL_COLS_MIN,
  TERMINAL_INPUT_MAX_BYTES,
  TERMINAL_ROWS_MAX,
  TERMINAL_ROWS_MIN,
} from "@vanr/engine/runner-protocol";
import { TERMINAL_SIZE } from "@vanr/engine/terminal";
import { Terminal } from "@xterm/xterm";
import { type KeyboardEvent, useEffect, useRef } from "react";
import type { StepTerminal } from "./live.ts";

/** OSC 8 (a link in the terminal): the command's output comes from outside, so nothing becomes a link. */
const OSC_LINK = 8;
/** Fallback monospace cell metrics when xterm's measured cell size is unavailable (e.g. headless tests). */
const FALLBACK_CELL_WIDTH = 7.4;
const FALLBACK_CELL_HEIGHT = 16;

const token = (box: HTMLElement, name: string, fallback: string) =>
  getComputedStyle(box).getPropertyValue(name).trim() || fallback;

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, Math.floor(value)));

/** Splits a string into UTF-8 chunks that each fit within `maxBytes` without breaking surrogate pairs. */
export function chunkUtf8(input: string, maxBytes = TERMINAL_INPUT_MAX_BYTES): string[] {
  if (!input) return [];
  const encoder = new TextEncoder();
  if (encoder.encode(input).byteLength <= maxBytes) return [input];
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const ch of input) {
    const chBytes = encoder.encode(ch).byteLength;
    if (currentBytes + chBytes > maxBytes && current.length > 0) {
      chunks.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** Measures fitted terminal dimensions from the container box, clamped to protocol-safe bounds. */
export function measureTerminalSize(el: HTMLElement): { cols: number; rows: number } | null {
  const style = getComputedStyle(el);
  const padX = (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
  const padY = (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0);
  const innerWidth = el.clientWidth - padX;
  const innerHeight = el.clientHeight - padY;
  if (innerWidth <= 0 || innerHeight <= 0) return null;
  const measure = el.querySelector<HTMLElement>(".xterm-char-measure-element");
  const rect = measure?.getBoundingClientRect();
  // In xterm 6.x DOM rendering, `.xterm-char-measure-element` renders a run of 32 W characters.
  const chars = measure?.textContent?.length || 1;
  const cellWidth = rect && rect.width > 0 ? rect.width / chars : FALLBACK_CELL_WIDTH;
  const cellHeight = rect && rect.height > 0 ? rect.height : FALLBACK_CELL_HEIGHT;
  return {
    cols: clamp(innerWidth / cellWidth, TERMINAL_COLS_MIN, TERMINAL_COLS_MAX),
    rows: clamp(innerHeight / cellHeight, TERMINAL_ROWS_MIN, TERMINAL_ROWS_MAX),
  };
}

export interface TerminalViewProps {
  terminal: StepTerminal;
  label: string;
  /** When true, enables xterm keyboard input and streams keystrokes to `onInput`. Defaults to read-only. */
  interactive?: boolean;
  /** Ephemeral post-input live-only output for the active controller (never persisted). */
  liveOutput?: { text: string; end: number } | null;
  onInput?: (data: string) => void;
  onResize?: (cols: number, rows: number) => void;
  onEscape?: () => void;
}

export default function TerminalView({
  terminal,
  label,
  interactive = false,
  liveOutput = null,
  onInput,
  onResize,
  onEscape,
}: TerminalViewProps) {
  const box = useRef<HTMLElement>(null);
  const term = useRef<Terminal | null>(null);
  /** How far into the base output the xterm has been written. */
  const written = useRef(0);
  /** How far into the ephemeral live-only output the xterm has been written. */
  const liveWritten = useRef(0);
  const interactiveRef = useRef(interactive);
  const onInputRef = useRef(onInput);
  const onResizeRef = useRef(onResize);
  const onEscapeRef = useRef(onEscape);
  const lastSize = useRef<{ cols: number; rows: number } | null>(null);

  interactiveRef.current = interactive;
  onInputRef.current = onInput;
  onResizeRef.current = onResize;
  onEscapeRef.current = onEscape;

  useEffect(() => {
    const el = box.current;
    if (el === null) return;
    const background = token(el, "--vr-bg-sunken", "#111");
    const foreground = token(el, "--vr-fg", "#eee");
    const t = new Terminal({
      cols: TERMINAL_SIZE.cols,
      rows: 14,
      disableStdin: true,
      convertEol: true,
      scrollback: 5000,
      cursorBlink: false,
      cursorInactiveStyle: "none",
      fontFamily: token(el, "--vr-font-mono", "monospace"),
      fontSize: 12,
      theme: { background, foreground, cursor: background },
      linkHandler: { activate: () => {} },
    });
    t.parser.registerOscHandler(OSC_LINK, () => true);
    t.attachCustomKeyEventHandler((ev) => {
      if (interactiveRef.current && ev.type === "keydown" && ev.key === "Escape") {
        ev.preventDefault();
        onEscapeRef.current?.();
        return false;
      }
      return true;
    });
    const dataSub = t.onData((data) => {
      if (!interactiveRef.current) return;
      const send = onInputRef.current;
      if (!send) return;
      for (const piece of chunkUtf8(data, TERMINAL_INPUT_MAX_BYTES)) send(piece);
    });
    t.open(el);
    term.current = t;
    written.current = 0;
    liveWritten.current = 0;

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => {
        const size = measureTerminalSize(el);
        if (!size) return;
        const prev = lastSize.current;
        if (prev && prev.cols === size.cols && prev.rows === size.rows) return;
        lastSize.current = size;
        if (interactiveRef.current) {
          t.resize(size.cols, size.rows);
          onResizeRef.current?.(size.cols, size.rows);
        }
      });
      observer.observe(el);
    }

    return () => {
      observer?.disconnect();
      dataSub.dispose();
      t.dispose();
      term.current = null;
      lastSize.current = null;
    };
  }, []);

  useEffect(() => {
    const t = term.current;
    const el = box.current;
    if (t === null || el === null) return;
    const background = token(el, "--vr-bg-sunken", "#111");
    const foreground = token(el, "--vr-fg", "#eee");
    const decision = token(el, "--vr-decision", foreground);
    t.options.disableStdin = !interactive;
    t.options.cursorBlink = interactive;
    t.options.cursorInactiveStyle = interactive ? "outline" : "none";
    t.options.theme = { background, foreground, cursor: interactive ? decision : background };
    if (interactive) {
      t.focus();
      const size = measureTerminalSize(el);
      if (size) {
        lastSize.current = size;
        t.resize(size.cols, size.rows);
        onResizeRef.current?.(size.cols, size.rows);
      }
    }
  }, [interactive]);

  useEffect(() => {
    const t = term.current;
    if (t === null) return;
    const liveEnd = liveOutput?.end ?? 0;
    const liveText = liveOutput?.text ?? "";
    const freshBase = terminal.end - written.current;
    const freshLive = liveEnd - liveWritten.current;
    if (freshBase === 0 && freshLive === 0) return;
    // Fast path: only new ephemeral live-only chunks arrived.
    if (freshBase === 0 && freshLive > 0 && freshLive <= liveText.length) {
      t.write(liveText.slice(liveText.length - freshLive));
      liveWritten.current = liveEnd;
      return;
    }
    // Fast path: normal base output with no live-only suffix active.
    if (freshLive === 0 && liveEnd === 0 && freshBase > 0 && freshBase <= terminal.text.length) {
      t.write(terminal.text.slice(terminal.text.length - freshBase));
      written.current = terminal.end;
      return;
    }
    // Base changed after live started, live cleared on release/exit, or base rewound/cut: redraw cleanly.
    t.reset();
    t.write(terminal.text);
    if (liveText) t.write(liveText);
    written.current = terminal.end;
    liveWritten.current = liveEnd;
  }, [terminal, liveOutput]);

  const handleKeyDown = (ev: KeyboardEvent<HTMLElement>) => {
    if (interactive && ev.key === "Escape") {
      ev.preventDefault();
      onEscape?.();
    }
  };

  return (
    <section
      ref={box}
      className="chat-terminal terminal-takeover__surface"
      data-interactive={interactive ? "true" : undefined}
      aria-label={label}
      onKeyDown={handleKeyDown}
    />
  );
}
