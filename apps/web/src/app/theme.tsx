// How the interface looks, as each person wants it: the theme, the accent, depth, grain and glass of
// the surfaces, how agents are drawn and whether things move. Each choice is an attribute on <html>,
// which the design tokens read; the default of each one is no attribute. index.html sets the ones that
// would flash before React runs.
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";
import { z } from "zod";
import { type KeyValueStore, readStored, STORAGE_KEYS, writeStored } from "../platform/storage.ts";

/** The values of each choice; the first is the default. */
export const APPEARANCE = {
  theme: ["system", "light", "dark"],
  accent: ["mono", "violet", "amber", "sage"],
  depth: ["subtle", "flat", "rich"],
  grain: ["on", "off"],
  faces: ["bot", "initials"],
  /** Squares for agents and circles for people, or one shape for both. */
  shape: ["mixed", "round", "square"],
  /** The agents' eyes turn to the pointer. */
  followCursor: ["on", "off"],
  motion: ["on", "off"],
  glass: ["on", "off"],
} as const;

export type AppearanceName = keyof typeof APPEARANCE;
export type Appearance = { [Name in AppearanceName]: (typeof APPEARANCE)[Name][number] };

/** Choices the design tokens read from <html>; the others go to the components as props. */
const ATTRIBUTES = ["theme", "accent", "depth", "grain", "shape", "motion", "glass"] as const;

const ThemeSchema = z.enum(APPEARANCE.theme);
// One value that is not a choice falls back alone; the others stay.
const AppearanceSchema = z.object({
  accent: z.enum(APPEARANCE.accent).catch("mono"),
  depth: z.enum(APPEARANCE.depth).catch("subtle"),
  grain: z.enum(APPEARANCE.grain).catch("on"),
  faces: z.enum(APPEARANCE.faces).catch("bot"),
  shape: z.enum(APPEARANCE.shape).catch("mixed"),
  followCursor: z.enum(APPEARANCE.followCursor).catch("on"),
  motion: z.enum(APPEARANCE.motion).catch("on"),
  glass: z.enum(APPEARANCE.glass).catch("on"),
}) satisfies z.ZodType<Omit<Appearance, "theme">>;

export function readAppearance(store: KeyValueStore): Appearance {
  return {
    theme: readStored(store, STORAGE_KEYS.theme, ThemeSchema) ?? "system",
    ...(readStored(store, STORAGE_KEYS.appearance, AppearanceSchema) ?? AppearanceSchema.parse({})),
  };
}

type Change = <Name extends AppearanceName>(name: Name, value: Appearance[Name]) => void;

const AppearanceContext = createContext<{ appearance: Appearance; change: Change } | null>(null);

export function AppearanceProvider({ store, children }: { store: KeyValueStore; children: ReactNode }) {
  const [appearance, setCurrent] = useState(() => readAppearance(store));
  useLayoutEffect(() => {
    const root = document.documentElement;
    for (const name of ATTRIBUTES) {
      if (appearance[name] === APPEARANCE[name][0]) root.removeAttribute(`data-${name}`);
      else root.setAttribute(`data-${name}`, appearance[name]);
    }
  }, [appearance]);
  const change = useCallback<Change>(
    (name, value) => {
      const { theme, ...rest } = { ...readAppearance(store), [name]: value };
      if (name === "theme") writeStored(store, STORAGE_KEYS.theme, theme);
      else writeStored(store, STORAGE_KEYS.appearance, rest);
      setCurrent((current) => ({ ...current, [name]: value }));
    },
    [store],
  );
  const value = useMemo(() => ({ appearance, change }), [appearance, change]);
  return <AppearanceContext.Provider value={value}>{children}</AppearanceContext.Provider>;
}

export function useAppearance() {
  const value = useContext(AppearanceContext);
  if (value === null) throw new Error("useAppearance must be used inside <AppearanceProvider>");
  return value;
}

/** The value as a choice of `name`, or undefined: what a control of text values hands back. */
export function choiceOf<Name extends AppearanceName>(
  name: Name,
  value: string,
): Appearance[Name] | undefined {
  const values: readonly string[] = APPEARANCE[name];
  return values.includes(value) ? (value as Appearance[Name]) : undefined;
}
