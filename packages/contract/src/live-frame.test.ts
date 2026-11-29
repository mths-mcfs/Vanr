import { expect, test } from "bun:test";
import { decodeLiveFrame, encodeLiveFrame } from "./live-frame";

const header = {
  type: "live_view.frame" as const,
  agentId: "agent_1",
  seq: 3,
  metadata: { deviceWidth: 1280, deviceHeight: 800, url: "https://shop.test/" },
};

test("a frame goes through and back, and is smaller than the same frame in JSON with base64", () => {
  const jpeg = new Uint8Array(3000).map((_, i) => i % 251);
  const bytes = encodeLiveFrame(header, jpeg);
  const back = decodeLiveFrame(bytes.slice().buffer);
  expect(back?.header).toEqual(header);
  expect(Array.from(back?.jpeg ?? [])).toEqual(Array.from(jpeg));
  const json = JSON.stringify({ ...header, data: Buffer.from(jpeg).toString("base64") }).length;
  expect(bytes.length / json).toBeLessThan(0.8);
});

test("bytes that don't have the layout decode to null", () => {
  expect(decodeLiveFrame(new Uint8Array([0, 0])) === null).toBe(true);
  // A header size larger than the buffer.
  expect(decodeLiveFrame(new Uint8Array([0, 0, 9, 9, 1])) === null).toBe(true);
  // A header size over the ceiling.
  expect(decodeLiveFrame(new Uint8Array([0, 1, 0, 0, ...new Array(70_000).fill(32)])) === null).toBe(true);
  // A header that isn't a JSON object.
  const array = new TextEncoder().encode("[1]");
  expect(decodeLiveFrame(new Uint8Array([0, 0, 0, array.length, ...array])) === null).toBe(true);
  const junk = new TextEncoder().encode("{x");
  expect(decodeLiveFrame(new Uint8Array([0, 0, 0, junk.length, ...junk])) === null).toBe(true);
});
