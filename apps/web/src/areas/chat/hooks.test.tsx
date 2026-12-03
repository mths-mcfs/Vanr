// Following the end of a history, whose messages can stop being drawn between a click and its frame.
import { expect, test } from "bun:test";
import { renderHook } from "@testing-library/react";
import { useFollowEnd } from "./hooks.ts";

const nextFrame = () => new Promise((done) => requestAnimationFrame(done));

/** A conversation 100px tall, following the end of 1000px of messages, with a row in it that opens. */
function history() {
  const box = document.createElement("div");
  const row = document.createElement("button");
  row.setAttribute("aria-expanded", "false");
  box.append(row);
  let height = 1000;
  Object.defineProperty(box, "clientHeight", { value: 100 });
  Object.defineProperty(box, "scrollHeight", { get: () => height });
  const { result, rerender } = renderHook(({ loaded }) => useFollowEnd(loaded), {
    initialProps: { loaded: false },
  });
  result.current.scroller.current = box;
  result.current.content.current = box;
  const show = (loaded: boolean, px: number) => {
    height = px;
    rerender({ loaded });
  };
  show(true, 1000);
  return { row, show, atEnd: () => result.current.atEnd.current };
}

test("opening what doesn't fit leaves the end, and what leaves the end in sight keeps it", async () => {
  const { row, show, atEnd } = history();
  expect(atEnd()).toBe(true);
  row.click();
  await nextFrame();
  expect(atEnd()).toBe(false);
  show(true, 100);
  row.click();
  await nextFrame();
  expect(atEnd()).toBe(true);
});

test("a short error that takes the messages' place is not taken for their end", async () => {
  const { row, show, atEnd } = history();
  // Twice before the frame: neither look may outlive the messages.
  row.click();
  row.click();
  show(false, 100);
  await nextFrame();
  expect(atEnd()).toBe(false);
});
