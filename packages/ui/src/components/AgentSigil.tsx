import type { AgentAppearance } from "@vanr/contract";
import {
  type ComponentPropsWithRef,
  createContext,
  Fragment,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
} from "react";
import { cx } from "../internal/cx.ts";
import { initials } from "./Avatar.tsx";
import { BODIES, type Edge, eyeParts, paintOf } from "./agentFace.ts";
import { type AgentLook, normalizeLook } from "./agentLook.ts";
import { enliven } from "./eyeLife.ts";

type Point = readonly [number, number];
type Segment = readonly [Point, Point];

// Nodes of a 3 x 3 grid inside a 24 x 24 box. The middle column is the stave every sigil has.
const L = 5;
const M = 12;
const R = 19;

/** Strokes a sigil can add to its stave: branches like a rune's, plus short side staves. */
const BRANCHES: readonly Segment[] = [
  [
    [M, L],
    [L, M],
  ],
  [
    [M, L],
    [R, M],
  ],
  [
    [M, M],
    [L, L],
  ],
  [
    [M, M],
    [R, L],
  ],
  [
    [M, M],
    [L, R],
  ],
  [
    [M, M],
    [R, R],
  ],
  [
    [M, R],
    [L, M],
  ],
  [
    [M, R],
    [R, M],
  ],
  [
    [L, L],
    [L, M],
  ],
  [
    [L, M],
    [L, R],
  ],
  [
    [R, L],
    [R, M],
  ],
  [
    [R, M],
    [R, R],
  ],
  [
    [L, L],
    [M, L],
  ],
  [
    [M, L],
    [R, L],
  ],
  [
    [L, M],
    [M, M],
  ],
  [
    [M, M],
    [R, M],
  ],
  [
    [L, R],
    [M, R],
  ],
  [
    [M, R],
    [R, R],
  ],
];

/** FNV-1a over the id's UTF-16 code units. */
function hash(id: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** mulberry32: a small seeded generator, so the same id always draws the same sigil. */
function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The SVG path of an agent's sigil: the stave and three or four branches, picked from the id. */
export function sigilPath(agentId: string): string {
  const next = generator(hash(agentId));
  const count = next() < 0.4 ? 3 : 4;
  const pool = BRANCHES.map((_, index) => index);
  const picked: number[] = [];
  while (picked.length < count && pool.length > 0) {
    const [index] = pool.splice(Math.floor(next() * pool.length), 1);
    if (index !== undefined) picked.push(index);
  }
  picked.sort((a, b) => a - b);
  const strokes = picked.map((index) => {
    const segment = BRANCHES[index];
    if (segment === undefined) return "";
    const [[x1, y1], [x2, y2]] = segment;
    return `M${x1} ${y1}L${x2} ${y2}`;
  });
  return [`M${M} ${L}V${R}`, ...strokes].join("");
}

type KnownAgent = { appearance: AgentAppearance; name: string };

interface Faces {
  agentOf: (agentId: string) => KnownAgent | undefined;
  /** What stands on an agent's tile: its body, or the initials of its name. */
  face: "bot" | "initials";
  /** The eyes turn to the pointer. */
  followPointer: boolean;
}

const FacesContext = createContext<Faces>({
  agentOf: () => undefined,
  face: "bot",
  followPointer: false,
});

/**
 * Where a sigil finds an agent it is given only the id of: the app passes the agents it knows, so every
 * sigil on a screen draws the same face for the same agent. It also says how all of them are drawn.
 */
export function AgentLookProvider({
  agentOf,
  face = "bot",
  followPointer = false,
  children,
}: Partial<Faces> & Pick<Faces, "agentOf"> & { children: ReactNode }) {
  const faces = useMemo(() => ({ agentOf, face, followPointer }), [agentOf, face, followPointer]);
  return <FacesContext.Provider value={faces}>{children}</FacesContext.Provider>;
}

export type AgentSigilProps = Omit<ComponentPropsWithRef<"span">, "children"> & {
  /** Stable agent id. Without a look, the rune is drawn from it. */
  agentId: string;
  /**
   * The agent's stored look. Left out, it comes from the nearest <AgentLookProvider />; an agent no one
   * knows the look of (archived, still loading) is drawn as its rune.
   */
  appearance?: AgentAppearance;
  /** The agent's name, used as the accessible name. */
  name: string;
  /** `xl` is for a look being edited. */
  size?: "sm" | "md" | "lg" | "xl";
  /**
   * The agent is in the middle of a run: its eyes scan, and a rune's tile is lit. The name does not
   * change, so say "working" in the text next to it or in `name`.
   */
  working?: boolean;
} & Partial<Pick<Faces, "face" | "followPointer">>;

/** An agent: its face, drawn from its look, or its rune; people use the round <Avatar /> instead. */
export function AgentSigil({
  agentId,
  appearance,
  name,
  size = "md",
  working = false,
  face,
  followPointer,
  className,
  ...props
}: AgentSigilProps) {
  const faces = useContext(FacesContext);
  const known = faces.agentOf(agentId);
  const stored = appearance ?? known?.appearance;
  const look = stored === undefined ? null : normalizeLook(stored);
  const named = known?.name ?? name;
  const letters =
    look !== null && (face ?? faces.face) === "initials" && named.trim() !== "" ? initials(named) : null;
  return (
    <span
      {...props}
      role="img"
      aria-label={name}
      data-working={working || undefined}
      data-tone={look?.color}
      data-body={look?.body}
      data-eyes={look?.eyes}
      data-ink={look?.ink}
      className={cx(
        "vr-sigil",
        `vr-sigil--${size}`,
        look !== null && "vr-sigil--face",
        letters !== null && "vr-sigil--letters",
        className,
      )}
    >
      {look === null ? (
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path d={sigilPath(agentId)} />
        </svg>
      ) : (
        <Face look={look} letters={letters} followPointer={followPointer ?? faces.followPointer} />
      )}
    </span>
  );
}

/** The tile and what stands on it. Its gradients and filters carry ids of this one drawing. */
function Face({
  look,
  letters,
  followPointer,
}: {
  look: AgentLook;
  letters: string | null;
  followPointer: boolean;
}) {
  const id = useId();
  const paint = paintOf(look);
  const body = BODIES[look.body];
  const [top, bottom] = letters === null ? paint.tile : paint.initialsTile;
  const tile = { width: 100, height: 100, rx: 24 };
  return (
    <svg viewBox="0 0 100 100" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={`${id}tile`} x1="0" y1="0" x2="0.3" y2="1">
          <stop offset="0" stopColor={top} />
          <stop offset="1" stopColor={bottom} />
        </linearGradient>
        <radialGradient id={`${id}shine`} cx="0.28" cy="0.1" r="0.8">
          <stop offset="0" stopColor="#fff" stopOpacity={paint.shine} />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`${id}gloss`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff" stopOpacity="0.22" />
          <stop offset="0.3" stopColor="#fff" stopOpacity="0" />
          <stop offset="1" stopColor="#000" stopOpacity="0.08" />
        </linearGradient>
        {letters === null && (
          <>
            <linearGradient id={`${id}body`} x1="0" y1="0" x2="0.18" y2="1">
              <stop offset="0" stopColor={paint.body[0]} />
              <stop offset="1" stopColor={paint.body[1]} />
            </linearGradient>
            <filter
              id={`${id}shadow`}
              x="-30%"
              y="-30%"
              width="160%"
              height="170%"
              colorInterpolationFilters="sRGB"
            >
              <feDropShadow
                dx="0"
                dy={paint.shadow.dy}
                stdDeviation={paint.shadow.blur}
                floodColor={paint.shadow.color}
                floodOpacity={paint.shadow.opacity}
              />
            </filter>
            <EdgeLight id={`${id}edge`} edges={paint.edges} />
            <clipPath id={`${id}clip`}>
              <rect {...tile} />
            </clipPath>
          </>
        )}
      </defs>
      <rect {...tile} fill={`url(#${id}tile)`} />
      <rect {...tile} fill={`url(#${id}shine)`} />
      {letters === null ? (
        <g clipPath={`url(#${id}clip)`}>
          <g transform={body.tilt === undefined ? undefined : `rotate(${body.tilt} 50 62)`}>
            <g filter={`url(#${id}shadow)`}>
              <path d={body.d} fill={`url(#${id}body)`} filter={`url(#${id}edge)`} />
            </g>
            {body.mark !== undefined && <path d={body.mark} fill={paint.eyes} />}
            <Eyes look={look} color={paint.eyes} followPointer={followPointer} />
          </g>
        </g>
      ) : (
        <text className="vr-sigil__initials" x="50" y="61.5" textAnchor="middle" fill={paint.initials}>
          {letters}
        </text>
      )}
      <rect {...tile} fill={`url(#${id}gloss)`} />
      <rect
        x="0.8"
        y="0.8"
        width="98.4"
        height="98.4"
        rx="23.2"
        fill="none"
        stroke="#fff"
        strokeOpacity={paint.rim}
        strokeWidth="1.6"
      />
    </svg>
  );
}

/** Lights the silhouette from inside: each edge is the body minus itself moved and blurred. */
function EdgeLight({ id, edges }: { id: string; edges: readonly Edge[] }) {
  return (
    <filter id={id} x="-10%" y="-10%" width="120%" height="120%" colorInterpolationFilters="sRGB">
      {edges.map((edge) => (
        <Fragment key={edge.color}>
          <feOffset in="SourceAlpha" dx={edge.dx} dy={edge.dy} />
          <feGaussianBlur stdDeviation={edge.blur} result={`${edge.color}moved`} />
          <feComposite
            in="SourceAlpha"
            in2={`${edge.color}moved`}
            operator="out"
            result={`${edge.color}rim`}
          />
          <feFlood floodColor={edge.color} floodOpacity={edge.opacity} />
          <feComposite in2={`${edge.color}rim`} operator="in" result={edge.color} />
        </Fragment>
      ))}
      <feMerge>
        <feMergeNode in="SourceGraphic" />
        {edges.map((edge) => (
          <feMergeNode key={edge.color} in={edge.color} />
        ))}
      </feMerge>
    </filter>
  );
}

function Eyes({ look, color, followPointer }: { look: AgentLook; color: string; followPointer: boolean }) {
  const ref = useRef<SVGGElement>(null);
  useEffect(
    () => (ref.current === null ? undefined : enliven(ref.current, { followPointer })),
    [followPointer],
  );
  return (
    <g ref={ref} className="vr-sigil__eyes" fill={color}>
      {eyeParts(look).map((eye) => (
        <path key={eye.d} {...eye} />
      ))}
    </g>
  );
}
