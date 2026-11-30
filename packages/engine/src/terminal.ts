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
const ERASE_LINE = /(?:\x1b\[|\x9b)([012]?)K/g;
/** Marks for "erase to the end", "erase to the cursor" and "erase the line", in the private use area. */
const ERASE = ["\uE000", "\uE001", "\uE002"] as const;

/**
 * A PTY transcript as text: strips escape sequences (color, cursor, title, link) and applies `\r` (back to
 * the start of the line, writing over it) and `\b` (back one character). Linear in the input's size; the
 * result is never longer than it.
 */
export function plainTerminal(raw: string): string {
  // Erasing in the line (`ESC[K`, `ESC[1K`, `ESC[2K`) changes what shows: kept as a mark until the cells apply it.
  const text = raw
    .replace(OSC, "")
    .replace(STRING_SEQ, "")
    .replace(ERASE_LINE, (_, n: string) => ERASE[n === "" ? 0 : Number(n)] ?? "")
    .replace(CSI, "")
    .replace(ESC2, "");
  const out: string[] = [];
  for (const line of text.split("\n")) {
    let cells: string[] = [];
    let cursor = 0;
    for (const ch of line) {
      if (ch === "\r") cursor = 0;
      else if (ch === "\b") cursor = Math.max(0, cursor - 1);
      else if (ch === ERASE[0]) cells.length = Math.min(cells.length, cursor);
      else if (ch === ERASE[1]) for (let k = 0; k < cursor; k++) cells[k] = " ";
      else if (ch === ERASE[2]) cells = Array.from({ length: cursor }, () => " ");
      else if (ch === "\t" || !control(ch)) cells[cursor++] = ch;
    }
    out.push(cells.join("").trimEnd());
  }
  return out.join("\n");
}

/** A C0 or C1 control character (except tab), which the terminal doesn't draw. */
function control(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return c < 0x20 || (c >= 0x7f && c <= 0x9f);
}
