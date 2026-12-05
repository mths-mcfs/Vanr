import { describe, expect, test } from "bun:test";
import { parseExcalidraw, reconcileExcalidrawDocuments } from "./whiteboard";

const makeDoc = (elements: unknown[], files: Record<string, unknown> = {}) => {
  const res = parseExcalidraw(
    JSON.stringify({
      type: "excalidraw",
      version: 2,
      source: "vanr",
      elements,
      appState: { gridSize: 20 },
      files,
    }),
  );
  if (!res.ok) throw new Error(`Invalid test fixture: ${res.error}`);
  return res.document;
};

describe("reconcileExcalidrawDocuments (P1 #3)", () => {
  test("merges disjoint drawings commutatively without clobbering either peer", () => {
    const docA = makeDoc([
      {
        id: "rect_a",
        type: "rectangle",
        x: 10,
        y: 10,
        width: 100,
        height: 60,
        version: 1,
        versionNonce: 111,
      },
    ]);
    const docB = makeDoc([
      {
        id: "ellipse_b",
        type: "ellipse",
        x: 200,
        y: 50,
        width: 80,
        height: 80,
        version: 1,
        versionNonce: 222,
      },
    ]);

    const ab = reconcileExcalidrawDocuments(docA, docB);
    const ba = reconcileExcalidrawDocuments(docB, docA);
    expect(ab.ok).toBe(true);
    expect(ba.ok).toBe(true);
    if (!ab.ok || !ba.ok) return;

    expect(ab.document.elements.map((e) => e.id).sort()).toEqual(["ellipse_b", "rect_a"]);
    expect(ba.document.elements.map((e) => e.id).sort()).toEqual(["ellipse_b", "rect_a"]);
  });

  test("resolves edits to the same element deterministically by version, versionNonce, and isDeleted", () => {
    const v1 = makeDoc([
      { id: "box", type: "rectangle", x: 0, y: 0, width: 50, height: 50, version: 1, versionNonce: 500 },
    ]);
    const v2Higher = makeDoc([
      { id: "box", type: "rectangle", x: 99, y: 0, width: 50, height: 50, version: 2, versionNonce: 900 },
    ]);
    const mergedVer = reconcileExcalidrawDocuments(v1, v2Higher);
    expect(mergedVer.ok).toBe(true);
    if (mergedVer.ok) expect(mergedVer.document.elements[0]?.x).toBe(99);

    // Equal version: lower versionNonce wins deterministically regardless of merge order.
    const tieLow = makeDoc([
      { id: "box", type: "rectangle", x: 42, y: 0, width: 50, height: 50, version: 2, versionNonce: 10 },
    ]);
    const tieHigh = makeDoc([
      { id: "box", type: "rectangle", x: 77, y: 0, width: 50, height: 50, version: 2, versionNonce: 999 },
    ]);
    const m1 = reconcileExcalidrawDocuments(tieLow, tieHigh);
    const m2 = reconcileExcalidrawDocuments(tieHigh, tieLow);
    expect(m1.ok && m2.ok).toBe(true);
    if (m1.ok && m2.ok) {
      expect(m1.document.elements[0]?.x).toBe(42);
      expect(m2.document.elements[0]?.x).toBe(42);
    }

    // Soft-deleted element at newer version wins.
    const deleted = makeDoc([
      {
        id: "box",
        type: "rectangle",
        x: 42,
        y: 0,
        width: 50,
        height: 50,
        version: 3,
        versionNonce: 123,
        isDeleted: true,
      },
    ]);
    const mDel = reconcileExcalidrawDocuments(tieLow, deleted);
    expect(mDel.ok).toBe(true);
    if (mDel.ok) expect(mDel.document.elements[0]?.isDeleted).toBe(true);
  });

  test("merges embedded raster files map by file ID", () => {
    const a = makeDoc([], {
      f1: { id: "f1", mimeType: "image/png", dataURL: "data:image/png;base64,AAAA", created: 100 },
    });
    const b = makeDoc([], {
      f2: { id: "f2", mimeType: "image/webp", dataURL: "data:image/webp;base64,BBBB", created: 200 },
    });
    const merged = reconcileExcalidrawDocuments(a, b);
    expect(merged.ok).toBe(true);
    if (merged.ok) {
      expect(Object.keys(merged.document.files).sort()).toEqual(["f1", "f2"]);
    }
  });
});
