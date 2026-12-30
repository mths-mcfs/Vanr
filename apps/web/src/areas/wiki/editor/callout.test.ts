import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const EDITOR_CSS_PATH = join(import.meta.dir, "..", "styles", "editor.css");

function readCalloutHideSelector(): string {
  const css = readFileSync(EDITOR_CSS_PATH, "utf8");
  const match = css.match(/([^{}]+)\{\s*[^}]*clip-path:\s*inset\(50%\)[^}]*\}/);
  const selector = match?.[1]?.trim();
  if (!selector?.includes(".wiki-raw--callout")) {
    throw new Error("Could not find callout marker hide rule in editor.css");
  }
  return selector;
}

describe("callout raw marker hide selector", () => {
  const selector = readCalloutHideSelector();

  test("matches leading marker in read mode (:first-child)", () => {
    const body = document.createElement("div");
    body.className = "wiki-callout__body";
    body.innerHTML =
      '<p><span class="wiki-raw wiki-raw--callout" data-raw="[!info]">[!info]</span> Hello</p>';

    const marker = body.querySelector(".wiki-raw--callout") as HTMLElement;
    expect(marker.matches(selector)).toBe(true);
    expect([...body.querySelectorAll(selector)]).toEqual([marker]);
  });

  test("matches leading marker preceded by ProseMirror-separator in edit mode", () => {
    const body = document.createElement("div");
    body.className = "wiki-callout__body";
    body.innerHTML =
      '<p><img class="ProseMirror-separator" alt=""><span class="wiki-raw wiki-raw--callout" data-raw="[!info]">[!info]</span> Hello</p>';

    const marker = body.querySelector(".wiki-raw--callout") as HTMLElement;
    expect(marker.matches(selector)).toBe(true);
    expect([...body.querySelectorAll(selector)]).toEqual([marker]);
  });

  test("matches leading marker preceded by multiple ProseMirror-separator elements", () => {
    const body = document.createElement("div");
    body.className = "wiki-callout__body";
    body.innerHTML =
      '<p><img class="ProseMirror-separator" alt=""><img class="ProseMirror-separator" alt=""><span class="wiki-raw wiki-raw--callout" data-raw="[!tip]">[!tip]</span> Hello</p>';

    const marker = body.querySelector(".wiki-raw--callout") as HTMLElement;
    expect(marker.matches(selector)).toBe(true);
  });

  test("matches leading marker preceded by a remote cursor widget and ProseMirror-separator", () => {
    const body = document.createElement("div");
    body.className = "wiki-callout__body";
    body.innerHTML =
      '<p><span class="ProseMirror-widget"><span class="wiki-cursor"></span></span><img class="ProseMirror-separator" alt=""><span class="wiki-raw wiki-raw--callout" data-raw="[!info]">[!info]</span> Hello</p>';

    const marker = body.querySelector(".wiki-raw--callout") as HTMLElement;
    expect(marker.matches(selector)).toBe(true);
    expect([...body.querySelectorAll(selector)]).toEqual([marker]);
  });

  test("never hides a second marker later in the same paragraph", () => {
    const body = document.createElement("div");
    body.className = "wiki-callout__body";
    body.innerHTML =
      '<p><img class="ProseMirror-separator" alt=""><span class="wiki-raw wiki-raw--callout" data-raw="[!info]">[!info]</span> text <span class="wiki-raw wiki-raw--callout" data-raw="[!warning]">[!warning]</span></p>';

    const [first, second] = [...body.querySelectorAll(".wiki-raw--callout")] as HTMLElement[];
    if (first === undefined || second === undefined) throw new Error("Expected two callout markers");
    expect(first.matches(selector)).toBe(true);
    expect(second.matches(selector)).toBe(false);
    expect([...body.querySelectorAll(selector)]).toEqual([first]);
  });

  test("never hides a marker in a subsequent paragraph", () => {
    const body = document.createElement("div");
    body.className = "wiki-callout__body";
    body.innerHTML =
      '<p><span class="wiki-raw wiki-raw--callout" data-raw="[!info]">[!info]</span> First</p><p><span class="wiki-raw wiki-raw--callout" data-raw="[!note]">[!note]</span> Second</p>';

    const [first, second] = [...body.querySelectorAll(".wiki-raw--callout")] as HTMLElement[];
    if (first === undefined || second === undefined) throw new Error("Expected two callout markers");
    expect(first.matches(selector)).toBe(true);
    expect(second.matches(selector)).toBe(false);
    expect([...body.querySelectorAll(selector)]).toEqual([first]);
  });
});
