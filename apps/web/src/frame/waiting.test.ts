import { describe, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createClient } from "@vanr/client";
import { VanrProvider } from "@vanr/client/react";
import { createElement, type ReactNode } from "react";
import { item } from "../areas/decisions/fixtures.ts";
import { namesOtherSector, navCountState, useWaitingDecisions } from "./waiting.ts";

describe("namesOtherSector", () => {
  test("matches only cross_sector_debate with an entry distinct from sectorId", () => {
    expect(
      namesOtherSector(
        item("dec_own", "cross_sector_debate", {
          sectorId: "sec_print",
          payload: { sectors: ["sec_print"] },
        }),
      ),
    ).toBe(false);
    expect(
      namesOtherSector(
        item("dec_cross", "cross_sector_debate", {
          sectorId: "sec_print",
          payload: { sectors: ["sec_print", "sec_sales"] },
        }),
      ),
    ).toBe(true);
    expect(
      namesOtherSector(
        item("dec_bad", "cross_sector_debate", {
          sectorId: "sec_print",
          payload: { sectors: ["sec_print", null] },
        }),
      ),
    ).toBe(true);
    expect(
      namesOtherSector(item("dec_missing", "cross_sector_debate", { sectorId: "sec_print", payload: {} })),
    ).toBe(false);
    expect(
      namesOtherSector(
        item("dec_gap", "knowledge_gap", { sectorId: "sec_print", payload: { sectors: ["sec_sales"] } }),
      ),
    ).toBe(false);
  });
});

describe("navCountState", () => {
  test("maps undefined, numbers, and atLeast bounds", () => {
    expect(navCountState(undefined)).toEqual({ count: 0, atLeast: false, active: false });
    expect(navCountState(0)).toEqual({ count: 0, atLeast: false, active: false });
    expect(navCountState(3)).toEqual({ count: 3, atLeast: false, active: true });
    expect(navCountState({ count: 0, atLeast: true })).toEqual({ count: 0, atLeast: true, active: true });
    expect(navCountState({ count: 5, atLeast: true })).toEqual({ count: 5, atLeast: true, active: true });
  });
});

describe("useWaitingDecisions", () => {
  const makeHarness = (fetchImpl: (url: string) => Promise<Response>) => {
    const urls: string[] = [];
    const client = createClient({
      baseUrl: "http://vanr.test",
      fetch: async (url) => {
        urls.push(url);
        return fetchImpl(url);
      },
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(VanrProvider, { client, queryClient }, children);
    return { urls, wrapper };
  };

  test("stays loading and issues no request when enabled is false", async () => {
    const { urls, wrapper } = makeHarness(async () =>
      Response.json({ actionable: 4, urgent: 2, approvals: 1, other: 3 }),
    );
    const { result } = renderHook(() => useWaitingDecisions("ws_1", "member", "usr_1", undefined, false), {
      wrapper,
    });
    expect(result.current.state).toBe("loading");
    await act(async () => {
      await Promise.resolve();
    });
    expect(urls).toEqual([]);
  });

  test("transitions from loading to ready with actionable and urgent counts from one request", async () => {
    let resolveFetch!: (response: Response) => void;
    const { urls, wrapper } = makeHarness(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const { result } = renderHook(() => useWaitingDecisions("ws_1", "admin", "usr_1", 99), { wrapper });
    expect(result.current.state).toBe("loading");
    await act(async () => {
      resolveFetch(Response.json({ actionable: 5, urgent: 3, approvals: 2, other: 3 }));
    });
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(result.current).toMatchObject({ state: "ready", count: 5, urgent: 3, truncated: false });
    expect(urls).toEqual(["http://vanr.test/api/v1/workspaces/ws_1/decisions/actionable-summary"]);
  });

  test("reports failed on error and recovers when retry is called", async () => {
    let attempt = 0;
    const { wrapper } = makeHarness(async () => {
      attempt += 1;
      if (attempt === 1) {
        return Response.json({ error: { code: "forbidden", message: "boom" } }, { status: 403 });
      }
      return Response.json({ actionable: 2, urgent: 1, approvals: 1, other: 1 });
    });
    const { result } = renderHook(() => useWaitingDecisions("ws_1", "member", "usr_1", undefined), {
      wrapper,
    });
    await waitFor(() => expect(result.current.state).toBe("failed"));
    await act(async () => {
      result.current.retry();
    });
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(result.current).toMatchObject({ state: "ready", count: 2, urgent: 1, truncated: false });
    expect(attempt).toBe(2);
  });
});
