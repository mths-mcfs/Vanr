import { expect, test } from "bun:test";
import { estimateTokens } from "./tool-tokens";

test("counts tokens, not characters", async () => {
  expect(await estimateTokens("")).toBe(0);
  expect(await estimateTokens("hello world")).toBe(2);
  // Four characters per token would say 3.
  expect(await estimateTokens("日本語の文章を書く")).toBe(5);
});

test("a tokenizer marker in a tool's description is text", async () => {
  expect(await estimateTokens("Ends at <|endoftext|>.")).toBeGreaterThan(5);
});

test("a huge text weighs as the part that is read", async () => {
  const line = '{"name":"search","description":"Searches the workspace."}\n';
  const part = await estimateTokens(line.repeat(800));
  const whole = await estimateTokens(line.repeat(80_000));
  expect(whole / part).toBeGreaterThan(99);
  expect(whole / part).toBeLessThan(101);
});
