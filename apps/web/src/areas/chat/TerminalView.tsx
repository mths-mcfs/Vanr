// A command's terminal: the PTY's raw output in xterm.js, read only, as wide as the runner's PTY. Loaded on
// demand (`lazy` in Steps): xterm downloads only when someone opens a step with a terminal.
import "@xterm/xterm/css/xterm.css";
import { TERMINAL_SIZE } from "@vanr/engine/terminal";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef } from "react";
import type { StepTerminal } from "./live.ts";

/** OSC 8 (a link in the terminal): the command's output comes from outside, so nothing becomes a link. */
const OSC_LINK = 8;

const token = (box: HTMLElement, name: string, fallback: string) =>
  getComputedStyle(box).getPropertyValue(name).trim() || fallback;

export default function TerminalView({ terminal, label }: { terminal: StepTerminal; label: string }) {
  const box = useRef<HTMLElement>(null);
  const term = useRef<Terminal | null>(null);
  /** How far into the whole output the xterm has been written. */
  const written = useRef(0);

  useEffect(() => {
    const el = box.current;
    if (el === null) return;
    const background = token(el, "--vr-bg-sunken", "#111");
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
      theme: { background, foreground: token(el, "--vr-fg", "#eee"), cursor: background },
      linkHandler: { activate: () => {} },
    });
    t.parser.registerOscHandler(OSC_LINK, () => true);
    t.open(el);
    term.current = t;
    written.current = 0;
    return () => {
      t.dispose();
      term.current = null;
    };
  }, []);

  useEffect(() => {
    const t = term.current;
    if (t === null) return;
    const fresh = terminal.end - written.current;
    if (fresh === 0) return;
    // Only what is new; when the screen lost the thread (it went back, or a piece is missing), write it all again.
    if (fresh > 0 && fresh <= terminal.text.length)
      t.write(terminal.text.slice(terminal.text.length - fresh));
    else {
      t.reset();
      t.write(terminal.text);
    }
    written.current = terminal.end;
  }, [terminal]);

  return <section ref={box} className="chat-terminal" aria-label={label} />;
}
