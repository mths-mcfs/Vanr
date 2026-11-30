// When an agent's commands and file writes on its runner wait for a person, apart from the sandbox: the
// sandbox (on the runner) limits what the process reaches; this policy (the agent's, in its settings) decides
// when a person looks first. Three modes:
//   manual  every action asks, except the ones an "allow" rule covers;
//   auto    runs on its own inside the sandbox; asks for what deletes, what can't be read without running
//           and what a rule says to ask about; without a sandbox on the runner, asks as in manual;
//   skip    nothing asks (the screen warns that only this reader checks the actions), except what deletes.
// A delete the reader recognizes asks, in every mode and even with an "allow" rule. A "deny" rule by prefix
// refuses without running, also inside `sh -c`, `sudo`, `xargs`, `find -exec`. The reader sees text, not what
// runs: a name built while the command runs (`r${u}m`) inside a form it reads is out of its reach, so on a
// runner without a sandbox, Manual is the full control.
//
// The reader takes as read only what fits a closed grammar: simple commands whose program is named literally
// (with the wrappers it knows, each read by its table of options), pipelines, lists (`&&`, `||`, `;`), the
// shell's `if`/`for`/`while`/`case` and groups, redirections to files, plain variable assignments, `$(…)` whose
// text is read the same way, and a shell's literal `-c` text. Everything else is unread: it asks in every mode,
// Skip included, and a deny rule refuses it. That covers a program name from a variable or a pattern, process
// substitution, the builtins that run text or change what a name runs (`eval`, `trap`, `alias`, `let`, `hash`,
// `exec`...), where bash evaluates a word as code (arithmetic, `${!x}`, `${a[x]}`, `[[ x -eq 0 ]]`, `printf -v`,
// `test -v`), a function definition, an assignment the shell runs as code (`PS4`, `BASH_ENV`...), a shell whose
// code comes from its input or a substitution, `xargs` whose program comes from its input, git and tar options
// that run a program, an unknown wrapper option and a command too long or too nested. A shell running a script
// file (`bash x.sh`, `source x`) is read as running that file (`./x.sh`). A backstop then looks at every word, inside quotes too: the name of a program that deletes
// or that a deny rule names never lets the command run. Code passed inline to an interpreter (`python -c`) is
// opaque (Auto asks), and a script the agent wrote and runs (`python wipe.py`) is not read: the sandbox limits it.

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
  /** What hides which program runs (also in `opaque`): asks even in Skip, refused with a deny rule. */
  unread: string[];
}

export type AskWhy = "delete" | "opaque" | "rule" | "manual" | "unsandboxed";

export type Verdict =
  /** `unread`: part of the command wasn't read, so a deny rule may match a program the reader didn't see. */
  | { kind: "deny"; rule: CommandRule; unread?: string[] }
  | { kind: "ask"; why: AskWhy[]; deletes: string[]; opaque: string[] }
  | { kind: "run"; by: "auto" | "skip" | "rule" };

/** Reading limits: a huge or too deeply nested command turns opaque instead of blowing up. */
const MAX_DEPTH = 6;
const MAX_COMMANDS = 500;

type Token = { t: "word"; v: string; dyn: boolean } | { t: "op"; v: string };

interface Scan {
  tokens: Token[];
  /** Texts of `$(…)`, `` `…` `` and `<(…)`: they run as commands. */
  subs: string[];
  /** Expansions outside single quotes where bash runs a word's text as code (`evaluatedAt`). */
  evaluated: string[];
}

const OPS = [
  "&&",
  "||",
  ";;",
  "|&",
  ">>",
  "<<<",
  "<<",
  "&>",
  "<>",
  ";",
  "&",
  "|",
  "\n",
  "((",
  "(",
  ")",
  "<",
  ">",
];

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

/** `${name}` and its `${name:-word}`, `${name#pattern}`... family: no part of it is evaluated as code. */
const PLAIN_EXPANSION =
  /^#?(?:[A-Za-z_]\w*|\d+|[@*#?$!-])(?:\[(?:[@*]|\d+)\])?(?:\}|:?[-=+?]|##?|%%?|\/|\^|,)/;
/** Numbers in arithmetic: decimal, `0xff`, `2#101`, and `$#`, `$?`, which only hold numbers. */
const NUMBERS = /\b0[xX][\da-fA-F]+\b|\b\d+#[\dA-Za-z@_]+|\$[#?]|\b\d+\b/g;

/**
 * At a `$` outside single quotes: does bash evaluate text as code here? Arithmetic on a name (`$((x))`, `$[x]`),
 * and every `${…}` outside the plain family (`${!x}`, `${x@P}`, `${a[x]}`, `${x:offset}`). A variable holding
 * `a[$(…)]` runs the `$(…)`.
 */
function evaluatedAt(src: string, i: number): string | null {
  const next = src[i + 1];
  if (next === "[") return "arithmetic";
  if (next === "{") return PLAIN_EXPANSION.test(src.slice(i + 2)) ? null : "text run as code";
  if (next !== "(" || src[i + 2] !== "(") return null;
  const body = src.slice(i + 3, closeParen(src, i + 2) - 2).replace(NUMBERS, "");
  return /[A-Za-z_$`]/.test(body) ? "arithmetic on a name" : null;
}

function scan(src: string): Scan {
  const tokens: Token[] = [];
  const subs: string[] = [];
  const evaluated: string[] = [];
  const evaluates = (at: number) => {
    const why = evaluatedAt(src, at);
    if (why) evaluated.push(why);
  };
  let word = "";
  let inWord = false;
  let dyn = false;
  const flush = () => {
    if (inWord) tokens.push({ t: "word", v: word, dyn });
    word = "";
    inWord = false;
    dyn = false;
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
    // `$'…'`: a backslash escapes the next character, `\'` included.
    if (c === "$" && src[i + 1] === "'") {
      let j = i + 2;
      while (j < src.length && src[j] !== "'") j += src[j] === "\\" ? 2 : 1;
      word += src.slice(i + 2, j);
      dyn = true;
      inWord = true;
      i = j + 1;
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
        if (d === "$") evaluates(i);
        if (d === "\\" && i + 1 < src.length) {
          word += src[i + 1];
          i += 2;
        } else if (d === "$" && src[i + 1] === "(") {
          const end = closeParen(src, i + 2);
          if (src[i + 2] !== "(") subs.push(src.slice(i + 2, end - 1));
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
    if (c === "$") evaluates(i);
    if (c === "$" && src[i + 1] === "(") {
      const end = closeParen(src, i + 2);
      // `$((…))` is arithmetic, not a command: `evaluatedAt` judges it.
      if (src[i + 2] !== "(") subs.push(src.slice(i + 2, end - 1));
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
      tokens.push({ t: "word", v: "<(…)", dyn: true });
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
    word += c;
    inWord = true;
    i++;
  }
  flush();
  return { tokens, subs, evaluated };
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
 * A shell, by its real names with an optional version (`bash5.2`, `ksh93`). A script named `deploy.sh` is a
 * program like any other (its interpreter comes from its first line), and so are `mosh` and `tsh`.
 */
const isShell = (name: string) =>
  /^(?:sh|ash|dash|bash|rbash|zsh|rzsh|ksh|rksh|mksh|pdksh|oksh|yash|posh|csh|tcsh)[\d.]*$/.test(name);
const SHELL_LIKE = new Set(["fish", "busybox-sh"]);
/** Builtins that run text as code or change what a later name runs: what follows them isn't read. */
const CODE_BUILTINS = new Set([
  "eval",
  "trap",
  "alias",
  "let",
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
/** Variables whose value a program runs as a command (git's ssh, pager and editor...): read as a script. */
const COMMAND_VARIABLES = new Set([
  "GIT_SSH_COMMAND",
  "GIT_SSH",
  "GIT_PAGER",
  "PAGER",
  "MANPAGER",
  "GIT_EDITOR",
  "GIT_SEQUENCE_EDITOR",
  "EDITOR",
  "VISUAL",
  "GIT_EXTERNAL_DIFF",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "SUDO_ASKPASS",
  "GIT_PROXY_COMMAND",
  "LESSOPEN",
  "LESSCLOSE",
]);
/** Builtins whose `NAME=value` operands are assignments. */
const DECLARERS = new Set(["export", "declare", "typeset", "local", "readonly"]);
/**
 * A file `bash FILE` or `source FILE` reads its input through: `-`, anything under /dev or /proc however it is
 * spelled (`//dev/stdin`, `../../dev/stdin`).
 */
const isStream = (file: string) =>
  file === "-" || /^(?:\/|(?:\.\.\/)+)(?:dev|proc)\//.test(normalizePath(file));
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
  "setarch",
  "linux32",
  "linux64",
  "i386",
  "x86_64",
  "uname26",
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

/** An assignment the shell runs as code (`PS4='$(…)'`, `BASH_ENV=…`, an exported function) or a program runs. */
function assignment(word: string, dynamic: boolean, ctx: Ctx) {
  const m = /^([A-Za-z_][A-Za-z0-9_]*(?:%%)?)\+?=/.exec(word);
  const name = m?.[1];
  if (!m || !name) return;
  if (CODE_VARIABLES.has(name) || name.startsWith("BASH_FUNC_")) unread(ctx, `${name}=`);
  else if (COMMAND_VARIABLES.has(name)) script(word.slice(m[0].length), dynamic, ctx);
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
  const { tokens, subs, evaluated } = scan(src);
  for (const why of evaluated) unread(ctx, why);
  // A here-doc body expands `$((x))` and `$(…)` past a `'`, which the lexer takes for a quote: every `$` and
  // backquote of the raw text is read again.
  if (/(?<!<)<<(?!<)/.test(src))
    for (let k = 0; k < src.length; k++) {
      const deeper = { ...ctx, depth: ctx.depth + 1 };
      if (src[k] === "`") {
        const end = src.indexOf("`", k + 1);
        if (end < 0) break;
        analyze(src.slice(k + 1, end), deeper);
        k = end;
      } else if (src[k] === "$") {
        const why = evaluatedAt(src, k);
        if (why) unread(ctx, why);
        if (src[k + 1] === "(" && src[k + 2] !== "(") {
          const end = closeParen(src, k + 2);
          analyze(src.slice(k + 2, end - 1), deeper);
          k = end - 1;
        }
      }
    }
  if (subs.length) ctx.facts.opaque.push("$(…)");
  if (tokens.some((t) => t.t === "word" && t.v === "<(…)")) unread(ctx, "process substitution");
  for (const s of subs) analyze(s, { ...ctx, depth: ctx.depth + 1 });
  let argv: string[] = [];
  let dyn: boolean[] = [];
  let i = 0;
  const end = () => {
    if (argv.length) simple(argv, dyn, ctx);
    argv = [];
    dyn = [];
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
      // `(( x ))` and `for (( … ))`: arithmetic, which runs the text a variable holds.
      if (tok.v === "((") {
        unread(ctx, "arithmetic");
        end();
        i++;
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
    i++;
  }
  end();
}

function simple(rawArgv: string[], rawDyn: boolean[], ctx: Ctx) {
  const { facts } = ctx;
  if (facts.commands.length >= MAX_COMMANDS) {
    if (!facts.unread.includes("too many commands")) unread(ctx, "too many commands");
    return;
  }
  let at = 0;
  while (at < rawArgv.length && ASSIGN.test(rawArgv[at] as string)) {
    assignment(rawArgv[at] as string, rawDyn[at] ?? true, ctx);
    at++;
  }
  let argv = rawArgv.slice(at);
  let dyn = rawDyn.slice(at);
  // Wrappers that run the rest as a command.
  let guard = 0;
  let afterXargs = false;
  let last = "";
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
        assignment(argv[k] as string, dyn[k] ?? true, ctx);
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
    } else if (name === "uv" && argv[1] === "run") {
      unread(ctx, "uv run runs a command");
      const k = argv.findIndex((w, j) => j > 1 && !w.startsWith("-"));
      next = k < 0 ? argv.length : k;
    } else if (name === "busybox" && argv.length > 1) {
      if ((argv[1] as string).startsWith("-")) unread(ctx, "busybox option");
      next = pastDashes(argv);
    }
    if (next === null) break;
    // `sudo -s`, `sudo -i`, `doas -s`: a shell; `sudo -k`, `-v` and `-l` run nothing.
    if (
      (name === "sudo" || name === "doas") &&
      next >= argv.length &&
      argv.slice(1).some((w) => w === "--shell" || w === "--login" || /^-[a-zA-Z]*[si]/.test(w))
    )
      unread(ctx, `${name} runs a shell`);
    // `xargs -I {} sh -c {}`: the words with the replacement string come from the input.
    const replace = name === "xargs" ? xargsReplace(argv.slice(1, next)) : null;
    afterXargs ||= name === "xargs";
    last = name;
    argv = argv.slice(next);
    dyn = dyn.slice(next).map((d, j) => d || (!!replace && (argv[j] as string).includes(replace)));
  }
  if (guard >= 20) unread(ctx, "too many wrappers");
  if (!argv.length) {
    // `xargs nice`: a wrapper with nothing after it runs the program the input names (a bare `xargs` runs `echo`).
    if (afterXargs && last !== "xargs") unread(ctx, "xargs runs a program from its input");
    return;
  }
  // `{rm,-rf,x}` alone in the command position: bash expands it into the words `rm -rf x`.
  const brace = /^\{([^{}]*,[^{}]*)\}$/.exec(argv[0] as string);
  if (brace && !dyn[0]) {
    const parts = (brace[1] as string).split(",");
    argv = [...parts, ...argv.slice(1)];
    dyn = [...parts.map(() => false), ...dyn.slice(1)];
    facts.opaque.push("brace expansion");
    simple(argv, dyn, ctx);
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
  // `source FILE` runs that file, as `./FILE` does; from the input or a substitution it is unread.
  if (name === "source" || name === ".") {
    const at = argv[1] === "--" ? 2 : 1;
    const file = argv[at];
    if (file === undefined || dyn[at] || isStream(file)) unread(ctx, `${name} reads its input`);
    return;
  }
  if (DECLARERS.has(name)) {
    // `declare -i n`: what is assigned to `n` from then on is arithmetic.
    if (argv.slice(1).some((w) => /^[-+][a-zA-Z]*i/.test(w))) unread(ctx, `${name} -i`);
    argv.slice(1).forEach((w, k) => {
      assignment(w, dyn[k + 1] ?? true, ctx);
    });
  }
  if (isShell(name) || SHELL_LIKE.has(name)) {
    shell(name, argv, dyn, ctx);
    return;
  }
  if (evaluatesText(name, argv.slice(1))) unread(ctx, `${name} evaluates text`);
  // A program that takes a command (`docker exec app bash -e -c '…'`): its shell's `-c` text is read.
  argv.forEach((w, k) => {
    if (k > 0 && isShell(base(w)) && (argv[k + 1] ?? "").startsWith("-"))
      shell(base(w), argv.slice(k), dyn.slice(k), ctx, true);
  });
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
  deletes(name, argv, dyn, ctx);
}

const ARITHMETIC_TESTS = new Set(["-eq", "-ne", "-lt", "-le", "-gt", "-ge"]);
const TAR_RUNS =
  /^--(?:checkpoint-action|to-command|use-compress-program|info-script|new-volume-script|rsh-command)/;

/**
 * Builtins and options that run a word's text as code: `test -v` and `[[ x -eq 0 ]]` (arithmetic on a name),
 * `printf -v` (assigns to a subscript), and tar's options that run a program.
 */
function evaluatesText(name: string, args: string[]): boolean {
  if ((name === "test" || name === "[" || name === "[[") && args.includes("-v")) return true;
  if (name === "[[")
    return args.some(
      (w, k) =>
        ARITHMETIC_TESTS.has(w) &&
        [args[k - 1], args[k + 1]].some((o) => !/^(?:-?\d+|\$[#?]|\$\{#\w+(?:\[[@*]\])?\})$/.test(o ?? "")),
    );
  if (name === "printf") return args[0]?.startsWith("-v") === true;
  if (name === "tar" || name === "gtar" || name === "bsdtar") {
    const end = args.indexOf("--");
    return args.slice(0, end < 0 ? undefined : end).some((w) => TAR_RUNS.test(w));
  }
  return false;
}

/** The replacement string of `xargs -I X`, `-iX`, `-i`, `--replace[=X]`, or null. */
function xargsReplace(opts: string[]): string | null {
  for (let k = 0; k < opts.length; k++) {
    const w = opts[k] as string;
    if (w === "--replace") return "{}";
    if (w.startsWith("--replace=")) return w.slice(10) || "{}";
    const m = /^-[0rtpxo]*([Ii])(.*)$/.exec(w);
    if (m) return m[2] || (m[1] === "I" ? (opts[k + 1] ?? null) : "{}");
  }
  return null;
}

function script(text: string, dynamic: boolean, ctx: Ctx) {
  if (dynamic) unread(ctx, "script built at run time");
  analyze(text, { ...ctx, depth: ctx.depth + 1 });
}

/**
 * A shell: its options (`-e`, `-o errexit`, `--`), then with `-c` the first word left is the script, read when it
 * is literal. A script file runs as `./file` would. The rest (`/dev/stdin`, `<(…)`, its input, a startup file, an
 * option the reader doesn't know) is unread. `nested`: a shell in another program's arguments, read for its `-c`;
 * an option it doesn't know means the word is that program's value (`rg -t sh -w x`), not a shell.
 */
function shell(name: string, argv: string[], dyn: boolean[], ctx: Ctx, nested = false) {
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
      if (SHELL_LONG_VALUES.has(w)) return unread(ctx, `${name} ${w}`);
      if (!SHELL_LONG.has(w)) return nested ? undefined : unread(ctx, `${name} option`);
      continue;
    }
    if (!/^[-+]./.test(w)) break;
    let values = 0;
    for (const l of w.slice(1)) {
      if (l === "c" && w.startsWith("-")) c = true;
      else if (l === "s") stdin = true;
      else if (SHELL_VALUES.includes(l)) values++;
      else if (!SHELL_FLAGS.includes(l)) return nested ? undefined : unread(ctx, `${name} option`);
    }
    i += values;
  }
  if (c) {
    if (i >= argv.length) return unread(ctx, `${name} -c without a script`);
    return script(argv[i] as string, dyn[i] ?? true, ctx);
  }
  // No `-c`: a script file isn't read, as `./file` isn't; its input, `/dev/stdin` or a substitution is unread.
  const file = argv[i];
  if (!nested && (stdin || file === undefined || dyn[i] || isStream(file)))
    unread(ctx, `${name} reads its input`);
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

/** The git subcommand, without the global options (`-C folder`, `-c key=value`). */
function gitSub(argv: string[]): { sub: string; rest: string[] } {
  let i = 1;
  while (i < argv.length) {
    const w = argv[i] as string;
    if (w === "-C" || w === "-c" || w === "--git-dir" || w === "--work-tree" || w === "--namespace") i += 2;
    else if (w.startsWith("-")) i++;
    else break;
  }
  return { sub: argv[i] ?? "", rest: argv.slice(i + 1) };
}

function deletes(name: string, argv: string[], dyn: boolean[], ctx: Ctx) {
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
      if (sub.length) simple(sub, dyn.slice(x + 2, x + 2 + sub.length), ctx);
      x += sub.length;
    }
    return;
  }
  if (name === "git") {
    for (let k = 1; k < argv.length - 1; k++) {
      if (argv[k] !== "-c") continue;
      const conf = argv[k + 1] as string;
      const eq = conf.indexOf("=");
      const key = (eq < 0 ? conf : conf.slice(0, eq)).toLowerCase();
      const value = eq < 0 ? "" : conf.slice(eq + 1);
      // An alias with `!` runs in the shell; the other keys say which program git calls.
      if (key.startsWith("alias.") && value.trimStart().startsWith("!"))
        script(value.trimStart().slice(1), dyn[k + 1] ?? true, ctx);
      else if (GIT_EXEC_KEYS.test(key)) {
        ctx.facts.opaque.push(`git -c ${key}`);
        // A hooks folder or an included file runs what it holds; the other keys hold a command, read as one.
        if (/^(?:core\.hookspath|include\.path|includeif\..*)$/.test(key)) unread(ctx, `git -c ${key}`);
        else script(value, dyn[k + 1] ?? true, ctx);
      }
    }
    const { sub, rest } = gitSub(argv);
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

/**
 * The text cut where a command ends (`;`, `&`, `|`, a newline, parentheses, redirections). Inside quotes only at a
 * newline or next to a space (`'cd x; rm y'`), so a pattern such as `'(o|a)'` stays whole.
 */
function commandParts(src: string): string[] {
  const parts: string[] = [];
  let quote = "";
  let from = 0;
  for (let i = 0; i < src.length; i++) {
    const c = src[i] as string;
    if (c === "\\" && quote !== "'") i++;
    else if (quote ? c === quote : c === "'" || c === '"') quote = quote ? "" : c;
    else if (/[;&|\n()<>]/.test(c) && (!quote || c === "\n" || /\s/.test(`${src[i - 1]}${src[i + 1]}`))) {
      parts.push(src.slice(from, i));
      from = i + 1;
    }
  }
  return [...parts, src.slice(from)];
}

/** The same words with `key=value` kept whole: `git -c a=b clean` reaches `gitSub` as git spells it. */
const wordsWithValues = (src: string) =>
  src
    .replace(/['"\\]/g, "")
    .split(/[\s;&|()<>`]+/)
    .filter(Boolean);

export function analyzeCommand(src: string): CommandFacts {
  const facts: CommandFacts = { commands: [], deletes: [], opaque: [], unread: [] };
  analyze(src, { facts, depth: 0 });
  // Backstop: a delete the reader knows, started anywhere (an unknown wrapper: `eatmydata git clean -fdx`,
  // `setpriv rm -rf x`), asks as a delete. Each word is read as a program, without following what it runs.
  // Each window stops at the end of its command: `git checkout -b x && git add .` is no checkout of files.
  if (!facts.deletes.length) {
    const found: CommandFacts = { commands: [], deletes: [], opaque: [], unread: [] };
    for (const part of commandParts(src))
      for (const all of [wordsOf(part), wordsWithValues(part)])
        for (let k = 0; k < all.length; k++)
          deletes(base(all[k] as string), all.slice(k, k + 200), [], { facts: found, depth: MAX_DEPTH });
    facts.deletes.push(...found.deletes.map((d) => `${d} (named in the command)`));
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
  const want = words(prefix);
  const head = base(argv[0] ?? "");
  // `git -C . push` and `git --no-pager push` are `git push` for the rule.
  const got =
    head === "git"
      ? (() => {
          const { sub, rest } = gitSub([...argv]);
          return sub ? ["git", sub, ...rest] : [...argv];
        })()
      : [...argv];
  if (!want.length || want.length > got.length) return false;
  return want.every((w, i) => {
    if (i > 0) return got[i] === w;
    if (exact && w.includes("/")) return normalizePath(argv[0] ?? "") === normalizePath(w);
    const name = base(w);
    // A name from a pattern (`/usr/bin/cur[l]`) matches the rule whose name the pattern reaches.
    return head === name || (GLOB.test(head) && globRegex(head).test(name));
  });
}

/** A normalized path without touching the disk: `a/./b/../c` becomes `a/c`; relative stays relative. */
export function normalizePath(p: string): string {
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

/**
 * A path rule matches the folder or the file and everything under it. Relative is from the agent's folder;
 * absolute, from the allowed folders. Relative against absolute can't be compared without the disk: it
 * returns `unknown`, and the caller asks.
 */
function pathMatches(path: string, prefix: string): boolean | "unknown" {
  const p = normalizePath(path);
  const q = normalizePath(prefix);
  if (p.startsWith("/") !== q.startsWith("/")) return "unknown";
  if (q === "/" || q === ".") return true;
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
  for (const all of [wordsOf(command), wordsWithValues(command)])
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
  // And it may hide a delete: even Skip asks.
  if (facts.unread.length) return ask(["opaque"]);
  if (mode === "skip") return { kind: "run", by: "skip" };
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
export function judgePath(path: string, policy: ApprovalPolicy): Verdict {
  const { rules, mode } = policy;
  const ask = (why: AskWhy[]): Verdict => ({ kind: "ask", why, deletes: [], opaque: [] });
  const hits = (action: CommandRuleAction) =>
    ruleFor(rules, "path", action).map((r) => [r, pathMatches(path, r.prefix)] as const);
  const deny = hits("deny");
  const sure = deny.find(([, m]) => m === true);
  if (sure) return { kind: "deny", rule: sure[0] };
  // A rule that can't be compared (relative against absolute): when in doubt, a person looks.
  if (deny.some(([, m]) => m === "unknown") || hits("ask").some(([, m]) => m !== false)) return ask(["rule"]);
  if (mode === "skip") return { kind: "run", by: "skip" };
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
  if (policy.mode === "skip") return { kind: "run", by: "skip" };
  if (policy.mode === "manual") return { kind: "ask", why: ["manual"], deletes: [], opaque: [] };
  if (!policy.sandboxed) return { kind: "ask", why: ["unsandboxed"], deletes: [], opaque: [] };
  return { kind: "run", by: "auto" };
}
