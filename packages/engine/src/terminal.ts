// The live terminal of the agent's commands. The runner runs the command in a PTY of the size below, a
// person sees the raw transcript (colors, progress bars) in xterm.js, and the model reads the clean version:
// no escape sequences, and with what `\r` and `\b` erased already erased.

/** The PTY size: the same on the runner and on screen, so line breaks match. */
export const TERMINAL_SIZE = { cols: 120, rows: 30 } as const;

/** Cap of the raw transcript kept and shown per command (the start is dropped). */
export const TERMINAL_MAX = 256 * 1024;

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping escape sequences is the point
const OSC = /\x1b\][\s\S]*?(?:\x07|\x1b\\|$)/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping escape sequences is the point
const STRING_SEQ = /\x1b[P^_X][\s\S]*?(?:\x1b\\|$)/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping escape sequences is the point
const CSI = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping escape sequences is the point
const ESC2 = /\x1b(?:[()*+][0-9A-Za-z]|[ -/]*[0-~])/g;

// biome-ignore lint/suspicious/noControlCharactersInRegex: reading escape sequences is the point
const ERASE_LINE = /(?:\x1b\[|\x9b)([012]?)K/;

/**
 * A PTY transcript as text: strips escape sequences (color, cursor, title, link) and applies `\r` (back to
 * the start of the line, writing over it), `\b` (back one character) and erasing in the line (`ESC[K`,
 * `ESC[1K`, `ESC[2K`). Linear in the input's size; the result is never longer than it.
 */
export function plainTerminal(raw: string): string {
  // Split on the erases (the captured mode sits at the odd indexes), so no character of the text stands for one.
  const parts = raw.replace(OSC, "").replace(STRING_SEQ, "").split(ERASE_LINE);
  const out: string[] = [];
  let cells: string[] = [];
  let cursor = 0;
  // The first `blank` cells are already spaces: an erase only fills from there, so repeating one costs nothing.
  let blank = 0;
  const fill = (end: number) => {
    for (let k = blank; k < end; k++) cells[k] = " ";
    blank = Math.max(blank, end);
  };
  const cut = (at: number) => {
    cells.length = Math.min(cells.length, at);
    blank = Math.min(blank, cells.length);
  };
  parts.forEach((part, i) => {
    if (i % 2 === 1) {
      // 0: from the cursor to the end; 1: from the start through the cursor; 2: the whole line.
      if (part === "1") fill(cursor + 1);
      else cut(cursor);
      if (part === "2") fill(cursor);
      return;
    }
    for (const ch of part.replace(CSI, "").replace(ESC2, "")) {
      if (ch === "\n") {
        out.push(cells.join("").trimEnd());
        cells = [];
        cursor = 0;
        blank = 0;
      } else if (ch === "\r") cursor = 0;
      else if (ch === "\b") cursor = Math.max(0, cursor - 1);
      else if (ch === "\t" || !control(ch)) {
        if (cursor < blank) blank = cursor;
        cells[cursor++] = ch;
      }
    }
  });
  out.push(cells.join("").trimEnd());
  return out.join("\n");
}

/** A C0 or C1 control character (except tab), which the terminal doesn't draw. */
function control(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return c < 0x20 || (c >= 0x7f && c <= 0x9f);
}
