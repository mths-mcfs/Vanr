// Which open decisions the badge counts: a lead counts its sector's items, but never a debate that names another
// sector, which only an admin settles (the server's rule).
import { describe, expect, test } from "bun:test";
import { item } from "../areas/decisions/fixtures.ts";
import { resolvableDecisions } from "./waiting.ts";

describe("resolvableDecisions", () => {
  const own = item("dec_own", "cross_sector_debate", {
    sectorId: "sec_print",
    payload: { sectors: ["sec_print"] },
  });
  const across = item("dec_across", "cross_sector_debate", {
    sectorId: "sec_print",
    payload: { sectors: ["sec_print", "sec_sales"] },
  });
  const ids = (admin: boolean) =>
    resolvableDecisions([own, across], admin, new Set(["sec_print"])).map((each) => each.id);

  test("a lead counts its own sector's debate, not one naming another sector", () => {
    expect(ids(false)).toEqual(["dec_own"]);
  });

  test("an admin counts both", () => {
    expect(ids(true)).toEqual(["dec_own", "dec_across"]);
  });
});
