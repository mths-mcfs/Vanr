import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { newId, newToken, randomId, sha256Hex } from "./crypto";

const nodeSha256 = (input: string | Uint8Array): string => createHash("sha256").update(input).digest("hex");

describe("crypto", () => {
  test("sha256Hex matches node:crypto across padding boundaries and multi-block inputs", () => {
    const lengths = [0, 1, 2, 54, 55, 56, 57, 63, 64, 65, 119, 120, 121, 127, 128, 129, 255, 256, 513];
    for (const len of lengths) {
      const str = "a".repeat(len);
      expect(sha256Hex(str)).toBe(nodeSha256(str));

      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) bytes[i] = (i * 37 + 13) & 0xff;
      expect(sha256Hex(bytes)).toBe(nodeSha256(bytes));
    }
  });

  test("sha256Hex matches node:crypto for Unicode strings and nonzero-offset Uint8Array views", () => {
    const unicodeCases = ["", "abc", "ação", "日本語テスト", "🚀🎉🔒", "mix-ç-日本-👍".repeat(17)];
    for (const sample of unicodeCases) {
      expect(sha256Hex(sample)).toBe(nodeSha256(sample));
    }

    const backing = new Uint8Array(300);
    for (let i = 0; i < backing.length; i++) backing[i] = (i * 73 + 19) & 0xff;
    for (const [offset, length] of [
      [1, 0],
      [7, 55],
      [13, 56],
      [5, 63],
      [9, 64],
      [17, 65],
      [11, 119],
      [19, 120],
      [23, 200],
    ] as const) {
      const view = backing.subarray(offset, offset + length);
      expect(view.byteOffset).toBe(offset);
      expect(sha256Hex(view)).toBe(nodeSha256(view));
    }
  });

  test("newToken matches base64url encoding deterministically across edge bytes and lengths", () => {
    const original = crypto.getRandomValues.bind(crypto);
    const cases = [
      new Uint8Array([0xfb]),
      new Uint8Array([0xfb, 0xff]),
      new Uint8Array([0xfb, 0xff, 0xfe]),
      new Uint8Array([0x00, 0x10, 0x83, 0x10, 0x51, 0x87, 0x20, 0x92, 0x8b, 0x30, 0xd3, 0x8f]),
      Uint8Array.from({ length: 32 }, (_, i) => (i * 11 + 0xf0) & 0xff),
      Uint8Array.from({ length: 33 }, (_, i) => (i * 29 + 0x80) & 0xff),
      Uint8Array.from({ length: 64 }, (_, i) => (i * 41 + 0x55) & 0xff),
    ];
    try {
      for (const fixture of cases) {
        crypto.getRandomValues = (<T extends ArrayBufferView>(target: T): T => {
          new Uint8Array(target.buffer, target.byteOffset, target.byteLength).set(fixture);
          return target;
        }) as typeof crypto.getRandomValues;
        expect(newToken(fixture.length)).toBe(Buffer.from(fixture).toString("base64url"));
      }
    } finally {
      crypto.getRandomValues = original;
    }
  });

  test("randomId and newId produce lowercase alphanumeric identifiers", () => {
    expect(randomId()).toMatch(/^[0-9a-z]{16}$/);
    expect(randomId(24)).toMatch(/^[0-9a-z]{24}$/);
    expect(newId("ws")).toMatch(/^ws_[0-9a-z]{16}$/);
    expect(newId("ws")).not.toBe(newId("ws"));
  });
});
