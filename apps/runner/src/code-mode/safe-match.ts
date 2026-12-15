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
  | { readonly kind: "class"; readonly match: (code: number) => boolean }
  | { readonly kind: "lit"; readonly code: number; readonly ch: string };

const SLASH_CODE = 47;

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

function compileGlobClass(spec: string): (code: number) => boolean {
  let negated = false;
  let i = 0;
  if (spec[0] === "!" || spec[0] === "^") {
    negated = true;
    i = 1;
  }
  const singles = new Set<number>();
  const ranges: [number, number][] = [];
  while (i < spec.length) {
    const c = spec[i] as string;
    if (i + 2 < spec.length && spec[i + 1] === "-") {
      const a = c.charCodeAt(0);
      const b = (spec[i + 2] as string).charCodeAt(0);
      ranges.push(a <= b ? [a, b] : [b, a]);
      i += 3;
    } else {
      singles.add(c.charCodeAt(0));
      i += 1;
    }
  }
  return (code: number): boolean => {
    if (code === SLASH_CODE) return false;
    let hit = singles.has(code);
    if (!hit && ranges.length > 0) {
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
        tokens.push({ kind: "lit", code: 91, ch: "[" });
        i += 1;
      }
    } else {
      tokens.push({ kind: "lit", code: ch.charCodeAt(0), ch });
      i += 1;
    }
  }
  return tokens;
}

function tokensToLiteral(tokens: readonly GlobToken[], start: number, end: number): string {
  let out = "";
  for (let i = start; i < end; i++) {
    out += (tokens[i] as GlobToken & { kind: "lit" }).ch;
  }
  return out;
}

function compileGlobVariant(tokens: readonly GlobToken[]): (str: string) => boolean {
  const wildIndices: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if ((tokens[i] as GlobToken).kind !== "lit") wildIndices.push(i);
  }

  // Exact literal path (e.g. `src/index.ts`).
  if (wildIndices.length === 0) {
    const exact = tokensToLiteral(tokens, 0, tokens.length);
    return (s) => s === exact;
  }

  // Single wildcard fast paths (`*`, `*.ext`, `dir/*.ext`, `**/file`, `prefix/**`, `**`).
  if (wildIndices.length === 1) {
    const w = wildIndices[0] as number;
    const tok = tokens[w] as GlobToken;
    const prefix = tokensToLiteral(tokens, 0, w);
    const suffix = tokensToLiteral(tokens, w + 1, tokens.length);
    const pLen = prefix.length;
    const sLen = suffix.length;

    if (tok.kind === "starstar") {
      if (pLen === 0 && sLen === 0) return () => true;
      const minLen = pLen + sLen;
      return (s) =>
        s.length >= minLen && (pLen === 0 || s.startsWith(prefix)) && (sLen === 0 || s.endsWith(suffix));
    }

    if (tok.kind === "starstar_dir") {
      if (pLen === 0 && sLen === 0) return (s) => s.length === 0 || s.endsWith("/");
      return (s) => {
        const pos = s.length - sLen;
        if (pos < pLen) return false;
        if (pLen > 0 && !s.startsWith(prefix)) return false;
        if (sLen > 0 && !s.endsWith(suffix)) return false;
        return pos === pLen || s.charCodeAt(pos - 1) === SLASH_CODE;
      };
    }

    if (tok.kind === "star") {
      if (pLen === 0 && !suffix.includes("/")) {
        return sLen === 0 ? (s) => !s.includes("/") : (s) => s.endsWith(suffix) && !s.includes("/");
      }
      return (s) => {
        const midEnd = s.length - sLen;
        if (midEnd < pLen) return false;
        if (pLen > 0 && !s.startsWith(prefix)) return false;
        if (sLen > 0 && !s.endsWith(suffix)) return false;
        const slash = s.indexOf("/", pLen);
        return slash === -1 || slash >= midEnd;
      };
    }
  }

  // Two-wildcard fast paths (`**/*.ext`, `prefix/**/*.ext`, `prefix/**/name*.ext`, `*sub*`).
  if (wildIndices.length === 2) {
    const w1 = wildIndices[0] as number;
    const w2 = wildIndices[1] as number;
    const t1 = tokens[w1] as GlobToken;
    const t2 = tokens[w2] as GlobToken;

    if (t1.kind === "starstar_dir" && t2.kind === "star") {
      const prefix = tokensToLiteral(tokens, 0, w1);
      const segPrefix = tokensToLiteral(tokens, w1 + 1, w2);
      const segSuffix = tokensToLiteral(tokens, w2 + 1, tokens.length);
      if (!segPrefix.includes("/") && !segSuffix.includes("/")) {
        const pLen = prefix.length;
        const spLen = segPrefix.length;
        const ssLen = segSuffix.length;
        if (pLen === 0 && spLen === 0) {
          return ssLen === 0 ? () => true : (s) => s.endsWith(segSuffix);
        }
        const minSeg = spLen + ssLen;
        return (s) => {
          if (s.length < pLen + minSeg) return false;
          if (pLen > 0 && !s.startsWith(prefix)) return false;
          if (ssLen > 0 && !s.endsWith(segSuffix)) return false;
          const segStart = Math.max(pLen, s.lastIndexOf("/") + 1);
          if (s.length - segStart < minSeg) return false;
          return spLen === 0 || s.startsWith(segPrefix, segStart);
        };
      }
    } else if (t1.kind === "star" && t2.kind === "star") {
      const prefix = tokensToLiteral(tokens, 0, w1);
      const mid = tokensToLiteral(tokens, w1 + 1, w2);
      const suffix = tokensToLiteral(tokens, w2 + 1, tokens.length);
      if (!mid.includes("/")) {
        const pLen = prefix.length;
        const mLen = mid.length;
        const sLen = suffix.length;
        return (s) => {
          const midEnd = s.length - sLen;
          if (midEnd - pLen < mLen) return false;
          if (pLen > 0 && !s.startsWith(prefix)) return false;
          if (sLen > 0 && !s.endsWith(suffix)) return false;
          const slash = s.indexOf("/", pLen);
          if (slash !== -1 && slash < midEnd) return false;
          if (mLen === 0) return true;
          const idx = s.indexOf(mid, pLen);
          return idx !== -1 && idx + mLen <= midEnd;
        };
      }
    }
  }

  // Merge adjacent literal tokens into runs and peel head/tail literal guards for O(1) prefix/suffix rejection.
  type MergedToken = GlobToken | { readonly kind: "lits"; readonly text: string };
  const merged: MergedToken[] = [];
  for (let i = 0; i < tokens.length; ) {
    const tok = tokens[i] as GlobToken;
    if (tok.kind === "lit") {
      let j = i + 1;
      while (j < tokens.length && (tokens[j] as GlobToken).kind === "lit") j++;
      if (j - i === 1) {
        merged.push(tok);
      } else {
        merged.push({ kind: "lits", text: tokensToLiteral(tokens, i, j) });
      }
      i = j;
    } else {
      merged.push(tok);
      i++;
    }
  }

  let headLit = "";
  let tailLit = "";
  let midStart = 0;
  let midEnd = merged.length;
  const firstTok = merged[0];
  if (firstTok && (firstTok.kind === "lit" || firstTok.kind === "lits")) {
    headLit = firstTok.kind === "lit" ? firstTok.ch : firstTok.text;
    midStart = 1;
  }
  const lastTok = midEnd > midStart ? merged[midEnd - 1] : undefined;
  if (lastTok && (lastTok.kind === "lit" || lastTok.kind === "lits")) {
    tailLit = lastTok.kind === "lit" ? lastTok.ch : lastTok.text;
    midEnd--;
  }
  const midTokens = merged.slice(midStart, midEnd);
  const hLen = headLit.length;
  const tLen = tailLit.length;
  const minTotal = hLen + tLen;

  // General linear-time DP matcher with reusable scratch buffers (zero per-path allocations).
  let prevBuf = new Uint8Array(128);
  let nextBuf = new Uint8Array(128);
  return (str: string): boolean => {
    const n = str.length;
    if (n < minTotal) return false;
    if (hLen > 0 && !str.startsWith(headLit)) return false;
    if (tLen > 0 && !str.endsWith(tailLit)) return false;

    const endPos = n - tLen;
    const needed = endPos + 1;
    if (needed > prevBuf.length) {
      let cap = prevBuf.length;
      while (cap < needed) cap *= 2;
      prevBuf = new Uint8Array(cap);
      nextBuf = new Uint8Array(cap);
    }
    let prev = prevBuf;
    let next = nextBuf;
    prev.fill(0, hLen, needed);
    prev[hLen] = 1;

    for (let t = 0; t < midTokens.length; t++) {
      const tok = midTokens[t] as MergedToken;
      next.fill(0, hLen, needed);
      let any = false;
      switch (tok.kind) {
        case "starstar": {
          let seen = false;
          for (let i = hLen; i <= endPos; i++) {
            if (prev[i]) seen = true;
            if (seen) {
              next[i] = 1;
              any = true;
            }
          }
          break;
        }
        case "starstar_dir": {
          // Matches empty string OR any sequence ending with `/`.
          let seen = false;
          for (let i = hLen; i <= endPos; i++) {
            if (prev[i]) {
              seen = true;
              next[i] = 1;
              any = true;
            } else if (seen && i > 0 && str.charCodeAt(i - 1) === SLASH_CODE) {
              next[i] = 1;
              any = true;
            }
          }
          break;
        }
        case "star": {
          let active = false;
          for (let i = hLen; i <= endPos; i++) {
            if (prev[i]) active = true;
            if (active) {
              next[i] = 1;
              any = true;
            }
            if (i < endPos && str.charCodeAt(i) === SLASH_CODE) active = false;
          }
          break;
        }
        case "qmark": {
          for (let i = hLen; i < endPos; i++) {
            if (prev[i] && str.charCodeAt(i) !== SLASH_CODE) {
              next[i + 1] = 1;
              any = true;
            }
          }
          break;
        }
        case "class": {
          for (let i = hLen; i < endPos; i++) {
            if (prev[i] && tok.match(str.charCodeAt(i))) {
              next[i + 1] = 1;
              any = true;
            }
          }
          break;
        }
        case "lit": {
          for (let i = hLen; i < endPos; i++) {
            if (prev[i] && str.charCodeAt(i) === tok.code) {
              next[i + 1] = 1;
              any = true;
            }
          }
          break;
        }
        case "lits": {
          const text = tok.text;
          const maxI = endPos - text.length;
          for (let i = hLen; i <= maxI; i++) {
            if (prev[i] && str.startsWith(text, i)) {
              next[i + text.length] = 1;
              any = true;
            }
          }
          break;
        }
      }
      if (!any) return false;
      const tmp = prev;
      prev = next;
      next = tmp;
    }
    return prev[endPos] === 1;
  };
}

/** Compiles a POSIX-like glob pattern (`**`, `*`, `?`, `[abc]`, `{a,b}`) into a guaranteed O(P*S) matcher. */
export function compileGlob(pattern: string): (relPosix: string) => boolean {
  const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/");
  const matchers = expandBraces(normalized).map((v) => compileGlobVariant(tokenizeGlob(v)));
  if (matchers.length === 1) return matchers[0] as (relPosix: string) => boolean;
  return (relPosix: string) => {
    for (let i = 0; i < matchers.length; i++) {
      if ((matchers[i] as (s: string) => boolean)(relPosix)) return true;
    }
    return false;
  };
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
  | { readonly kind: "char"; readonly pred: CharPred; readonly literal?: string }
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
    return { kind: "char", pred: charLiteralPred(ch, this.#caseSensitive), literal: ch };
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
    return { kind: "char", pred: charLiteralPred(lit, this.#caseSensitive), literal: lit };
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
  readonly stateCount: number;
  test(line: string): boolean;
  /** Runs the NFA in bounded chunks, calling `checkLive()` and yielding via `setImmediate` so long lines never stall cancellation/deadline handlers. */
  testAsync(line: string, checkLive: () => void): Promise<boolean>;
  /** Sound literal prefilter on a full file or line; returning false guarantees no match in `text`. */
  mayMatchText(text: string): boolean;
}

const NFA_CHECK_STEP_BUDGET = 8_192;
const NFA_YIELD_MS = 5;
const MAX_PREFILTER_ALTS = 16;
const MAX_PREFILTER_REPEAT = 32;
const MAX_PREFILTER_LITERAL_CHARS = 128;

interface LiteralInfo {
  readonly exact: string | null;
  readonly prefix: string;
  readonly suffix: string;
  readonly anyOf: readonly string[] | null;
}

function commonPrefix(a: string, b: string): string {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return a.slice(0, i);
}

function commonSuffix(a: string, b: string): string {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a.charCodeAt(a.length - 1 - i) === b.charCodeAt(b.length - 1 - i)) i++;
  return i === 0 ? "" : a.slice(a.length - i);
}

function minLiteralLength(list: readonly string[]): number {
  let min = Number.POSITIVE_INFINITY;
  for (let i = 0; i < list.length; i++) {
    const len = (list[i] as string).length;
    if (len < min) min = len;
  }
  return min;
}

function bestAnyOf(a: readonly string[] | null, b: readonly string[] | null): readonly string[] | null {
  if (!a) return b;
  if (!b) return a;
  const minA = minLiteralLength(a);
  const minB = minLiteralLength(b);
  if (minA !== minB) return minA > minB ? a : b;
  return a.length <= b.length ? a : b;
}

/**
 * Extracts sound required literal(s) from `RegexAst` for fast prefiltering before Thompson NFA confirmation.
 * When `caseSensitive` is false, restricts literals to pure ASCII (`<= 0x7f`) so whole-string `.toLowerCase()`
 * matches the NFA's per-character `foldCode` semantics on every BMP code unit (preventing Unicode context
 * mismatches such as Greek `Σ` lowercasing to final `ς` in `"ΟΣ"` while `foldCode` maps `Σ` to `σ`).
 */
function compileRegexPrefilter(ast: RegexAst, caseSensitive: boolean): ((text: string) => boolean) | null {
  const extract = (node: RegexAst): LiteralInfo => {
    switch (node.kind) {
      case "empty":
      case "anchor":
        return { exact: "", prefix: "", suffix: "", anyOf: null };
      case "char": {
        if (node.literal !== undefined) {
          if (caseSensitive) {
            return {
              exact: node.literal,
              prefix: node.literal,
              suffix: node.literal,
              anyOf: [node.literal],
            };
          }
          if (node.literal.charCodeAt(0) <= 0x7f) {
            const low = node.literal.toLowerCase();
            return { exact: low, prefix: low, suffix: low, anyOf: [low] };
          }
        }
        return { exact: null, prefix: "", suffix: "", anyOf: null };
      }
      case "seq": {
        let exact: string | null = "";
        let prefix = "";
        let suffix = "";
        let anyOf: readonly string[] | null = null;
        for (let i = 0; i < node.items.length; i++) {
          const cur = extract(node.items[i] as RegexAst);
          const boundary = suffix + cur.prefix;
          const nextExact: string | null = exact !== null && cur.exact !== null ? exact + cur.exact : null;
          const nextPrefix = exact !== null ? exact + cur.prefix : prefix;
          const nextSuffix = cur.exact !== null ? suffix + cur.exact : cur.suffix;
          anyOf = bestAnyOf(anyOf, cur.anyOf);
          if (boundary.length > 0) anyOf = bestAnyOf(anyOf, [boundary]);
          exact = nextExact;
          prefix = nextPrefix;
          suffix = nextSuffix;
        }
        return { exact, prefix, suffix, anyOf };
      }
      case "repeat": {
        if (node.min === 0) {
          return { exact: node.max === 0 ? "" : null, prefix: "", suffix: "", anyOf: null };
        }
        const b = extract(node.body);
        if (b.exact !== null) {
          if (b.exact.length === 0) {
            return { exact: "", prefix: "", suffix: "", anyOf: null };
          }
          const maxReps = Math.max(1, Math.floor(MAX_PREFILTER_LITERAL_CHARS / b.exact.length));
          const repCount = Math.min(node.min, MAX_PREFILTER_REPEAT, maxReps);
          const rep = b.exact.repeat(repCount);
          const exact = node.max === node.min && repCount === node.min ? rep : null;
          return {
            exact,
            prefix: rep,
            suffix: rep,
            anyOf: rep.length > 0 ? [rep] : null,
          };
        }
        const boundary = node.min >= 2 ? b.suffix + b.prefix : "";
        const anyOf = boundary.length > 0 ? bestAnyOf(b.anyOf, [boundary]) : b.anyOf;
        return { exact: null, prefix: b.prefix, suffix: b.suffix, anyOf };
      }
      case "alt": {
        const infos = node.branches.map(extract);
        const first = infos[0] as LiteralInfo;
        let exact: string | null = first.exact;
        let prefix = first.prefix;
        let suffix = first.suffix;
        let allHaveAnyOf = first.anyOf !== null;
        for (let i = 1; i < infos.length; i++) {
          const info = infos[i] as LiteralInfo;
          if (exact !== info.exact) exact = null;
          if (prefix.length > 0) prefix = commonPrefix(prefix, info.prefix);
          if (suffix.length > 0) suffix = commonSuffix(suffix, info.suffix);
          if (info.anyOf === null) allHaveAnyOf = false;
        }
        let anyOf: readonly string[] | null = null;
        if (allHaveAnyOf) {
          const dedup = new Set<string>();
          for (const info of infos) {
            for (const s of info.anyOf as readonly string[]) {
              dedup.add(s);
              if (dedup.size > MAX_PREFILTER_ALTS) break;
            }
            if (dedup.size > MAX_PREFILTER_ALTS) break;
          }
          if (dedup.size > 0 && dedup.size <= MAX_PREFILTER_ALTS) {
            anyOf = [...dedup];
          }
        }
        if (prefix.length > 0) anyOf = bestAnyOf(anyOf, [prefix]);
        if (suffix.length > 0) anyOf = bestAnyOf(anyOf, [suffix]);
        return { exact, prefix, suffix, anyOf };
      }
    }
  };

  const anyOf = extract(ast).anyOf;
  if (!anyOf || anyOf.length === 0) return null;

  if (caseSensitive) {
    if (anyOf.length === 1) {
      const lit = anyOf[0] as string;
      return (text: string) => text.includes(lit);
    }
    return (text: string) => {
      for (let i = 0; i < anyOf.length; i++) {
        if (text.includes(anyOf[i] as string)) return true;
      }
      return false;
    };
  }

  if (anyOf.length === 1) {
    const lit = anyOf[0] as string;
    return (text: string) => text.toLowerCase().includes(lit);
  }
  return (text: string) => {
    const low = text.toLowerCase();
    for (let i = 0; i < anyOf.length; i++) {
      if (low.includes(anyOf[i] as string)) return true;
    }
    return false;
  };
}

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
  const prefilter = compileRegexPrefilter(ast, caseSensitive);
  const stateCount = states.length;
  const vis = new Int32Array(stateCount);
  let gen = 0;
  let syncCur: number[] = [];
  let syncNext: number[] = [];
  const syncStack: number[] = [];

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

  const mayMatchText = prefilter ?? (() => true);

  const test = (line: string): boolean => {
    if (prefilter && !prefilter(line)) return false;
    const n = line.length;
    let cur = syncCur;
    let next = syncNext;
    cur.length = 0;

    let g = nextGen();
    if (addClosure(line, cur, start, 0, g, syncStack)) return true;

    for (let pos = 0; pos < n; pos++) {
      const code = line.charCodeAt(pos);
      next.length = 0;
      g = nextGen();
      for (let i = 0; i < cur.length; i++) {
        const st = states[cur[i] as number] as NfaState & { op: "char" };
        if (st.pred(code)) {
          if (addClosure(line, next, st.out, pos + 1, g, syncStack)) return true;
        }
      }
      if (addClosure(line, next, start, pos + 1, g, syncStack)) return true;
      const tmp = cur;
      cur = next;
      next = tmp;
    }
    syncCur = cur;
    syncNext = next;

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

  return { stateCount, test, testAsync, mayMatchText };
}

/**
 * Compiles a regular expression into a guaranteed linear-time O(S * L) Thompson NFA boolean matcher.
 * Rejects non-regular features (backreferences, lookarounds) and oversized state expansions.
 */
export function compileSafeRegex(pattern: string, caseSensitive: boolean): (line: string) => boolean {
  return compileSafeRegexMatcher(pattern, caseSensitive).test;
}
