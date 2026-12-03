// What the eyes of the agents on screen do by themselves: now and then one of them blinks, and the ones asked
// to follow the pointer turn to it. One timer and one listener serve every face, and both stop with the last
// one. A working agent's scan is CSS.

const BLINK_EVERY_MS = 2400;
const BLINK_MS = 260;
/** How far the eyes turn, in units of the 100-unit tile, and how many tiles away they turn all the way. */
const TURN = 3.4;
const FULL_TURN_TILES = 2.5;

const faces = new Set<SVGGElement>();
const followers = new Set<SVGGElement>();
let blinking: ReturnType<typeof setInterval> | undefined;
let frame: number | undefined;
let pointer: { x: number; y: number } | null = null;

const still = () =>
  document.documentElement.dataset.motion === "off" ||
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function blink() {
  if (document.hidden || still()) return;
  const eyes = [...faces][Math.floor(Math.random() * faces.size)];
  eyes?.animate([{ scale: "1 1" }, { scale: "1 0.1", offset: 0.5 }, { scale: "1 1" }], BLINK_MS);
}

function turn() {
  frame = undefined;
  const to = still() ? null : pointer;
  const turns = [...followers].map((eyes) => {
    const tile = eyes.ownerSVGElement?.getBoundingClientRect();
    if (to === null || tile === undefined || tile.width === 0) return { eyes, translate: "" };
    const dx = to.x - (tile.left + tile.width / 2);
    const dy = to.y - (tile.top + tile.height / 2);
    const away = Math.hypot(dx, dy) || 1;
    const by = (TURN * Math.min(1, away / (tile.width * FULL_TURN_TILES))) / away;
    return { eyes, translate: `${(dx * by).toFixed(2)}px ${(dy * by).toFixed(2)}px` };
  });
  for (const { eyes, translate } of turns) eyes.style.translate = translate;
}

function track(event: PointerEvent) {
  pointer = event.type === "pointerleave" ? null : { x: event.clientX, y: event.clientY };
  frame ??= requestAnimationFrame(turn);
}

/** Gives life to a face's eyes until the returned function is called. */
export function enliven(eyes: SVGGElement, { followPointer }: { followPointer: boolean }): () => void {
  faces.add(eyes);
  blinking ??= setInterval(blink, BLINK_EVERY_MS);
  if (followPointer) {
    if (followers.size === 0) {
      window.addEventListener("pointermove", track, { passive: true });
      document.documentElement.addEventListener("pointerleave", track);
    }
    followers.add(eyes);
  }
  return () => {
    faces.delete(eyes);
    if (faces.size === 0) {
      clearInterval(blinking);
      blinking = undefined;
    }
    if (!followers.delete(eyes)) return;
    eyes.style.translate = "";
    if (followers.size > 0) return;
    window.removeEventListener("pointermove", track);
    document.documentElement.removeEventListener("pointerleave", track);
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    pointer = null;
  };
}
