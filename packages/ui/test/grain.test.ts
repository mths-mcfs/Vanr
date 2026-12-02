import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { GRAIN_DIR, grainTiles, TILE_SIZE } from "../scripts/generate-grain.ts";

/** The header and the scanlines of a PNG. Pixels are compared, not bytes: zlib may pack them differently. */
function readPng(file: string): { header: number[]; rows: Uint8Array } {
  const png = readFileSync(join(GRAIN_DIR, file));
  const chunks = new Map<string, Buffer>();
  for (let at = 8; at < png.length; at += png.readUInt32BE(at) + 12)
    chunks.set(png.toString("latin1", at + 4, at + 8), png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  const header = chunks.get("IHDR") ?? Buffer.alloc(13);
  return {
    header: [header.readUInt32BE(0), header.readUInt32BE(4), header[8] ?? 0, header[9] ?? 0],
    rows: new Uint8Array(inflateSync(chunks.get("IDAT") ?? Buffer.alloc(0))),
  };
}

describe("grain tiles", () => {
  const tiles = grainTiles();

  test("the committed files are the ones the script draws", () => {
    expect(readdirSync(GRAIN_DIR).sort()).toEqual([...tiles.keys()].sort());
  });

  test.each([...tiles.keys()])("%s holds the pixels the script draws, 128x128 RGBA", (file) => {
    const { header, rows } = readPng(file);
    expect(header).toEqual([TILE_SIZE, TILE_SIZE, 8, 6]);
    expect(Buffer.compare(rows, tiles.get(file) ?? new Uint8Array())).toBe(0);
  });
});
