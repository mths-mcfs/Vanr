// Server HTML hydrated in a DOM: generated ids must be the same on both sides, so labels keep
// pointing at their controls after hydration.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { renderToString } from "react-dom/server";
import { blockCases } from "./blockCases.tsx";
import { facts, fieldCases } from "./fieldCases.tsx";
import { sectorCases } from "./sectorCases.tsx";

beforeAll(() => {
  GlobalRegistrator.register();
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

describe("hydration keeps the Field ids", () => {
  for (const c of fieldCases(expect)) {
    test(c.name, async () => {
      const { hydrateRoot } = await import("react-dom/client");
      const html = renderToString(c.element);
      const container = document.createElement("div");
      container.innerHTML = html;
      document.body.append(container);
      const errors: unknown[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
      try {
        await act(async () => {
          hydrateRoot(container, c.element, { onRecoverableError: (error) => errors.push(error) });
        });
      } finally {
        console.error = original;
      }
      expect(errors).toEqual([]);
      // Same ids and the same label targets after hydration as in the server HTML.
      const server = facts(html);
      const client = facts(container.innerHTML);
      expect(client.ids).toEqual(server.ids);
      expect(client.fieldFor).toBe(server.fieldFor);
      expect(client.choiceFors).toEqual(server.choiceFors);
      container.remove();
    });
  }
});

describe("hydration keeps the sector and decision primitives, and the blocks", () => {
  for (const c of [...sectorCases, ...blockCases]) {
    test(c.name, async () => {
      const { hydrateRoot } = await import("react-dom/client");
      const html = renderToString(c.element);
      const container = document.createElement("div");
      container.innerHTML = html;
      document.body.append(container);
      const errors: unknown[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
      try {
        await act(async () => {
          hydrateRoot(container, c.element, { onRecoverableError: (error) => errors.push(error) });
        });
      } finally {
        console.error = original;
      }
      expect(errors).toEqual([]);
      expect(facts(container.innerHTML).ids).toEqual(facts(html).ids);
      // Every label and labelledby still points at an element of the hydrated tree.
      const targets = [
        ...[...container.querySelectorAll("[aria-labelledby]")].flatMap((node) =>
          (node.getAttribute("aria-labelledby") ?? "").split(" "),
        ),
        ...[...container.querySelectorAll("label[for]")].map((node) => node.getAttribute("for") ?? ""),
      ];
      for (const id of targets) expect(container.querySelector(`[id="${id}"]`)).not.toBeNull();
      container.remove();
    });
  }
});
