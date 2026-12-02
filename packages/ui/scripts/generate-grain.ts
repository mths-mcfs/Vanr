// Draws the surface grain: one 128x128 RGBA tile per plane and theme, into src/styles/grain. Each
// pixel either darkens or lightens the plane under it by a few percent, so the color of the plane
// stays what tokens.css says. Run `bun run grain` after changing a tile; the output is committed and
// test/grain.test.ts checks it against this file.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";

export const TILE_SIZE = 128;
export const GRAIN_DIR = join(import.meta.dirname, "..", "src", "styles", "grain");

type Rgba = readonly [red: number, green: number, blue: number, alpha: number];
type Tile = { name: string; seed: number; shade: Rgba; light: Rgba };

/** `shade` and `light` carry the strongest alpha a pixel can get; the desk is the roughest plane. */
const TILES: Tile[] = [
  { name: "desk-light", seed: 31, shade: [42, 43, 33, 28], light: [255, 254, 246, 18] },
  { name: "chrome-light", seed: 37, shade: [42, 43, 33, 22], light: [255, 254, 246, 15] },
  { name: "sheet-light", seed: 41, shade: [42, 43, 33, 15], light: [255, 254, 246, 11] },
  { name: "float-light", seed: 43, shade: [42, 43, 33, 18], light: [255, 254, 246, 13] },
  { name: "desk-dark", seed: 11, shade: [0, 0, 0, 22], light: [255, 255, 255, 17] },
  { name: "chrome-dark", seed: 17, shade: [0, 0, 0, 17], light: [255, 255, 255, 13] },
  { name: "sheet-dark", seed: 23, shade: [0, 0, 0, 12], light: [255, 255, 255, 9] },
  { name: "float-dark", seed: 29, shade: [0, 0, 0, 15], light: [255, 255, 255, 11] },
];

/** mulberry32: the same seed always gives the same numbers in [0, 1). */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** PNG scanlines: each row is a filter byte (0, none) and its RGBA pixels. */
function scanlines({ seed, shade, light }: Tile): Uint8Array {
  const next = random(seed);
  const stride = 1 + TILE_SIZE * 4;
  const out = new Uint8Array(stride * TILE_SIZE);
  for (let y = 0; y < TILE_SIZE; y++) {
    for (let x = 0; x < TILE_SIZE; x++) {
      // The difference of two draws is centered on zero: most pixels barely change, few stand out.
      const value = next() - next();
      const [red, green, blue, alpha] = value > 0 ? light : shade;
      out.set([red, green, blue, Math.floor(Math.abs(value) * alpha)], y * stride + 1 + x * 4);
    }
  }
  return out;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

function encodePng(rows: Uint8Array): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(TILE_SIZE, 0);
  header.writeUInt32BE(TILE_SIZE, 4);
  header.set([8, 6, 0, 0, 0], 8); // 8 bits per channel, RGBA, no interlacing
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows, { level: 9 })),
    chunk("IEND", new Uint8Array()),
  ]);
}

/** Every tile by file name, as the scanlines its PNG holds. */
export function grainTiles(): Map<string, Uint8Array> {
  return new Map(TILES.map((tile) => [`${tile.name}.png`, scanlines(tile)]));
}

if (import.meta.main) {
  mkdirSync(GRAIN_DIR, { recursive: true });
  for (const [file, rows] of grainTiles()) writeFileSync(join(GRAIN_DIR, file), encodePng(rows));
}
