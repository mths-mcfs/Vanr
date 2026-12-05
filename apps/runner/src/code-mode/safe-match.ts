// Linear-time pattern matchers for Runner Local Code Mode (`glob` and `grep`).
// Uses dynamic programming for globs and a lockstep Thompson NFA simulation for regexes so
// caller-supplied patterns NEVER trigger catastrophic backtracking (ReDoS) on the runner host.

// ---------------------------------------------------------------------------
// 1. Linear-time DP glob matcher (`**`, `*`, `?`, `[abc]`, `[!abc]`, `{a,b}`)
// ---------------------------------------------------------------------------

type GlobToken =
  | { readonly kind: "starstar_dir" }
  | { readonly kind: "starstar" }
  | { readonly kind: "star" }
  | { readonly kind: "qmark" }
  | { readonly kind: "class"; readonly match: (ch: string) => boolean }
  | { readonly kind: "lit"; readonly ch: string };

/** Expands a single-level `{a,b}` brace group into concrete patterns (bounded to avoid blowup). */
function expandBraces(pattern: string): string[] {
  const open = pattern.indexOf("{");
  if (open === -1) return [pattern];
  const close = pattern.indexOf("}", open + 1);
  if (close === -1) return [pattern];
  const head = pattern.slice(0, open);
  const body = pattern.slice(open + 1, close);
  const tail = pattern.slice(close + 1);
  const alts = body.split(",");
  if (alts.length <= 1 || alts.length > 20) return [pattern];
  return alts.map((a) => `${head}${a}${tail}`);
}

function compileGlobClass(spec: string): (ch: string) => boolean {
  let negated = false;
  let i = 0;
  if (spec[0] === "!" || spec[0] === "^") {
    negated = true;
    i = 1;
  }
  const singles = new Set<string>();
  const ranges: [number, number][] = [];
  while (i < spec.length) {
    const c = spec[i] as string;
    if (i + 2 < spec.length && spec[i + 1] === "-") {
      const a = c.charCodeAt(0);
      const b = (spec[i + 2] as string).charCodeAt(0);
      ranges.push(a <= b ? [a, b] : [b, a]);
      i += 3;
    } else {
      singles.add(c);
      i += 1;
    }
  }
  return (ch: string): boolean => {
    if (ch === "/") return false;
    let hit = singles.has(ch);
    if (!hit && ranges.length > 0) {
      const code = ch.charCodeAt(0);
      for (const [lo, hi] of ranges) {
        if (code >= lo && code <= hi) {
          hit = true;
          break;
        }
      }
    }
    return negated ? !hit : hit;
  };
}

function tokenizeGlob(raw: string): GlobToken[] {
  const collapsed = raw.replace(/\*{2,}/g, "**").replace(/(\*\*\/)+/g, "**/");
  const tokens: GlobToken[] = [];
  let i = 0;
  while (i < collapsed.length) {
    const ch = collapsed[i] as string;
    if (ch === "*") {
      if (collapsed[i + 1] === "*") {
        if (collapsed[i + 2] === "/") {
          tokens.push({ kind: "starstar_dir" });
          i += 3;
        } else {
          tokens.push({ kind: "starstar" });
          i += 2;
        }
      } else {
        tokens.push({ kind: "star" });
        i += 1;
      }
    } else if (ch === "?") {
      tokens.push({ kind: "qmark" });
      i += 1;
    } else if (ch === "[") {
      const end = collapsed.indexOf("]", i + 1);
      if (end !== -1 && end > i + 1) {
        tokens.push({ kind: "class", match: compileGlobClass(collapsed.slice(i + 1, end)) });
        i = end + 1;
      } else {
        tokens.push({ kind: "lit", ch: "[" });
        i += 1;
      }
    } else {
      tokens.push({ kind: "lit", ch });
      i += 1;
    }
  }
  return tokens;
}

function matchGlobTokens(tokens: readonly GlobToken[], str: string): boolean {
  const n = str.length;
  let prev = new Uint8Array(n + 1);
  let next = new Uint8Array(n + 1);
  prev[0] = 1;

  for (const tok of tokens) {
    next.fill(0);
    switch (tok.kind) {
      case "starstar": {
        let seen = false;
        for (let i = 0; i <= n; i++) {
          if (prev[i]) seen = true;
          if (seen) next[i] = 1;
        }
        break;
      }
      case "starstar_dir": {
        // Matches empty string OR any sequence ending with `/`.
        let seen = false;
        for (let i = 0; i <= n; i++) {
          if (prev[i]) {
            seen = true;
            next[i] = 1;
          } else if (seen && i > 0 && str[i - 1] === "/") {
            next[i] = 1;
          }
        }
        break;
      }
      case "star": {
        let active = false;
        for (let i = 0; i <= n; i++) {
          if (prev[i]) active = true;
          if (active) next[i] = 1;
          if (i < n && str[i] === "/") active = false;
        }
        break;
      }
      case "qmark": {
        for (let i = 0; i < n; i++) {
          if (prev[i] && str[i] !== "/") next[i + 1] = 1;
        }
        break;
      }
      case "class": {
        for (let i = 0; i < n; i++) {
          if (prev[i] && tok.match(str[i] as string)) next[i + 1] = 1;
        }
        break;
      }
      case "lit": {
        for (let i = 0; i < n; i++) {
          if (prev[i] && str[i] === tok.ch) next[i + 1] = 1;
        }
        break;
      }
    }
    const tmp = prev;
    prev = next;
    next = tmp;
  }
  return prev[n] === 1;
}

/** Compiles a POSIX-like glob pattern (`**`, `*`, `?`, `[abc]`, `{a,b}`) into a guaranteed O(P*S) matcher. */
export function compileGlob(pattern: string): (relPosix: string) => boolean {
  const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/");
  const variants = expandBraces(normalized).map(tokenizeGlob);
  return (relPosix: string) => variants.some((tokens) => matchGlobTokens(tokens, relPosix));
}

// ---------------------------------------------------------------------------
// 2. Linear-time Thompson NFA regex matcher for `grep({ regex: true })`
// ---------------------------------------------------------------------------

const MAX_NFA_STATES = 1_024;
const MAX_REPEAT_BOUND = 200;

type CharPred = (code: number) => boolean;
type AnchorKind = "start" | "end" | "word" | "nonword";

type NfaState =
  | { readonly op: "match" }
  | { readonly op: "char"; readonly pred: CharPred; out: number }
  | { readonly op: "anchor"; readonly anchor: AnchorKind; out: number }
  | { readonly op: "split"; out1: number; out2: number };

type RegexAst =
  | { readonly kind: "empty" }
  | { readonly kind: "char"; readonly pred: CharPred }
  | { readonly kind: "anchor"; readonly anchor: AnchorKind }
  | { readonly kind: "seq"; readonly items: RegexAst[] }
  | { readonly kind: "alt"; readonly branches: RegexAst[] }
  | { readonly kind: "repeat"; readonly body: RegexAst; readonly min: number; readonly max: number | null };

const isWordCode = (c: number): boolean =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isDigitCode = (c: number): boolean => c >= 48 && c <= 57;
/** Matches full ECMAScript `\s` whitespace + line terminator code units (ECMA-262 §22.2.2.9.1). */
const isSpaceCode = (c: number): boolean =>
  c === 0x20 ||
  (c >= 0x09 && c <= 0x0d) ||
  c === 0xa0 ||
  c === 0x1680 ||
  (c >= 0x2000 && c <= 0x200a) ||
  c === 0x2028 ||
  c === 0x2029 ||
  c === 0x202f ||
  c === 0x205f ||
  c === 0x3000 ||
  c === 0xfeff;

function foldCode(code: number, caseSensitive: boolean): number {
  if (caseSensitive) return code;
  if (code >= 65 && code <= 90) return code + 32;
  if (code > 127) {
    const low = String.fromCharCode(code).toLowerCase();
    return low.length === 1 ? low.charCodeAt(0) : code;
  }
  return code;
}

function charLiteralPred(ch: string, caseSensitive: boolean): CharPred {
  const target = ch.charCodeAt(0);
  if (caseSensitive) return (c) => c === target;
  const low = foldCode(target, false);
  return (c) => c === target || foldCode(c, false) === low;
}

function shorthandPred(ch: string): CharPred | null {
  switch (ch) {
    case "d":
      return isDigitCode;
    case "D":
      return (c) => !isDigitCode(c);
    case "w":
      return isWordCode;
    case "W":
      return (c) => !isWordCode(c);
    case "s":
      return isSpaceCode;
    case "S":
      return (c) => !isSpaceCode(c);
    default:
      return null;
  }
}

class RegexParser {
  readonly #src: string;
  readonly #caseSensitive: boolean;
  #pos = 0;

  constructor(src: string, caseSensitive: boolean) {
    this.#src = src;
    this.#caseSensitive = caseSensitive;
  }

  parse(): RegexAst {
    const ast = this.#parseAlt();
    if (this.#pos < this.#src.length) {
      throw new Error(`Unexpected '${this.#src[this.#pos]}' at position ${this.#pos}`);
    }
    return ast;
  }

  #peek(): string | undefined {
    return this.#src[this.#pos];
  }

  #parseAlt(): RegexAst {
    const branches: RegexAst[] = [this.#parseSeq()];
    while (this.#peek() === "|") {
      this.#pos++;
      branches.push(this.#parseSeq());
    }
    return branches.length === 1 ? (branches[0] as RegexAst) : { kind: "alt", branches };
  }

  #parseSeq(): RegexAst {
    const items: RegexAst[] = [];
    while (this.#pos < this.#src.length) {
      const ch = this.#peek();
      if (ch === "|" || ch === ")") break;
      items.push(this.#parseQuantified());
    }
    if (items.length === 0) return { kind: "empty" };
    return items.length === 1 ? (items[0] as RegexAst) : { kind: "seq", items };
  }

  #parseQuantified(): RegexAst {
    const atom = this.#parseAtom();
    const ch = this.#peek();
    let min: number;
    let max: number | null;
    if (ch === "*") {
      this.#pos++;
      min = 0;
      max = null;
    } else if (ch === "+") {
      this.#pos++;
      min = 1;
      max = null;
    } else if (ch === "?") {
      this.#pos++;
      min = 0;
      max = 1;
    } else if (ch === "{") {
      const parsed = this.#tryParseBraceQuantifier();
      if (!parsed) return atom;
      min = parsed.min;
      max = parsed.max;
    } else {
      return atom;
    }
    if (atom.kind === "anchor") {
      throw new Error("Cannot apply quantifier to an anchor");
    }
    // Optional non-greedy modifier (`*?`, `+?`, `??`, `{m,n}?`) does not change boolean matchability.
    if (this.#peek() === "?") this.#pos++;
    return { kind: "repeat", body: atom, min, max };
  }

  #tryParseBraceQuantifier(): { min: number; max: number | null } | null {
    const save = this.#pos;
    this.#pos++; // skip `{`
    const m = /^(\d+)(,(\d*))?\}/.exec(this.#src.slice(this.#pos));
    if (!m) {
      this.#pos = save;
      return null;
    }
    const min = Number.parseInt(m[1] as string, 10);
    const hasComma = m[2] !== undefined;
    const max = hasComma ? (m[3] ? Number.parseInt(m[3], 10) : null) : min;
    if (max !== null && max < min) {
      throw new Error(`Invalid quantifier range {${min},${max}}`);
    }
    if (min > MAX_REPEAT_BOUND || (max !== null && max > MAX_REPEAT_BOUND)) {
      throw new Error(`Quantifier bound exceeds maximum of ${MAX_REPEAT_BOUND}`);
    }
    this.#pos += m[0].length;
    return { min, max };
  }

  #parseAtom(): RegexAst {
    const ch = this.#peek();
    if (ch === undefined) throw new Error("Unexpected end of pattern");
    if (ch === "*" || ch === "+" || ch === "?") {
      throw new Error(`Nothing to repeat at position ${this.#pos}`);
    }
    if (ch === "^") {
      this.#pos++;
      return { kind: "anchor", anchor: "start" };
    }
    if (ch === "$") {
      this.#pos++;
      return { kind: "anchor", anchor: "end" };
    }
    if (ch === ".") {
      this.#pos++;
      return { kind: "char", pred: (c) => c !== 10 && c !== 13 };
    }
    if (ch === "(") {
      this.#pos++;
      if (this.#peek() === "?") {
        const next = this.#src[this.#pos + 1];
        if (next === ":") {
          this.#pos += 2;
        } else if (next === "=" || next === "!") {
          throw new Error("Lookahead assertions are not supported in grep regex");
        } else if (next === "<") {
          const third = this.#src[this.#pos + 2];
          if (third === "=" || third === "!") {
            throw new Error("Lookbehind assertions are not supported in grep regex");
          }
          const endName = this.#src.indexOf(">", this.#pos + 2);
          if (endName === -1) throw new Error("Unterminated named group");
          this.#pos = endName + 1;
        } else {
          throw new Error(`Unsupported group construct '(?${next ?? ""}' in grep regex`);
        }
      }
      const inner = this.#parseAlt();
      if (this.#peek() !== ")") throw new Error("Unterminated group '('");
      this.#pos++;
      return inner;
    }
    if (ch === "[") {
      return this.#parseCharClass();
    }
    if (ch === "\\") {
      return this.#parseEscape();
    }
    this.#pos++;
    return { kind: "char", pred: charLiteralPred(ch, this.#caseSensitive) };
  }

  #parseEscape(): RegexAst {
    this.#pos++; // skip `\`
    if (this.#pos >= this.#src.length) throw new Error("Trailing backslash in regex");
    const ch = this.#src[this.#pos] as string;
    if (ch >= "1" && ch <= "9") {
      throw new Error("Backreferences are not supported in grep regex");
    }
    if (ch === "k") {
      throw new Error("Named backreferences are not supported in grep regex");
    }
    if (ch === "b") {
      this.#pos++;
      return { kind: "anchor", anchor: "word" };
    }
    if (ch === "B") {
      this.#pos++;
      return { kind: "anchor", anchor: "nonword" };
    }
    const short = shorthandPred(ch);
    if (short) {
      this.#pos++;
      return { kind: "char", pred: short };
    }
    const lit = this.#readEscapedChar();
    return { kind: "char", pred: charLiteralPred(lit, this.#caseSensitive) };
  }

  #readEscapedChar(): string {
    const ch = this.#src[this.#pos] as string;
    this.#pos++;
    switch (ch) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case "f":
        return "\f";
      case "v":
        return "\v";
      case "0":
        return "\0";
      case "x": {
        const hex = this.#src.slice(this.#pos, this.#pos + 2);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new Error("Invalid hex escape");
        this.#pos += 2;
        return String.fromCharCode(Number.parseInt(hex, 16));
      }
      case "u": {
        const hex = this.#src.slice(this.#pos, this.#pos + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error("Invalid unicode escape");
        this.#pos += 4;
        return String.fromCharCode(Number.parseInt(hex, 16));
      }
      default:
        return ch;
    }
  }

  #parseCharClass(): RegexAst {
    this.#pos++; // skip `[`
    let negated = false;
    if (this.#peek() === "^") {
      negated = true;
      this.#pos++;
    }
    const preds: CharPred[] = [];
    const readItem = (): { ch?: string; pred?: CharPred } => {
      if (this.#peek() === "\\") {
        this.#pos++;
        if (this.#pos >= this.#src.length) throw new Error("Unterminated character class");
        const c = this.#src[this.#pos] as string;
        const short = shorthandPred(c);
        if (short) {
          this.#pos++;
          return { pred: short };
        }
        return { ch: this.#readEscapedChar() };
      }
      const c = this.#src[this.#pos] as string;
      this.#pos++;
      return { ch: c };
    };

    let first = true;
    while (this.#pos < this.#src.length) {
      if (!first && this.#peek() === "]") {
        this.#pos++;
        const combined: CharPred = (code) => {
          let hit = false;
          for (const p of preds) {
            if (p(code)) {
              hit = true;
              break;
            }
          }
          return negated ? !hit : hit;
        };
        return { kind: "char", pred: combined };
      }
      first = false;
      const start = readItem();
      if (start.pred) {
        preds.push(start.pred);
        continue;
      }
      if (this.#peek() === "-" && this.#src[this.#pos + 1] !== "]" && this.#pos + 1 < this.#src.length) {
        this.#pos++; // skip `-`
        const end = readItem();
        if (end.pred || end.ch === undefined || start.ch === undefined) {
          throw new Error("Invalid character range in character class");
        }
        const lo = start.ch.charCodeAt(0);
        const hi = end.ch.charCodeAt(0);
        if (lo > hi) throw new Error("Range out of order in character class");
        if (this.#caseSensitive) {
          preds.push((c) => c >= lo && c <= hi);
        } else {
          const foldedSet = new Set<number>();
          for (let cp = lo; cp <= hi; cp++) foldedSet.add(foldCode(cp, false));
          preds.push((c) => (c >= lo && c <= hi) || foldedSet.has(foldCode(c, false)));
        }
      } else if (start.ch !== undefined) {
        preds.push(charLiteralPred(start.ch, this.#caseSensitive));
      }
    }
    throw new Error("Unterminated character class '['");
  }
}

interface Frag {
  readonly start: number;
  readonly outs: ((target: number) => void)[];
}

function buildNfa(ast: RegexAst): { states: NfaState[]; start: number } {
  const states: NfaState[] = [];
  const alloc = (state: NfaState): number => {
    if (states.length >= MAX_NFA_STATES) {
      throw new Error(`Regex pattern is too complex (exceeds ${MAX_NFA_STATES} NFA states)`);
    }
    states.push(state);
    return states.length - 1;
  };
  const patch = (outs: readonly ((t: number) => void)[], target: number) => {
    for (const fn of outs) fn(target);
  };

  const compile = (node: RegexAst): Frag => {
    switch (node.kind) {
      case "empty": {
        const s: NfaState = { op: "split", out1: -1, out2: -1 };
        const id = alloc(s);
        return {
          start: id,
          outs: [
            (t) => {
              s.out1 = t;
              s.out2 = t;
            },
          ],
        };
      }
      case "char": {
        const s: NfaState = { op: "char", pred: node.pred, out: -1 };
        const id = alloc(s);
        return {
          start: id,
          outs: [
            (t) => {
              s.out = t;
            },
          ],
        };
      }
      case "anchor": {
        const s: NfaState = { op: "anchor", anchor: node.anchor, out: -1 };
        const id = alloc(s);
        return {
          start: id,
          outs: [
            (t) => {
              s.out = t;
            },
          ],
        };
      }
      case "seq": {
        let frag = compile(node.items[0] as RegexAst);
        for (let i = 1; i < node.items.length; i++) {
          const next = compile(node.items[i] as RegexAst);
          patch(frag.outs, next.start);
          frag = { start: frag.start, outs: next.outs };
        }
        return frag;
      }
      case "alt": {
        let frag = compile(node.branches[0] as RegexAst);
        for (let i = 1; i < node.branches.length; i++) {
          const right = compile(node.branches[i] as RegexAst);
          const s: NfaState = { op: "split", out1: frag.start, out2: right.start };
          const id = alloc(s);
          frag = { start: id, outs: [...frag.outs, ...right.outs] };
        }
        return frag;
      }
      case "repeat": {
        const pieces: Frag[] = [];
        for (let i = 0; i < node.min; i++) pieces.push(compile(node.body));
        if (node.max === null) {
          const body = compile(node.body);
          const split: NfaState = { op: "split", out1: body.start, out2: -1 };
          const id = alloc(split);
          patch(body.outs, id);
          pieces.push({
            start: id,
            outs: [
              (t) => {
                split.out2 = t;
              },
            ],
          });
        } else {
          for (let i = node.min; i < node.max; i++) {
            const body = compile(node.body);
            const split: NfaState = { op: "split", out1: body.start, out2: -1 };
            const id = alloc(split);
            pieces.push({
              start: id,
              outs: [
                ...body.outs,
                (t) => {
                  split.out2 = t;
                },
              ],
            });
          }
        }
        if (pieces.length === 0) return compile({ kind: "empty" });
        let frag = pieces[0] as Frag;
        for (let i = 1; i < pieces.length; i++) {
          const next = pieces[i] as Frag;
          patch(frag.outs, next.start);
          frag = { start: frag.start, outs: next.outs };
        }
        return frag;
      }
    }
  };

  const frag = compile(ast);
  const matchId = alloc({ op: "match" });
  patch(frag.outs, matchId);
  return { states, start: frag.start };
}

function anchorPasses(anchor: AnchorKind, line: string, pos: number): boolean {
  switch (anchor) {
    case "start":
      return pos === 0;
    case "end":
      return pos === line.length;
    case "word":
    case "nonword": {
      const left = pos > 0 && isWordCode(line.charCodeAt(pos - 1));
      const right = pos < line.length && isWordCode(line.charCodeAt(pos));
      return anchor === "word" ? left !== right : left === right;
    }
  }
}

export interface SafeRegexMatcher {
  test(line: string): boolean;
  /** Runs the NFA in bounded chunks, calling `checkLive()` and yielding via `setImmediate` so long lines never stall cancellation/deadline handlers. */
  testAsync(line: string, checkLive: () => void): Promise<boolean>;
}

const NFA_CHECK_STEP_BUDGET = 8_192;
const NFA_YIELD_MS = 5;

function yieldOnce(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Compiles a regular expression into a guaranteed linear-time O(S * L) Thompson NFA matcher
 * with both synchronous (`test`) and chunked interruptible (`testAsync`) entrypoints.
 */
export function compileSafeRegexMatcher(pattern: string, caseSensitive: boolean): SafeRegexMatcher {
  const ast = new RegexParser(pattern, caseSensitive).parse();
  const { states, start } = buildNfa(ast);
  const stateCount = states.length;
  const vis = new Int32Array(stateCount);
  let gen = 0;

  const nextGen = (): number => {
    gen = (gen + 1) | 0;
    if (gen === 0) {
      vis.fill(0);
      gen = 1;
    }
    return gen;
  };

  const addClosure = (
    line: string,
    targetList: number[],
    stateId: number,
    pos: number,
    curGen: number,
    stack: number[],
  ): boolean => {
    stack.length = 0;
    stack.push(stateId);
    while (stack.length > 0) {
      const id = stack.pop() as number;
      if (id < 0 || vis[id] === curGen) continue;
      vis[id] = curGen;
      const st = states[id] as NfaState;
      if (st.op === "match") return true;
      if (st.op === "split") {
        stack.push(st.out2, st.out1);
      } else if (st.op === "anchor") {
        if (anchorPasses(st.anchor, line, pos)) stack.push(st.out);
      } else {
        targetList.push(id);
      }
    }
    return false;
  };

  const test = (line: string): boolean => {
    const n = line.length;
    let cur: number[] = [];
    let next: number[] = [];
    const stack: number[] = [];

    let g = nextGen();
    if (addClosure(line, cur, start, 0, g, stack)) return true;

    for (let pos = 0; pos < n; pos++) {
      const code = line.charCodeAt(pos);
      next.length = 0;
      g = nextGen();
      for (let i = 0; i < cur.length; i++) {
        const st = states[cur[i] as number] as NfaState & { op: "char" };
        if (st.pred(code)) {
          if (addClosure(line, next, st.out, pos + 1, g, stack)) return true;
        }
      }
      if (addClosure(line, next, start, pos + 1, g, stack)) return true;
      const tmp = cur;
      cur = next;
      next = tmp;
    }

    return false;
  };

  const testAsync = async (line: string, checkLive: () => void): Promise<boolean> => {
    checkLive();
    const n = line.length;
    let cur: number[] = [];
    let next: number[] = [];
    const stack: number[] = [];

    let g = nextGen();
    if (addClosure(line, cur, start, 0, g, stack)) return true;

    let workUnits = 0;
    let lastYield = performance.now();
    for (let pos = 0; pos < n; pos++) {
      workUnits += cur.length + 1;
      if (workUnits >= NFA_CHECK_STEP_BUDGET) {
        workUnits = 0;
        checkLive();
        if (performance.now() - lastYield >= NFA_YIELD_MS) {
          await yieldOnce();
          lastYield = performance.now();
          checkLive();
        }
      }
      const code = line.charCodeAt(pos);
      next.length = 0;
      g = nextGen();
      for (let i = 0; i < cur.length; i++) {
        const st = states[cur[i] as number] as NfaState & { op: "char" };
        if (st.pred(code)) {
          if (addClosure(line, next, st.out, pos + 1, g, stack)) return true;
        }
      }
      if (addClosure(line, next, start, pos + 1, g, stack)) return true;
      const tmp = cur;
      cur = next;
      next = tmp;
    }

    return false;
  };

  return { test, testAsync };
}

/**
 * Compiles a regular expression into a guaranteed linear-time O(S * L) Thompson NFA boolean matcher.
 * Rejects non-regular features (backreferences, lookarounds) and oversized state expansions.
 */
export function compileSafeRegex(pattern: string, caseSensitive: boolean): (line: string) => boolean {
  return compileSafeRegexMatcher(pattern, caseSensitive).test;
}
