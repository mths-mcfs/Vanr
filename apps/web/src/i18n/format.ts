// Message values and how they become text. A message is a string with {name} placeholders, or a
// pair of forms picked by the `count` parameter with the language's plural rule.
import type { Locale } from "./locales.ts";

export type PluralMessage = { readonly one: string; readonly other: string };
export type Message = string | PluralMessage;
export type Catalog = Readonly<Record<string, Message>>;

/** A translation of `Source`: the same keys, each with the same kind of message. */
export type TranslationOf<Source extends Catalog> = {
  readonly [Key in keyof Source]: Source[Key] extends string ? string : PluralMessage;
};

type Placeholders<Text extends string> = Text extends `${string}{${infer Name}}${infer Rest}`
  ? Name | Placeholders<Rest>
  : never;

/** The parameter names a message takes. A plural message always takes `count`. */
export type ParamNames<M> = M extends string
  ? Placeholders<M>
  : M extends { one: infer One extends string; other: infer Other extends string }
    ? Placeholders<One> | Placeholders<Other> | "count"
    : never;

export type MessageParams = Readonly<Record<string, string | number>>;

/** `t(key)` for a message without placeholders, `t(key, { name })` for one with them. */
export type Translate<C extends Catalog> = <Key extends keyof C & string>(
  key: Key,
  ...params: [ParamNames<C[Key]>] extends [never] ? [] : [params: Record<ParamNames<C[Key]>, string | number>]
) => string;

const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9]*)\}/g;

/** Maximum cached Intl instances per formatter type; keeps memory bounded across dynamic option sets. */
export const INTL_CACHE_LIMIT = 64;

const numberFormats = new Map<string, Intl.NumberFormat>();
const dateTimeFormats = new Map<string, Intl.DateTimeFormat>();
const relativeTimeFormats = new Map<string, Intl.RelativeTimeFormat>();
const collators = new Map<string, Intl.Collator>();
const pluralRulesCache = new Map<string, Intl.PluralRules>();

function cacheKey(locale: string | undefined, options: Record<string, unknown> | undefined): string {
  const base = locale ?? "\0";
  if (options === undefined) return base;
  const keys = Object.keys(options);
  const len = keys.length;
  if (len === 0) return base;
  if (len === 1) {
    const k = keys[0] as string;
    const v = options[k];
    return v === undefined ? base : `${base}\x1e${k}=${typeof v}:${String(v)}`;
  }
  if (len === 2) {
    const a = keys[0] as string;
    const b = keys[1] as string;
    const [k0, k1] = a <= b ? [a, b] : [b, a];
    const v0 = options[k0];
    const v1 = options[k1];
    if (v0 === undefined) return v1 === undefined ? base : `${base}\x1e${k1}=${typeof v1}:${String(v1)}`;
    if (v1 === undefined) return `${base}\x1e${k0}=${typeof v0}:${String(v0)}`;
    return `${base}\x1e${k0}=${typeof v0}:${String(v0)}\x1f${k1}=${typeof v1}:${String(v1)}`;
  }
  keys.sort();
  let suffix = "";
  for (const k of keys) {
    const v = options[k];
    if (v === undefined) continue;
    if (suffix !== "") suffix += "\x1f";
    suffix += `${k}=${typeof v}:${String(v)}`;
  }
  return suffix === "" ? base : `${base}\x1e${suffix}`;
}

function bounded<T>(cache: Map<string, T>, key: string, create: () => T): T {
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  if (cache.size >= INTL_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  const value = create();
  cache.set(key, value);
  return value;
}

/** Shared bounded cache for `Intl.NumberFormat`, keyed by locale and exact options. */
export function numberFormat(locale: string, options?: Intl.NumberFormatOptions): Intl.NumberFormat {
  const key = cacheKey(locale, options as Record<string, unknown> | undefined);
  return bounded(numberFormats, key, () => new Intl.NumberFormat(locale, options));
}

/** Shared bounded cache for `Intl.DateTimeFormat`, keyed by locale and exact options. */
export function dateTimeFormat(locale: string, options?: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = cacheKey(locale, options as Record<string, unknown> | undefined);
  return bounded(dateTimeFormats, key, () => new Intl.DateTimeFormat(locale, options));
}

/** Shared bounded cache for `Intl.RelativeTimeFormat`, keyed by locale and exact options. */
export function relativeTimeFormat(
  locale: string,
  options?: Intl.RelativeTimeFormatOptions,
): Intl.RelativeTimeFormat {
  const key = cacheKey(locale, options as Record<string, unknown> | undefined);
  return bounded(relativeTimeFormats, key, () => new Intl.RelativeTimeFormat(locale, options));
}

/** Shared bounded cache for `Intl.Collator`, keyed by locale and exact options. */
export function collator(locale?: string, options?: Intl.CollatorOptions): Intl.Collator {
  const key = cacheKey(locale, options as Record<string, unknown> | undefined);
  return bounded(collators, key, () => new Intl.Collator(locale, options));
}

/** Shared bounded cache for `Intl.PluralRules`, keyed by locale and exact options. */
export function pluralRules(locale: string, options?: Intl.PluralRulesOptions): Intl.PluralRules {
  const key = cacheKey(locale, options as Record<string, unknown> | undefined);
  return bounded(pluralRulesCache, key, () => new Intl.PluralRules(locale, options));
}

/** The placeholder names in a message, sorted, for comparing translations. */
export function placeholdersOf(message: Message): string[] {
  const texts = typeof message === "string" ? [message] : [message.one, message.other];
  const names = new Set<string>();
  for (const text of texts) for (const match of text.matchAll(PLACEHOLDER)) names.add(match[1] ?? "");
  return [...names].sort();
}

export function formatMessage(message: Message, params: MessageParams | undefined, locale: Locale): string {
  let text: string;
  if (typeof message === "string") text = message;
  else {
    const count = Number(params?.count ?? 0);
    text = pluralRules(locale).select(count) === "one" ? message.one : message.other;
  }
  return text.replace(PLACEHOLDER, (whole, name: string) => {
    const value = params?.[name];
    if (value === undefined) return whole;
    return typeof value === "number" ? numberFormat(locale).format(value) : value;
  });
}
