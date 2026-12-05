// When an agent's commands and file writes on its runner wait for a person, apart from the sandbox: the
// sandbox (on the runner) limits what the process reaches; this policy (the agent's, in its settings) decides
// when a person looks first. Two modes:
//   manual  every action asks, except the ones an "allow" rule covers;
//   auto    runs on its own inside the sandbox; asks for what deletes, what can't be read without running
//           and what a rule says to ask about; without a sandbox on the runner, asks as in manual.
// A delete the reader recognizes asks, in every mode and even with an "allow" rule, except behind a program
// it doesn't know (`eatmydata git clean -fdx`, `bundle exec git clean -fdx`), a family tracked in #180. A
// "deny" rule by prefix refuses without running, also inside `sh -c`, `sudo`, `xargs`, `find -exec`.
//
// The reader takes as read only what fits a closed grammar: simple commands whose program is named literally
// (with the wrappers it knows, each read by its table of options), pipelines, lists (`&&`, `||`, `;`), the
// shell's `if`/`for`/`while`/`case` and groups, redirections to files, plain variable assignments, `$(…)` whose
// text is read the same way, and a shell's literal `-c` text. Everything else is unread: it asks in every mode,
// and a deny rule refuses it. That covers a program name from a variable or a pattern, process
// substitution, the builtins that run text or change what a name runs (`eval`, `trap`, `alias`, `source`,
// `hash`, `exec`...), a function definition, an assignment the shell runs as code (`PS4`, `BASH_ENV`...), a
// shell whose code comes from a file, its input or a substitution, an unknown wrapper option and a command too
// long or too nested. A shell running a script file (`bash x.sh`, `source x`) is unread too, while `./x.sh` is a
// program. A backstop then looks at every word, inside quotes too: the name of a program that deletes (`rm`) or
// that a deny rule names never lets the command run. Not read, and so not caught: a name built at run time
// behind a program the reader doesn't know (`setarch x86_64 ${y}m -rf x`), and text bash evaluates as
// arithmetic (`(( x ))`, `let`, `printf -v`). Code passed inline to an interpreter (`python -c`) is opaque
// (Auto asks), and a script the agent wrote and runs (`python wipe.py`) is not read: the sandbox limits it.

import type { CommandApprovalMode, CommandRule, CommandRuleAction, CommandRuleKind } from "@vanr/contract";

export type { CommandRule };

export interface ApprovalPolicy {
  mode: CommandApprovalMode;
  rules: readonly CommandRule[];
  /** The runner's sandbox is on. Without it, `auto` asks. */
  sandboxed: boolean;
}

export interface CommandFacts {
  /** Each simple command, without its wrappers (`sudo`, `env`, `xargs`, `sh -c`...), in order. */
  commands: string[][];
  /** What deletes, in short text (`rm`, `find -delete`, `git clean`). */
  deletes: string[];
  /** What can't be read without running (`$(…)`, `eval`, `python -c`). */
  opaque: string[];
  /** What hides which program runs (also in `opaque`): asks in every mode, refused with a deny rule. */
  unread: string[];
}

export type AskWhy = "delete" | "opaque" | "rule" | "manual" | "unsandboxed";

export type Verdict =
  /** `unread`: part of the command wasn't read, so a deny rule may match a program the reader didn't see. */
  | { kind: "deny"; rule: CommandRule; unread?: string[] }
  | { kind: "ask"; why: AskWhy[]; deletes: string[]; opaque: string[] }
  | { kind: "run"; by: "auto" | "rule" };

/** Reading limits: a huge or too deeply nested command turns opaque instead of blowing up. */
const MAX_DEPTH = 6;
const MAX_COMMANDS = 500;

/** `glob`: the index of the word's first unquoted, unescaped pattern character (`*`, `?`, `[`, a `{` that expands), or -1. */
type Token = { t: "word"; v: string; dyn: boolean; glob: number } | { t: "op"; v: string };

interface Scan {
  tokens: Token[];
  /** Texts of `$(…)`, `` `…` `` and `<(…)`: they run as commands. */
  subs: string[];
}

const OPS = ["&&", "||", ";;", "|&", ">>", "<<<", "<<", "&>", "<>", ";", "&", "|", "\n", "(", ")", "<", ">"];

/** Reads up to the closing `)` (with nested quotes and parentheses). Returns the index after it. */
function closeParen(src: string, from: number): number {
  let depth = 1;
  let i = from;
  let quote: "'" | '"' | null = null;
  while (i < src.length) {
    const c = src[i];
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = null;
    } else if (c === "\\") i++;
    else if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i + 1;
    i++;
  }
  return src.length;
}

/**
 * A `{` expands only with an unquoted `,` or `..` at its own level before its own `}` (`HEAD@{0}` stays as it is).
 * As in bash, a `}` before the first comma is skipped (`{a},b}` expands to `a}` and `b`), an escaped or quoted `}`
 * or space doesn't end the word, and only bash's own separators end it: a no-break space stays in the word.
 */
function braceExpands(src: string, at: number): boolean {
  let depth = 0;
  let commas = 0;
  for (let j = at + 1; j < src.length; j++) {
    const d = src[j] as string;
    if (d === "\\") j++;
    else if (d === "'" || d === '"') j = quoteEnd(src, j);
    else if (d === "{") depth++;
    else if (d === "}") {
      if (depth > 0) depth--;
      else if (commas > 0) return true;
    } else if (/[ \t\n;&|<>()]/.test(d)) return false;
    else if (depth === 0 && (d === "," || (d === "." && src[j + 1] === "." && src[j + 2] !== "}"))) commas++;
  }
  return false;
}

/** A `[` is a pattern only with an unquoted `]` later in its word: `source[draft` stays as it is. */
function bracketCloses(src: string, at: number): boolean {
  for (let j = at + 1; j < src.length; j++) {
    const d = src[j] as string;
    if (d === "\\") j++;
    else if (d === "'" || d === '"') j = quoteEnd(src, j);
    else if (d === "]") return true;
    else if (/[ \t\n;&|<>()]/.test(d)) return false;
  }
  return false;
}

/** The index of the quote that closes the one at `at` (the end of the text when none does). */
function quoteEnd(src: string, at: number): number {
  let j = at + 1;
  while (j < src.length && src[j] !== src[at]) j += src[at] === '"' && src[j] === "\\" ? 2 : 1;
  return Math.min(j, src.length);
}

function scan(src: string): Scan {
  const tokens: Token[] = [];
  const subs: string[] = [];
  let word = "";
  let inWord = false;
  let dyn = false;
  let glob = -1;
  // Each `{` or `[` reads ahead to the end of its word; past 32 in one word, it counts as a pattern.
  let scans = 0;
  const flush = () => {
    if (inWord) tokens.push({ t: "word", v: word, dyn, glob });
    word = "";
    inWord = false;
    dyn = false;
    glob = -1;
    scans = 0;
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i] as string;
    // A comment starts only at the start of a word.
    if (c === "#" && !inWord) {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "\\") {
      if (src[i + 1] === "\n") {
        i += 2;
        continue;
      }
      word += src[i + 1] ?? "";
      inWord = true;
      i += 2;
      continue;
    }
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      const stop = end < 0 ? src.length : end;
      word += src.slice(i + 1, stop);
      inWord = true;
      i = stop + 1;
      continue;
    }
    if (c === '"') {
      i++;
      inWord = true;
      while (i < src.length && src[i] !== '"') {
        const d = src[i] as string;
        if (d === "\\" && i + 1 < src.length) {
          word += src[i + 1];
          i += 2;
        } else if (d === "$" && src[i + 1] === "(") {
          const end = closeParen(src, i + 2);
          subs.push(src.slice(i + 2, end - 1));
          dyn = true;
          i = end;
        } else if (d === "`") {
          const end = src.indexOf("`", i + 1);
          const stop = end < 0 ? src.length : end;
          subs.push(src.slice(i + 1, stop));
          dyn = true;
          i = stop + 1;
        } else {
          if (d === "$") dyn = true;
          word += d;
          i++;
        }
      }
      i++;
      continue;
    }
    if (c === "$" && src[i + 1] === "(") {
      const end = closeParen(src, i + 2);
      subs.push(src.slice(i + 2, end - 1));
      dyn = true;
      inWord = true;
      i = end;
      continue;
    }
    if (c === "`") {
      const end = src.indexOf("`", i + 1);
      const stop = end < 0 ? src.length : end;
      subs.push(src.slice(i + 1, stop));
      dyn = true;
      inWord = true;
      i = stop + 1;
      continue;
    }
    if ((c === "<" || c === ">") && src[i + 1] === "(") {
      flush();
      const end = closeParen(src, i + 2);
      subs.push(src.slice(i + 2, end - 1));
      tokens.push({ t: "word", v: "<(…)", dyn: true, glob: -1 });
      i = end;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      flush();
      i++;
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (op) {
      // `2>` and `2>&1`: the attached number belongs to the redirection, not a word.
      if ((op === ">" || op === ">>" || op === "<") && inWord && /^\d+$/.test(word)) {
        word = "";
        inWord = false;
      }
      flush();
      tokens.push({ t: "op", v: op });
      i += op.length;
      // `>&2`: the target is a descriptor.
      if ((op === ">" || op === "<") && src[i] === "&") i++;
      continue;
    }
    if (c === "$") dyn = true;
    const opens = c === "{" ? braceExpands : c === "[" ? bracketCloses : null;
    if (glob < 0 && (c === "*" || c === "?" || (opens && (++scans > 32 || opens(src, i)))))
      glob = word.length;
    word += c;
    inWord = true;
    i++;
  }
  flush();
  return { tokens, subs };
}

const REDIRECTS = new Set([">", ">>", "<", "<<", "<<<", "&>", "<>"]);
const SEPARATORS = new Set(["&&", "||", ";;", "|&", ";", "&", "|", "\n", "(", ")"]);
const RESERVED = new Set([
  "!",
  "{",
  "}",
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "do",
  "done",
  "while",
  "until",
  "case",
  "esac",
]);
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
/**
 * A shell: any word ending in `sh` (`sh`, `bash`, `rbash`, `dash`, `zsh`, `ksh`, `mksh`, `bash5.2`...) but `ssh`.
 * A script named `deploy.sh` is a program like any other: its interpreter comes from its first line.
 */
const isShell = (name: string) =>
  /^(?:[A-Za-z][\w-]*)?sh[\d.]*$/.test(name) && !/ssh[\d.]*$/.test(name) && name !== "hash";
const SHELL_LIKE = new Set(["fish", "busybox-sh"]);
/** Builtins that run text as code or change what a later name runs: what follows them isn't read. */
const CODE_BUILTINS = new Set([
  "eval",
  "trap",
  "alias",
  "source",
  ".",
  "hash",
  "exec",
  "enable",
  "builtin",
  "fc",
  "bind",
  "complete",
  "compgen",
  "mapfile",
  "readarray",
]);
/** Variables the shell runs or reads as code, and the ones that change how words split. */
const CODE_VARIABLES = new Set([
  "PS0",
  "PS1",
  "PS2",
  "PS3",
  "PS4",
  "PROMPT_COMMAND",
  "BASH_ENV",
  "ENV",
  "IFS",
]);
/** Builtins whose `NAME=value` operands are assignments. */
const DECLARERS = new Set(["export", "declare", "typeset", "local", "readonly"]);
/** An assignment the shell runs as code (`PS4='$(…)'`, `BASH_ENV=…`, an exported function), or null. */
const codeAssignment = (word: string) => {
  const name = /^([A-Za-z_][A-Za-z0-9_]*(?:%%)?)\+?=/.exec(word)?.[1];
  return name && (CODE_VARIABLES.has(name) || name.startsWith("BASH_FUNC_")) ? `${name}=` : null;
};
/** Interpreters and the options that carry code on the command line. */
const INLINE: Record<string, string[]> = {
  python: ["-c"],
  python2: ["-c"],
  python3: ["-c"],
  pypy: ["-c"],
  pypy3: ["-c"],
  node: ["-e", "--eval", "-p", "--print"],
  nodejs: ["-e", "--eval", "-p", "--print"],
  bun: ["-e", "--eval", "-p", "--print"],
  deno: ["eval"],
  perl: ["-e", "-E"],
  ruby: ["-e"],
  php: ["-r"],
  lua: ["-e"],
  osascript: ["-e"],
  pwsh: ["-c", "-command", "-Command"],
  powershell: ["-c", "-command", "-Command"],
  R: ["-e"],
  Rscript: ["-e"],
};

const base = (w: string) => w.slice(w.lastIndexOf("/") + 1);
const VERSION_FLAGS = new Set(["--version", "-V", "-v", "--help", "-h"]);

/**
 * A wrapper's options. `flags`: short letters without a value; `values`: short letters whose value is the rest of
 * the word or the next word (`-u root`, `-uroot`, `-Hu root`); `attached`: letters whose value is only the rest
 * of the word (`xargs -i{}`). The long names are without `--`: `long` without a value, `longValues` with one
 * (`--user root`, `--user=root`), `longOptional` with one only after `=`.
 */
interface Options {
  flags?: string;
  values?: string;
  attached?: string;
  long?: string[];
  longValues?: string[];
  longOptional?: string[];
}

/** The index of the wrapper's first operand, or `null` at an option the table doesn't know. */
function readOptions(argv: string[], at: number, o: Options): number | null {
  let i = at;
  while (i < argv.length) {
    const w = argv[i] as string;
    if (w === "--") return i + 1;
    if (!w.startsWith("-") || w === "-") return i;
    if (w.startsWith("--")) {
      const eq = w.indexOf("=");
      const name = w.slice(2, eq < 0 ? undefined : eq);
      if (o.longValues?.includes(name)) i += eq < 0 ? 2 : 1;
      else if (o.longOptional?.includes(name) || (eq < 0 && o.long?.includes(name))) i++;
      else return null;
      continue;
    }
    let step = 1;
    for (let k = 1; k < w.length; k++) {
      const c = w[k] as string;
      if (o.values?.includes(c)) {
        if (k === w.length - 1) step = 2;
        break;
      }
      if (o.attached?.includes(c)) break;
      if (!o.flags?.includes(c)) return null;
    }
    i += step;
  }
  return i;
}

/** The wrappers that run the rest of their words as a command; `operands` words after the options aren't it. */
const WRAPPERS: Record<string, Options & { operands?: number }> = {
  sudo: {
    flags: "AbEHiKklnPSsVve",
    values: "CDgpRrTtUu",
    long: [
      "askpass",
      "background",
      "bell",
      "edit",
      "help",
      "list",
      "login",
      "non-interactive",
      "preserve-groups",
      "remove-timestamp",
      "reset-timestamp",
      "set-home",
      "shell",
      "stdin",
      "validate",
      "version",
    ],
    longValues: [
      "chdir",
      "chroot",
      "close-from",
      "command-timeout",
      "group",
      "other-user",
      "prompt",
      "role",
      "type",
      "user",
    ],
    longOptional: ["preserve-env"],
  },
  doas: { flags: "nsL", values: "uC" },
  pkexec: { long: ["disable-internal-agent", "keep-cwd"], longValues: ["user"] },
  nice: { flags: "0123456789", values: "n", longValues: ["adjustment"] },
  ionice: {
    flags: "t",
    values: "cnpPu",
    long: ["ignore"],
    longValues: ["class", "classdata", "pid", "pgid", "uid"],
  },
  chrt: {
    flags: "abdfiomRrv",
    values: "TPD",
    long: [
      "all-tasks",
      "batch",
      "deadline",
      "fifo",
      "idle",
      "other",
      "rr",
      "reset-on-fork",
      "max",
      "verbose",
    ],
    longValues: ["sched-runtime", "sched-period", "sched-deadline"],
    operands: 1,
  },
  taskset: { flags: "ac", long: ["all-tasks", "cpu-list"], operands: 1 },
  nohup: {},
  setsid: { flags: "cfw", long: ["ctty", "fork", "wait"] },
  stdbuf: { values: "ioe", longValues: ["input", "output", "error"] },
  time: {
    flags: "pvaq",
    values: "fo",
    long: ["portability", "verbose", "append", "quiet"],
    longValues: ["format", "output"],
  },
  timeout: {
    flags: "v",
    values: "ks",
    long: ["preserve-status", "foreground", "verbose"],
    longValues: ["kill-after", "signal"],
    operands: 1,
  },
  xargs: {
    flags: "0rtpxo",
    values: "nIPdLsaE",
    attached: "ile",
    long: ["null", "no-run-if-empty", "verbose", "interactive", "exit", "open-tty", "show-limits"],
    longValues: ["max-args", "max-procs", "delimiter", "max-chars", "arg-file", "process-slot-var"],
    longOptional: ["replace", "max-lines", "eof"],
  },
  chroot: { long: ["skip-chdir"], longValues: ["userspec", "groups"], operands: 1 },
};

/** Wrappers whose options this reader doesn't follow: what they run is read as best it can, and it is unread. */
const UNFOLLOWED = new Set([
  "unshare",
  "nsenter",
  "strace",
  "ltrace",
  "fakeroot",
  "prlimit",
  "firejail",
  "bwrap",
  "systemd-run",
  "proot",
  "numactl",
  "cgexec",
  "schroot",
  "sg",
  "parallel",
  "setpriv",
  "capsh",
  "chpst",
  "start-stop-daemon",
]);

/** `-c cmd`, `-qc cmd`, `--command cmd`, `--command=cmd`: the command a `script`, `su` or `runuser` runs. */
function commandOption(argv: string[]): { text: string; dyn: number } | null {
  for (let k = 1; k < argv.length; k++) {
    const w = argv[k] as string;
    if (w.startsWith("--command=")) return { text: w.slice(10), dyn: k };
    if (w === "--command" || /^-[a-zA-Z]*c$/.test(w)) return { text: argv[k + 1] ?? "", dyn: k + 1 };
  }
  return null;
}

/** The shell's own options: letters without a value, and the ones whose value is the next word. */
const SHELL_FLAGS = "abefhiklmnprtuvxBCDEHPT";
const SHELL_VALUES = "oO";
const SHELL_LONG = new Set([
  "--login",
  "--noprofile",
  "--norc",
  "--posix",
  "--noediting",
  "--restricted",
  "--verbose",
  "--debugger",
  "--pretty-print",
]);
const SHELL_LONG_VALUES = new Set(["--rcfile", "--init-file"]);

interface Ctx {
  facts: CommandFacts;
  depth: number;
}

/** The reader can't tell which program runs: asks in every mode, and a deny rule refuses. */
function unread(ctx: Ctx, why: string) {
  ctx.facts.opaque.push(why);
  ctx.facts.unread.push(why);
}

/** Without the options, best effort: the first word that isn't one (for a wrapper the reader doesn't follow). */
const pastDashes = (argv: string[]) => {
  const k = argv.findIndex((w, i) => i > 0 && !w.startsWith("-"));
  return k < 0 ? argv.length : k;
};

function analyze(src: string, ctx: Ctx) {
  if (ctx.depth > MAX_DEPTH) {
    unread(ctx, "nested too deep");
    return;
  }
  const { tokens, subs } = scan(src);
  if (subs.length) ctx.facts.opaque.push("$(…)");
  if (tokens.some((t) => t.t === "word" && t.v === "<(…)")) unread(ctx, "process substitution");
  for (const s of subs) analyze(s, { ...ctx, depth: ctx.depth + 1 });
  let argv: string[] = [];
  let dyn: boolean[] = [];
  let glob: number[] = [];
  let i = 0;
  const end = () => {
    if (argv.length) simple(argv, dyn, glob, ctx);
    argv = [];
    dyn = [];
    glob = [];
  };
  while (i < tokens.length) {
    const tok = tokens[i] as Token;
    if (tok.t === "op") {
      if (REDIRECTS.has(tok.v)) {
        // The redirection's target is a file; `<<` is a heredoc, whose body the reader sees as command lines
        // (`cat <<EOF` with `rm` inside asks: errs on the safe side). A here-string's word is read the same way,
        // so `bash <<< 'rm -rf x'` shows the delete.
        const target = tokens[i + 1];
        if (tok.v === "<<<" && target?.t === "word") analyze(target.v, { ...ctx, depth: ctx.depth + 1 });
        i += 2;
        continue;
      }
      // `name() { …; }`: a function, which changes what that name runs from then on.
      if (tok.v === "(" && argv.length === 1 && tokens[i + 1]?.t === "op" && tokens[i + 1]?.v === ")")
        unread(ctx, "function definition");
      if (SEPARATORS.has(tok.v)) end();
      i++;
      continue;
    }
    if (argv.length === 0 && RESERVED.has(tok.v)) {
      i++;
      continue;
    }
    // `function f { …; }`: a function, which changes what that name runs from then on; the body is read too.
    if (argv.length === 0 && tok.v === "function") {
      unread(ctx, "function definition");
      i += 2;
      continue;
    }
    // `coproc cmd` and `coproc NAME { …; }`: what follows runs.
    if (argv.length === 0 && tok.v === "coproc") {
      const after = tokens[i + 2];
      i += after?.t === "word" && (after.v === "{" || after.v === "(") ? 2 : 1;
      continue;
    }
    argv.push(tok.v);
    dyn.push(tok.dyn);
    glob.push(tok.glob);
    i++;
  }
  end();
}

function simple(rawArgv: string[], rawDyn: boolean[], rawGlob: number[], ctx: Ctx) {
  const { facts } = ctx;
  if (facts.commands.length >= MAX_COMMANDS) {
    if (!facts.unread.includes("too many commands")) unread(ctx, "too many commands");
    return;
  }
  let at = 0;
  while (at < rawArgv.length && ASSIGN.test(rawArgv[at] as string)) {
    const code = codeAssignment(rawArgv[at] as string);
    if (code) unread(ctx, code);
    at++;
  }
  let argv = rawArgv.slice(at);
  let dyn = rawDyn.slice(at);
  let glob = rawGlob.slice(at);
  // Wrappers that run the rest as a command.
  let guard = 0;
  for (; guard < 20 && argv.length; guard++) {
    const name = base(argv[0] as string);
    let next: number | null = null;
    const spec = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : undefined;
    if (spec) {
      const k = readOptions(argv, 1, spec);
      if (k === null) unread(ctx, `${name} option`);
      next = (k ?? pastDashes(argv)) + (spec.operands ?? 0);
      if (name === "chroot" && next >= argv.length) unread(ctx, "chroot runs a shell");
    } else if (name === "env") {
      if (argv.some((w) => w === "-S" || /^-[a-zA-Z0-9]*S/.test(w) || w.startsWith("--split-string")))
        unread(ctx, "env -S");
      const o: Options = {
        flags: "i0v",
        values: "uCS",
        long: ["ignore-environment", "null", "debug"],
        longValues: ["unset", "chdir", "split-string"],
        longOptional: ["block-signal", "default-signal", "ignore-signal", "list-signal-handling"],
      };
      let k = readOptions(argv, 1, o);
      if (k === null) unread(ctx, "env option");
      k ??= pastDashes(argv);
      if (argv[k] === "-") k++;
      while (k < argv.length && ASSIGN.test(argv[k] as string)) {
        const code = codeAssignment(argv[k] as string);
        if (code) unread(ctx, code);
        k++;
      }
      next = k;
    } else if (name === "command") {
      const k = readOptions(argv, 1, { flags: "pvV" });
      // `command -v rm` asks how the shell would find `rm`: it runs nothing.
      if (k !== null && argv.slice(1, k).some((w) => /^-[pvV]*[vV][pvV]*$/.test(w))) return;
      if (k === null) unread(ctx, "command option");
      next = k ?? pastDashes(argv);
    } else if (name === "flock") {
      const c = commandOption(argv);
      if (c) {
        script(c.text, dyn[c.dyn] ?? true, ctx);
        return;
      }
      const k = readOptions(argv, 1, {
        flags: "sxeunoFv",
        values: "wE",
        long: ["shared", "exclusive", "unlock", "nonblock", "close", "no-fork", "verbose"],
        longValues: ["timeout", "wait", "conflict-exit-code"],
      });
      if (k === null) unread(ctx, "flock option");
      next = (k ?? pastDashes(argv)) + 1;
    } else if (name === "watch") {
      const k = readOptions(argv, 1, {
        flags: "tbegcxpr",
        values: "nq",
        attached: "d",
        long: [
          "no-title",
          "beep",
          "errexit",
          "chgexit",
          "color",
          "no-color",
          "exec",
          "precise",
          "no-rerun",
          "no-linewrap",
        ],
        longValues: ["interval", "equexit"],
        longOptional: ["differences"],
      });
      if (k === null) unread(ctx, "watch option");
      const from = k ?? pastDashes(argv);
      script(argv.slice(from).join(" "), dyn.slice(from).some(Boolean), ctx);
      return;
    } else if (name === "script" || name === "su" || name === "runuser") {
      // They run their `-c` command in a shell; without one, an interactive shell nothing here reads.
      const c = commandOption(argv);
      if (c) script(c.text, dyn[c.dyn] ?? true, ctx);
      else unread(ctx, `${name} runs a shell`);
      return;
    } else if (UNFOLLOWED.has(name)) {
      unread(ctx, `${name} runs a command`);
      next = pastDashes(argv);
    } else if (name === "busybox" && argv.length > 1) {
      if ((argv[1] as string).startsWith("-")) unread(ctx, "busybox option");
      next = pastDashes(argv);
    }
    if (next === null) break;
    if ((name === "sudo" || name === "doas") && next >= argv.length) unread(ctx, `${name} runs a shell`);
    argv = argv.slice(next);
    dyn = dyn.slice(next);
    glob = glob.slice(next);
  }
  if (guard >= 20) unread(ctx, "too many wrappers");
  if (!argv.length) return;
  // `{rm,-rf,x}` alone in the command position: bash expands it into the words `rm -rf x`.
  const brace = /^\{([^{}]*,[^{}]*)\}$/.exec(argv[0] as string);
  if (brace && !dyn[0]) {
    const parts = (brace[1] as string).split(",");
    argv = [...parts, ...argv.slice(1)];
    dyn = [...parts.map(() => false), ...dyn.slice(1)];
    glob = [...parts.map((p) => p.search(/[*?[]/)), ...glob.slice(1)];
    facts.opaque.push("brace expansion");
    simple(argv, dyn, glob, ctx);
    return;
  }
  const head = argv[0] as string;
  if (dyn[0] || head.includes("$")) {
    unread(ctx, "command name from a variable");
    facts.commands.push(argv);
    return;
  }
  // `/usr/bin/r[m]`, `r?`, `r{m,}`: the name comes from a pattern. "Deny" rules match through the pattern
  // (`commandMatches`); the rest asks, and the pattern is checked against the commands that delete.
  // `[` and `[[` are the test command, not a pattern.
  if (GLOB.test(head) && head !== "[" && head !== "[[") {
    unread(ctx, "command name from a pattern");
    facts.commands.push(argv);
    const pattern = globRegex(base(head));
    for (const d of DELETERS) if (pattern.test(d)) facts.deletes.push(d);
    return;
  }
  const name = base(head);
  facts.commands.push(argv);
  if (CODE_BUILTINS.has(name)) {
    unread(ctx, name);
    // What it would run is still read, so a delete in it shows on the card.
    script(argv.slice(1).join(" "), false, ctx);
    return;
  }
  if (DECLARERS.has(name))
    for (const w of argv.slice(1)) {
      const code = codeAssignment(w);
      if (code) unread(ctx, code);
    }
  if (isShell(name) || SHELL_LIKE.has(name)) {
    shell(name, argv, dyn, ctx);
    return;
  }
  const inline = Object.hasOwn(INLINE, name) ? INLINE[name] : undefined;
  if (inline) {
    const args = argv.slice(1);
    // `-c`, `-Bc`, `--eval=…`: the code comes on the command line.
    const code = args.some((w) =>
      inline.some(
        (f) =>
          w === f ||
          w.startsWith(`${f}=`) ||
          (/^-[A-Za-z]$/.test(f) && new RegExp(`^-[A-Za-z]*${f[1]}$`).test(w)),
      ),
    );
    // No file (or `-`): reads the code from its input (`curl … | python3`, heredoc).
    const stdin =
      args.includes("-") ||
      (!args.some((w) => !w.startsWith("-")) &&
        !(args.length > 0 && args.every((w) => VERSION_FLAGS.has(w))));
    if (code || stdin) {
      facts.opaque.push(code ? `${name} inline code` : `${name} reads its input`);
      return;
    }
  }
  if ((name === "awk" || name === "gawk" || name === "mawk") && argv.some((w) => w.includes("system(")))
    facts.opaque.push(`${name} system()`);
  if (name === "sed" || name === "gsed") {
    const run = sedRuns(argv.slice(1));
    if (run) {
      facts.opaque.push(`${name} runs a command`);
      // The text of the `e` command (and of `s///e`) is read like the rest: deleting there asks too.
      for (const text of run === true ? [] : run) script(text, false, ctx);
    }
  }
  deletes(name, argv, dyn, glob, ctx);
}

function script(text: string, dynamic: boolean, ctx: Ctx) {
  if (dynamic) unread(ctx, "script built at run time");
  analyze(text, { ...ctx, depth: ctx.depth + 1 });
}

/**
 * A shell: its options (`-e`, `-o errexit`, `--`), then with `-c` the first word left is the script, read when it
 * is literal. Anything else (a file, `/dev/stdin`, `<(…)`, its input, an option the reader doesn't know) is unread.
 */
function shell(name: string, argv: string[], dyn: boolean[], ctx: Ctx) {
  let c = false;
  let stdin = false;
  let i = 1;
  for (; i < argv.length; i++) {
    const w = argv[i] as string;
    if (w === "--" || w === "-") {
      if (w === "-") stdin = !c;
      i++;
      break;
    }
    if (w.startsWith("--")) {
      if (SHELL_LONG_VALUES.has(w)) i++;
      else if (!SHELL_LONG.has(w)) return unread(ctx, `${name} option`);
      continue;
    }
    if (!/^[-+]./.test(w)) break;
    let values = 0;
    for (const l of w.slice(1)) {
      if (l === "c" && w.startsWith("-")) c = true;
      else if (l === "s") stdin = true;
      else if (SHELL_VALUES.includes(l)) values++;
      else if (!SHELL_FLAGS.includes(l)) return unread(ctx, `${name} option`);
    }
    i += values;
  }
  if (c) {
    if (i >= argv.length) return unread(ctx, `${name} -c without a script`);
    return script(argv[i] as string, dyn[i] ?? true, ctx);
  }
  // No literal `-c`: the code comes from a file, `/dev/stdin`, a substitution or the input. None of it is read.
  unread(ctx, stdin || i >= argv.length ? `${name} reads its input` : `${name} runs a script file`);
}

const GLOB = /[*?[\]{}]/;

/** The name's pattern (`r[m]`, `r?`, `r{m,n}`) as a regular expression, to compare with names. */
function globRegex(pattern: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i] as string;
    if (c === "*") re += ".*";
    else if (c === "?") re += ".";
    else if (c === "[") {
      const end = pattern.indexOf("]", i + 2);
      if (end < 0) re += "\\[";
      else {
        const body = pattern
          .slice(i + 1, end)
          .replace(/^!/, "^")
          .replace(/\\/g, "\\\\");
        re += `[${body}]`;
        i = end;
      }
    } else if (c === "{") {
      const end = pattern.indexOf("}", i);
      if (end < 0) re += "\\{";
      else {
        re += `(?:${pattern
          .slice(i + 1, end)
          .split(",")
          .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join("|")})`;
        i = end;
      }
    } else re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  try {
    return new RegExp(`^${re}$`);
  } catch {
    return /^/;
  }
}

/** `git -c` keys that say which program git runs. */
const GIT_EXEC_KEYS =
  /^(core\.(sshcommand|pager|editor|fsmonitor|hookspath|askpass|gitproxy)|sequence\.editor|diff\.external|.*\.textconv|filter\..*|credential\..*helper|gpg\..*program|.*\.cmd|.*\.command|uploadpack\.packobjectshook|include\.path|includeif\..*)$/;

/**
 * Does the sed script run a command? GNU sed has the `e` command and the `e` flag of `s///`. Returns the
 * texts that become commands; `true` when the script comes from a file (`-f`) and can't be read; `null`
 * when it doesn't run anything. Errs on the side of asking.
 */
function sedRuns(args: string[]): string[] | true | null {
  const scripts: string[] = [];
  let explicit = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "-f" || a === "--file" || a.startsWith("--file=") || /^-[a-zA-Z]*f$/.test(a)) return true;
    if (a === "-e" || a === "--expression") {
      scripts.push(args[i + 1] ?? "");
      explicit = true;
      i++;
    } else if (a.startsWith("--expression=")) {
      scripts.push(a.slice(13));
      explicit = true;
    } else if (!a.startsWith("-") && !explicit) {
      scripts.push(a);
      explicit = true;
    }
  }
  const address = String.raw`(?:\d+|\$|\/(?:[^\/\\\n]|\\.)*\/)(?:~\d+)?`;
  const lead = String.raw`(?:^|[;\n{}])\s*(?:${address}(?:\s*,\s*${address})?)?\s*!?\s*`;
  const eCommand = new RegExp(`${lead}e(?:[ \\t]+([^\\n]*)|(?=;|}|\\n|$))`, "g");
  const sFlag = new RegExp(
    String.raw`${lead}s(.)(?:(?!\1)[^\\]|\\.)*\1((?:(?!\1)[^\\]|\\.)*)\1[gpiImMw0-9]*e`,
    "g",
  );
  const found: string[] = [];
  let runs = false;
  for (const t of scripts) {
    for (const m of t.matchAll(eCommand)) {
      runs = true;
      if (m[1]) found.push(m[1]);
    }
    for (const m of t.matchAll(sFlag)) {
      runs = true;
      if (m[2]) found.push(m[2]);
    }
  }
  return runs ? found : null;
}

const DELETERS = new Set([
  "rm",
  "rmdir",
  "unlink",
  "shred",
  "srm",
  "wipe",
  "trash",
  "trash-put",
  "trash-rm",
  "truncate",
]);

const GIT_VALUE_OPTIONS = [
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--attr-source",
  "--config-env",
  "--shallow-file",
];

/** The git subcommand, without the global options (`-C folder`, `-c key=value`); `at` is its index. */
function gitSub(argv: readonly string[]): { sub: string; rest: string[]; at: number } {
  let i = 1;
  while (i < argv.length) {
    const w = argv[i] as string;
    if (GIT_VALUE_OPTIONS.includes(w)) i += 2;
    else if (w.startsWith("-")) i++;
    else break;
  }
  return { sub: argv[i] ?? "", rest: argv.slice(i + 1), at: i };
}

/** `git -C . push` and `git --no-pager push` are `git push` for the rules. */
function gitNormal(argv: readonly string[]): readonly string[] {
  if (base(argv[0] ?? "") !== "git") return argv;
  const { sub, rest } = gitSub(argv);
  return sub ? [argv[0] as string, sub, ...rest] : argv;
}

function deletes(name: string, argv: string[], dyn: boolean[], glob: number[], ctx: Ctx) {
  const out = ctx.facts.deletes;
  const args = argv.slice(1);
  const has = (...flags: string[]) => args.some((a) => flags.includes(a));
  if (DELETERS.has(name)) {
    out.push(name);
    return;
  }
  if (name === "gio" && (args[0] === "trash" || args[0] === "remove")) out.push(`gio ${args[0]}`);
  if (name === "find") {
    if (has("-delete")) out.push("find -delete");
    // Every action runs: `find . -exec echo {} \; -exec git push \;` runs both.
    for (let x = 0; x < args.length; x++) {
      if (!["-exec", "-execdir", "-ok", "-okdir"].includes(args[x] as string)) continue;
      const tail = args.slice(x + 1);
      const stop = tail.findIndex((a) => a === ";" || a === "+");
      const sub = stop < 0 ? tail : tail.slice(0, stop);
      if (sub.length)
        simple(sub, dyn.slice(x + 2, x + 2 + sub.length), glob.slice(x + 2, x + 2 + sub.length), ctx);
      x += sub.length;
    }
    return;
  }
  if (name === "git") {
    const { sub, rest, at } = gitSub(argv);
    const aliases: string[] = [];
    for (let k = 1; k < at; k++) {
      const w = argv[k] as string;
      const env = w === "--config-env" || w.startsWith("--config-env=");
      if (w !== "-c" && !env) continue;
      const conf = w.startsWith("--config-env=") ? w.slice(13) : (argv[k + 1] ?? "");
      const eq = conf.indexOf("=");
      const key = (eq < 0 ? conf : conf.slice(0, eq)).toLowerCase();
      // `--config-env`'s value is the name of a variable: what it holds isn't on the command line.
      const value = env ? null : eq < 0 ? "" : conf.slice(eq + 1);
      // A key from a variable (`-c "$CFG"`) may name an alias or a program: what runs isn't known.
      if (dyn[w.includes("=") ? k : k + 1] && !/^[\w.-]+$/.test(key))
        unread(ctx, "git config from a variable");
      // An alias with `!` runs in the shell; the other keys say which program git calls.
      if (key.startsWith("alias.") && value?.trimStart().startsWith("!"))
        script(value.trimStart().slice(1), dyn[k + 1] ?? true, ctx);
      else if (key.startsWith("alias.")) aliases.push(key.slice(6));
      // Git runs the builtin closest to a mistyped subcommand (`cleab` runs `clean`).
      else if (key === "help.autocorrect") unread(ctx, "git autocorrect");
      else if (GIT_EXEC_KEYS.test(key)) ctx.facts.opaque.push(`git -c ${key}`);
    }
    // An option from a variable or a shell pattern (`git -[C] . clean`, `git -C $X`, `git -c k=$V`) can change
    // which word is the subcommand; a config value's pattern can't (every match keeps the `key=`).
    for (let k = 1; k < at; k++) {
      const w = argv[k] as string;
      const conf = argv[k - 1] === "-c" || argv[k - 1] === "--config-env";
      const g = glob[k] ?? 0;
      if (dyn[k] || (g >= 0 && !(conf && w.includes("=") && g > w.indexOf("="))))
        unread(ctx, "git option from a variable or a pattern");
    }
    // The subcommand from a variable or a pattern (`git [c]lean`), or an alias of that name set on the command
    // line, isn't the word that runs.
    if (dyn[at] || /[$`]/.test(sub) || GLOB.test(sub))
      unread(ctx, "git subcommand from a variable or a pattern");
    if (aliases.includes(sub.toLowerCase())) unread(ctx, "git alias");
    const r = (...flags: string[]) => rest.some((a) => flags.includes(a));
    const rShort = (letter: string) => rest.some((a) => /^-[a-zA-Z]+$/.test(a) && a.includes(letter));
    if (sub === "rm" || sub === "clean") out.push(`git ${sub}`);
    else if (sub === "reset" && r("--hard", "--merge", "--keep")) out.push("git reset --hard");
    else if ((sub === "branch" || sub === "tag") && (r("--delete") || rShort("d") || rShort("D")))
      out.push(`git ${sub} -d`);
    else if (sub === "stash" && (rest[0] === "drop" || rest[0] === "clear")) out.push(`git stash ${rest[0]}`);
    else if (sub === "worktree" && (rest[0] === "remove" || rest[0] === "prune"))
      out.push(`git worktree ${rest[0]}`);
    else if (
      sub === "push" &&
      (r("--delete", "--force", "--mirror", "--prune") ||
        rest.some(
          (a) => a.startsWith("--force") || (a.startsWith(":") && a.length > 1) || a.startsWith("+"),
        ) ||
        rShort("d") ||
        rShort("f"))
    )
      out.push("git push (delete or force)");
    else if ((sub === "checkout" || sub === "switch") && (r("--force", "--discard-changes") || rShort("f")))
      out.push(`git ${sub} --force`);
    // `git checkout .` and `git checkout ./a`: a path in place of the branch discards its changes.
    else if (
      sub === "restore" ||
      (sub === "checkout" &&
        rest.some((a) => a === "--" || a === "." || a === ":/" || a.startsWith("./") || a.startsWith("../")))
    )
      out.push(`git ${sub} (discards changes)`);
    return;
  }
  if (name === "rsync" && args.some((a) => a.startsWith("--delete") || a === "--remove-source-files"))
    out.push("rsync --delete");
  if (name === "mv" && args.at(-1) === "/dev/null") out.push("mv to /dev/null");
  if ((name === "docker" || name === "podman") && args.length) {
    const words = args.filter((a) => !a.startsWith("-"));
    const [a, b] = words;
    if (a === "rm" || a === "rmi" || b === "rm" || b === "prune" || (a === "system" && b === "prune"))
      out.push(`${name} ${words.slice(0, 2).join(" ")}`);
  }
  if (name === "kubectl" && args.includes("delete")) out.push("kubectl delete");
  if (name === "helm" && (args.includes("uninstall") || args.includes("delete"))) out.push("helm uninstall");
  if (name === "terraform" && (args.includes("destroy") || (args.includes("apply") && has("-destroy"))))
    out.push("terraform destroy");
  if (name === "npm" && args[0] === "unpublish") out.push("npm unpublish");
  if (name === "gh" && args.includes("delete")) out.push(`gh ${args[0] ?? ""} delete`);
  if (name === "aws" && args[0] === "s3" && (args[1] === "rm" || args[1] === "rb"))
    out.push(`aws s3 ${args[1]}`);
  if (name === "gsutil" && (args[0] === "rm" || args[0] === "rb")) out.push(`gsutil ${args[0]}`);
  if (name === "rclone" && ["delete", "deletefile", "purge", "rmdir", "rmdirs"].includes(args[0] ?? ""))
    out.push(`rclone ${args[0]}`);
  if (name === "dd" && args.some((a) => a.startsWith("of=/dev/"))) out.push("dd to a device");
  if (name === "mkfs" || name.startsWith("mkfs.")) out.push(name);
}

/**
 * Every word of the command, inside quotes and substitutions too, with the quotes and escapes taken out
 * (`'r''m'`, `"r"m`, `\rm` are `rm`): for the backstop, which doesn't need to know what runs what.
 */
export function wordsOf(src: string): string[] {
  return src
    .replace(/['"\\]/g, "")
    .split(/[\s;&|()<>`${}=,]+/)
    .filter(Boolean);
}

export function analyzeCommand(src: string): CommandFacts {
  const facts: CommandFacts = { commands: [], deletes: [], opaque: [], unread: [] };
  analyze(src, { facts, depth: 0 });
  // Backstop: a program that deletes named anywhere (an unknown wrapper, `setpriv rm -rf x`) asks as a delete.
  if (!facts.deletes.length) {
    const named = wordsOf(src)
      .map(base)
      .find((w) => DELETERS.has(w));
    if (named) facts.deletes.push(`${named} (named in the command)`);
  }
  facts.deletes = [...new Set(facts.deletes)];
  facts.opaque = [...new Set(facts.opaque)];
  facts.unread = [...new Set(facts.unread)];
  return facts;
}

const words = (s: string) => s.trim().split(/\s+/).filter(Boolean);

/**
 * A command rule matches the start of a simple command, word by word (`git push`). `exact`: a rule that names
 * a path (`/opt/x/tool`) matches only that path, not any program with the same name ("allow" grants nothing
 * by name alone; "deny" stays wide).
 */
function commandMatches(argv: readonly string[], prefix: string, exact = false): boolean {
  const head = base(argv[0] ?? "");
  const starts = (got: readonly string[], want: readonly string[]) =>
    want.length > 0 &&
    want.length <= got.length &&
    want.every((w, i) => {
      if (i > 0) return got[i] === w;
      if (exact && w.includes("/")) return normalizePath(argv[0] ?? "") === normalizePath(w);
      const name = base(w);
      // A name from a pattern (`/usr/bin/cur[l]`) matches the rule whose name the pattern reaches.
      return head === name || (GLOB.test(head) && globRegex(head).test(name));
    });
  const want = words(prefix);
  // As written, or without git's global options. An allow rule keeps its options (`allow git -C docs status`
  // allows only that folder); deny and ask drop them too, and so reach every `git … push`.
  return (
    starts(argv, want) ||
    starts(gitNormal(argv), want) ||
    (!exact && starts(gitNormal(argv), gitNormal(want)))
  );
}

export type PathFlavor = "posix" | "win32";

/**
 * A normalized path without touching the disk: `a/./b/../c` becomes `a/c`.
 * Under `"posix"` (default), backslashes remain literal filename characters; under `"win32"`,
 * backslashes are normalized to `/` and drive roots (`C:/`) are recognized as absolute.
 */
export function normalizePath(p: string, flavor: PathFlavor = "posix"): string {
  if (flavor === "posix") {
    const abs = p.startsWith("/");
    const out: string[] = [];
    for (const seg of p.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") {
        if (out.length && out.at(-1) !== "..") out.pop();
        else if (!abs) out.push("..");
      } else out.push(seg);
    }
    const s = out.join("/");
    return abs ? `/${s}` : s || ".";
  }
  const slash = p.replace(/\\/g, "/");
  const drive = /^[A-Za-z]:\//.exec(slash)?.[0];
  const abs = drive ? true : slash.startsWith("/");
  const body = drive ? slash.slice(drive.length) : slash;
  const out: string[] = [];
  for (const seg of body.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (out.length && out.at(-1) !== "..") out.pop();
      else if (!abs) out.push("..");
    } else out.push(seg);
  }
  const s = out.join("/");
  if (drive) return `${drive.toLowerCase()}${s}`;
  return abs ? `/${s}` : s || ".";
}

const isAbsoluteNormalized = (p: string, flavor: PathFlavor) =>
  flavor === "win32" ? p.startsWith("/") || /^[a-z]:\//.test(p) : p.startsWith("/");

/**
 * A path rule matches the folder or the file and everything under it. Relative is from the agent's folder;
 * absolute, from the allowed folders. Relative against absolute can't be compared without the disk: it
 * returns `unknown`, and the caller asks.
 */
function pathMatches(path: string, prefix: string, flavor: PathFlavor = "posix"): boolean | "unknown" {
  const p = normalizePath(path, flavor);
  const q = normalizePath(prefix, flavor);
  if (isAbsoluteNormalized(p, flavor) !== isAbsoluteNormalized(q, flavor)) return "unknown";
  if (q === "/" || q === ".") return true;
  if (flavor === "win32" && /^[a-z]:\/$/.test(q)) return p.startsWith(q);
  return p === q || p.startsWith(`${q}/`);
}

const ruleFor = (rules: readonly CommandRule[], kind: CommandRuleKind, action: CommandRuleAction) =>
  rules.filter((r) => r.kind === kind && r.action === action);

export function judgeCommand(command: string, policy: ApprovalPolicy): Verdict {
  const facts = analyzeCommand(command);
  const { rules, mode } = policy;
  const denying = ruleFor(rules, "command", "deny");
  for (const r of denying)
    if (facts.commands.some((c) => commandMatches(c, r.prefix))) return { kind: "deny", rule: r };
  // Backstop: the denied program named anywhere, read or not, as a word followed by the rule's other words.
  const all = wordsOf(command);
  for (const r of denying)
    if (all.some((_, k) => commandMatches(all.slice(k), r.prefix))) return { kind: "deny", rule: r };
  // What the reader didn't follow may hide a denied program: with a deny rule, refused.
  const [anyDeny] = denying;
  if (facts.unread.length && anyDeny) return { kind: "deny", rule: anyDeny, unread: facts.unread };
  const ask = (why: AskWhy[]): Verdict => ({
    kind: "ask",
    why,
    deletes: facts.deletes,
    opaque: facts.opaque,
  });
  if (facts.deletes.length) return ask(["delete"]);
  const asking = ruleFor(rules, "command", "ask");
  if (facts.commands.some((c) => asking.some((r) => commandMatches(c, r.prefix)))) return ask(["rule"]);
  // And it may hide a delete: it asks in every mode.
  if (facts.unread.length) return ask(["opaque"]);
  const allowing = ruleFor(rules, "command", "allow");
  if (
    !facts.opaque.length &&
    facts.commands.length > 0 &&
    facts.commands.every((c) => allowing.some((r) => commandMatches(c, r.prefix, true)))
  )
    return { kind: "run", by: "rule" };
  if (mode === "manual") return ask(["manual"]);
  if (!policy.sandboxed) return ask(["unsandboxed"]);
  if (facts.opaque.length) return ask(["opaque"]);
  return { kind: "run", by: "auto" };
}

/** `write_file` and `import_file`: the same policy, through the path rules. */
export function judgePath(path: string, policy: ApprovalPolicy, flavor: PathFlavor = "posix"): Verdict {
  const { rules, mode } = policy;
  const ask = (why: AskWhy[]): Verdict => ({ kind: "ask", why, deletes: [], opaque: [] });
  const hits = (action: CommandRuleAction) =>
    ruleFor(rules, "path", action).map((r) => [r, pathMatches(path, r.prefix, flavor)] as const);
  const deny = hits("deny");
  const sure = deny.find(([, m]) => m === true);
  if (sure) return { kind: "deny", rule: sure[0] };
  // A rule that can't be compared (relative against absolute): when in doubt, a person looks.
  if (deny.some(([, m]) => m === "unknown") || hits("ask").some(([, m]) => m !== false)) return ask(["rule"]);
  if (hits("allow").some(([, m]) => m === true)) return { kind: "run", by: "rule" };
  if (mode === "manual") return ask(["manual"]);
  // The runner applies the folders and the escalation paths in its own code, with or without a sandbox.
  return { kind: "run", by: "auto" };
}

/**
 * Screen control (only on the cloud computer): there is no command to read nor a path to compare, so the
 * command and path rules don't apply; the mode decides. In `auto` the isolated machine runs without asking;
 * in `manual` (or when the workspace requires approval) every action that changes the screen asks.
 */
export function judgeScreen(policy: ApprovalPolicy): Verdict {
  if (policy.mode === "manual") return { kind: "ask", why: ["manual"], deletes: [], opaque: [] };
  if (!policy.sandboxed) return { kind: "ask", why: ["unsandboxed"], deletes: [], opaque: [] };
  return { kind: "run", by: "auto" };
}
