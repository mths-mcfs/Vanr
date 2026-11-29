// The drawing of a look on the sigil's 24-unit grid: square-cap lines in the agent's ink over its wash,
// the same hand as the rune.
import type { AgentAdornment, AgentEyes, AgentLook } from "./agentLook.ts";

/** `line`: stroke only. `solid`: filled with the ink. `patch`: filled with the wash, edged in ink. */
export type FacePart = { d: string; paint: "line" | "solid" | "patch" };

const line = (d: string): FacePart => ({ d, paint: "line" });
const solid = (d: string): FacePart => ({ d, paint: "solid" });
const patch = (d: string): FacePart => ({ d, paint: "patch" });

const box = (x: number, y: number, w: number, h: number) => `M${x} ${y}h${w}v${h}h${-w}Z`;
const ring = (cx: number, cy: number, r: number) =>
  `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0Z`;

const EYE_Y = 11;
const LEFT = 8;
const RIGHT = 16;

/** Speech, message box, thought, round: four silhouettes that stay apart at the smallest size. */
const BODY: Record<AgentLook["body"], string> = {
  bubble: "M2 4H22V19H9.5L5.5 23V19H2Z",
  box: "M2 4H22V21H2Z",
  cloud: "M6.5 4H17.5L22 8.5V16.5L17.5 21H6.5L2 16.5V8.5Z",
  round: ring(12, 12.5, 9),
};

const dot = (x: number) => solid(box(x - 1.25, EYE_Y - 1.25, 2.5, 2.5));
const peak = (x: number) => line(`M${x - 2} ${EYE_Y + 1}L${x} ${EYE_Y - 1}L${x + 2} ${EYE_Y + 1}`);

const EYES: Record<AgentEyes, FacePart[]> = {
  dots: [dot(LEFT), dot(RIGHT)],
  round: [line(ring(LEFT, EYE_Y, 2)), line(ring(RIGHT, EYE_Y, 2))],
  sleepy: [line(`M${LEFT - 2} ${EYE_Y + 0.5}H${LEFT + 2}M${RIGHT - 2} ${EYE_Y + 0.5}H${RIGHT + 2}`)],
  wink: [dot(LEFT), peak(RIGHT)],
  happy: [peak(LEFT), peak(RIGHT)],
  focused: [line(`M${LEFT} ${EYE_Y - 1.75}V${EYE_Y + 1.75}M${RIGHT} ${EYE_Y - 1.75}V${EYE_Y + 1.75}`)],
  spark: [
    line(
      `M${LEFT} ${EYE_Y - 2}V${EYE_Y + 2}M${LEFT - 2} ${EYE_Y}H${LEFT + 2}` +
        `M${RIGHT} ${EYE_Y - 2}V${EYE_Y + 2}M${RIGHT - 2} ${EYE_Y}H${RIGHT + 2}`,
    ),
  ],
  visor: [solid(box(5, EYE_Y - 1.25, 14, 2.5))],
};

const MOUTH: Record<AgentLook["mouth"], FacePart[]> = {
  none: [],
  smile: [line("M9.5 15L12 16.5L14.5 15")],
  grin: [line("M8.5 15H15.5L14 17H10Z")],
  open: [line(box(10.75, 14.75, 2.5, 2.5))],
  cat: [line("M9 15L10.5 16.5L12 15L13.5 16.5L15 15")],
};

const EXTRA: Record<AgentLook["extra"], FacePart[]> = {
  none: [],
  glasses: [
    line(`${box(4.75, EYE_Y - 2.75, 6.5, 5.5)}${box(12.75, EYE_Y - 2.75, 6.5, 5.5)}M11.25 ${EYE_Y}H12.75`),
  ],
  shades: [
    solid(`${box(4.5, EYE_Y - 2, 7, 4)}${box(12.5, EYE_Y - 2, 7, 4)}`),
    line(`M11.5 ${EYE_Y - 1}H12.5`),
  ],
  monocle: [line(`${ring(RIGHT, EYE_Y, 3)}M${RIGHT + 3} ${EYE_Y}V${EYE_Y + 6}`)],
  mustache: [solid("M8.5 14.5L12 13L15.5 14.5L14 15.5L12 14.5L10 15.5Z")],
  bowtie: [patch("M8.5 17L12 18.75L8.5 20.5ZM15.5 17L12 18.75L15.5 20.5Z")],
  tie: [patch("M10.75 17.25H13.25L14 18.5L12 23L10 18.5Z")],
  scarf: [patch("M2 17H22V19.5H2Z"), patch("M15 19.5H18V23H15Z")],
};

const HEAD: Record<AgentAdornment, FacePart[]> = {
  none: [],
  antenna: [line("M12 4V2"), solid(box(10.75, 0.25, 2.5, 2.5))],
  halo: [line("M6.5 1.5H17.5")],
  leaf: [line("M12 4V1.5"), patch("M12 1.5L15 0.25L18 1.75L15 3Z")],
  crown: [patch("M7 5V1L9.5 3L12 0.5L14.5 3L17 1V5Z")],
  party: [patch("M8.5 5L12 0.25L15.5 5Z")],
  cap: [patch("M5 5V1.5H15V3H21V5Z")],
  beanie: [patch("M4 6.5V2.5H20V6.5Z"), solid(box(10.75, 0.25, 2.5, 2.25))],
  bow: [patch("M15 0.5L18.5 2.5L15 4.5ZM22 0.5L18.5 2.5L22 4.5Z")],
  flower: [patch("M5.5 0.25L8.25 3L5.5 5.75L2.75 3Z"), solid(box(4.75, 2.25, 1.5, 1.5))],
  headphones: [line("M3 8V1.75H21V8"), solid(`${box(0.75, 7.5, 3, 6)}${box(20.25, 7.5, 3, 6)}`)],
  ears: [patch("M2 5.5V0.5L7.5 4.5Z"), patch("M22 5.5V0.5L16.5 4.5Z")],
  propeller: [line("M12 4V2"), solid("M5.5 0.25L11.25 1V2.5L5.5 3.25ZM18.5 0.25L12.75 1V2.5L18.5 3.25Z")],
  mortarboard: [patch("M3 3L12 0.25L21 3L12 5.75Z"), line("M19 3.5V7.5")],
  beret: [patch("M4 5L6 1.75H17.5L20.5 3.5L19.5 5Z"), solid(box(11.25, 0, 1.5, 1.75))],
  detective: [patch("M6 5V1.25L12 0.25L18 1.25V5Z"), line("M1.5 3L6 5M22.5 3L18 5")],
  hardhat: [patch("M5 5V3L8 0.75H16L19 3V5Z"), line("M2 5H22M12 0.75V5")],
  horns: [line("M7.5 4L5 2.5V0.5M16.5 4L19 2.5V0.5")],
  sprout: [
    line("M12 4V1.75"),
    patch("M12 1.75L9 0.25L6.5 1.75L9 3Z"),
    patch("M12 1.75L15 0.25L17.5 1.75L15 3Z"),
  ],
  wizard: [line("M4 5H20"), patch("M7.5 5L14 0.25L16.5 5Z")],
};

/** The parts that draw a look, back to front, so each part covers the ones behind it. */
export function faceParts(look: AgentLook): FacePart[] {
  return [
    patch(BODY[look.body]),
    ...EYES[look.eyes],
    ...MOUTH[look.mouth],
    ...EXTRA[look.extra],
    ...HEAD[look.adornment],
  ];
}
