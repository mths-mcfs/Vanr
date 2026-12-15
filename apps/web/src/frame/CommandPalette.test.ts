import { describe, expect, test } from "bun:test";
import { createPaletteIndex, foldText, rankPaletteItems } from "./CommandPalette.tsx";

describe("CommandPalette MiniSearch index", () => {
  const sample = [
    { id: "fuzzy", label: "Acos" },
    { id: "prefix", label: "Ações urgentes" },
    { id: "exact", label: "Ações" },
    { id: "reuniao", label: "Reunião semanal" },
    { id: "general", label: "General announcements" },
  ];

  test("createPaletteIndex matches rankPaletteItems identically across queries", () => {
    const index = createPaletteIndex(sample);
    const queries = ["", "   ", "!!!", "acoes", "AÇÕES", "reuniao", "reunao", "urg", "general ann"];
    for (const query of queries) {
      expect(index.rank(query), `query=${JSON.stringify(query)}`).toEqual(rankPaletteItems(sample, query));
    }
  });

  test("preserves accent folding and exact > prefix > fuzzy ranking", () => {
    expect(foldText("Ações de Reunião")).toBe("acoes de reuniao");
    const index = createPaletteIndex(sample);
    expect(index.rank("acoes").map((hit) => hit.item.id)).toEqual(["exact", "prefix", "fuzzy"]);
    expect(index.rank("reuniao").map((hit) => hit.item.id)).toEqual(["reuniao"]);
    expect(index.rank("reunao").map((hit) => hit.item.id)).toEqual(["reuniao"]);
  });

  test("reuses one built index across repeated keystrokes over 500 items", () => {
    const items = Array.from({ length: 500 }, (_, i) => ({
      id: `ch-${i}`,
      label: i === 250 ? "Reunião semanal de produto" : `Canal operacional ${i}`,
    }));
    const index = createPaletteIndex(items);

    const sequence = ["r", "re", "reu", "reun", "reuni", "reunia", "reuniao", "reuniao prod"];
    for (const query of sequence) {
      const hits = index.rank(query);
      expect(hits.map((h) => h.item.id)).toEqual(rankPaletteItems(items, query).map((h) => h.item.id));
      expect(hits[0]?.item.id).toBe("ch-250");
    }
  });
});
