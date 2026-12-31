import { expect, test } from "bun:test";

// The DOM globals must not leak into the other test files, so this file runs itself in a child process.
if (process.env.VANR_CLIENT_DOM_TEST !== "1") {
  test("react hooks in an isolated DOM", async () => {
    const child = Bun.spawn([process.execPath, "test", import.meta.path], {
      env: { ...process.env, VANR_CLIENT_DOM_TEST: "1" },
      stdout: "ignore",
      stderr: "pipe",
    });
    const output = await new Response(child.stderr).text();
    expect(await child.exited, output).toBe(0);
  }, 20_000);
} else {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register({ url: "http://localhost" });
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const { spyOn } = await import("bun:test");
  const { act, StrictMode } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { QueryClient } = await import("@tanstack/react-query");
  const { createClient } = await import("../src/client.ts");
  const { RealtimeClient, STABLE_AFTER_MS } = await import("../src/realtime/socket.ts");
  const { createFakeServer, fakeSockets, ManualClock } = await import("../src/testing/index.ts");
  const { VanrProvider, useApiMutation, useApiQuery, useRealtimeEvent } = await import(
    "../src/react/index.ts"
  );
  const { clientKey } = await import("../src/react/keys.ts");

  function setup() {
    const server = createFakeServer({ now: () => new Date("2026-11-03T10:00:00.000Z") });
    const client = createClient({ fetch: server.fetch });
    const sockets = fakeSockets();
    const clock = new ManualClock();
    const realtime = new RealtimeClient({
      workspaceId: server.sample.workspaceId,
      baseUrl: "http://localhost",
      createSocket: sockets.create,
      clock,
      random: () => 1,
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    return { server, client, sockets, clock, realtime, queryClient, host, root };
  }

  const settle = async () => {
    for (let i = 0; i < 5; i++) await act(() => new Promise((r) => setTimeout(r, 0)));
  };

  test("switching clients on one QueryClient never renders the previous identity's data", async () => {
    const t = setup();
    const workspaceId = t.server.sample.workspaceId;
    const [channel] = t.server.state.channels;
    if (!channel) throw new Error("missing sample channel");
    channel.visibility = "private";
    channel.memberIds = ["user_ada"];
    const args = { workspaceId, channelId: channel.id };
    const seen: (string | undefined)[] = [];
    function Messages() {
      const q = useApiQuery("listChannelMessages", args, { staleTime: Infinity });
      seen.push(q.data?.[0]?.body);
      return <p>{[q.status, q.data?.[0]?.body].join("|")}</p>;
    }
    const render = (client: typeof t.client) =>
      act(() =>
        t.root.render(
          <VanrProvider client={client} queryClient={t.queryClient}>
            <Messages />
          </VanrProvider>,
        ),
      );
    await render(t.client);
    await settle();
    expect(t.host.textContent).toBe("success|Morning! Pier test at 2pm.");
    seen.length = 0;
    t.server.signIn("user_sam");
    const sam = createClient({ fetch: t.server.fetch });
    await render(sam);
    await settle();
    expect(t.host.textContent).toBe("error|");
    expect(seen).not.toContain("Morning! Pier test at 2pm.");
    await act(() => t.root.unmount());
    t.queryClient.clear();
  });

  test("a query renders, an event refetches it, and unmounting stops the socket", async () => {
    const t = setup();
    const workspaceId = t.server.sample.workspaceId;
    const channelId = t.server.sample.defaultChannelId;
    let renders = 0;
    function Messages() {
      renders++;
      const q = useApiQuery("listChannelMessages", { workspaceId, channelId });
      return (
        <ul>
          {q.data?.map((m) => (
            <li key={m.id}>{m.body}</li>
          ))}
        </ul>
      );
    }
    await act(() =>
      t.root.render(
        <VanrProvider client={t.client} realtime={t.realtime} queryClient={t.queryClient}>
          <Messages />
        </VanrProvider>,
      ),
    );
    await settle();
    expect(t.host.textContent).toBe("Morning! Pier test at 2pm.I'll bring the spare buoy.");
    expect(t.realtime.status).toBe("connecting");
    t.sockets.last.open();
    expect(t.realtime.status).toBe("open");

    const posted = await createClient({ fetch: t.server.fetch }).api.createChannelMessage({
      workspaceId,
      channelId,
      body: { body: "Tide is turning.", clientId: "p_9" },
    });
    await act(() =>
      t.sockets.last.push({ type: "event", channelId, event: { type: "message.posted", message: posted } }),
    );
    await settle();
    expect(t.host.textContent).toContain("Tide is turning.");
    expect(renders).toBeGreaterThan(1);

    await act(() => t.root.unmount());
    expect(t.realtime.status).toBe("stopped");
    expect(t.sockets.last.closedWith?.code).toBe(1000);
  });

  test("message.posted patches active cache with zero list refetch, while channel resync triggers full refetch", async () => {
    const t = setup();
    const workspaceId = t.server.sample.workspaceId;
    const channelId = t.server.sample.defaultChannelId;
    let messageFetches = 0;
    const countingFetch: typeof t.server.fetch = (input, init) => {
      if (input.includes(`/channels/${channelId}/messages`) && (init?.method ?? "GET") === "GET") {
        messageFetches += 1;
      }
      return t.server.fetch(input, init);
    };
    const client = createClient({ fetch: countingFetch });
    function Messages() {
      const q = useApiQuery("listChannelMessages", { workspaceId, channelId, query: { limit: 50 } });
      return (
        <ul>
          {q.data?.map((m) => (
            <li key={m.id}>{m.body}</li>
          ))}
        </ul>
      );
    }
    await act(() =>
      t.root.render(
        <VanrProvider client={client} realtime={t.realtime} queryClient={t.queryClient}>
          <Messages />
        </VanrProvider>,
      ),
    );
    await settle();
    await act(() => t.sockets.last.open());
    await settle();
    const fetchesBeforeEvent = messageFetches;

    const posted = await createClient({ fetch: t.server.fetch }).api.createChannelMessage({
      workspaceId,
      channelId,
      body: { body: "Patched live without refetch.", clientId: "p_patch_1" },
    });
    await act(() =>
      t.sockets.last.push({ type: "event", channelId, event: { type: "message.posted", message: posted } }),
    );
    await settle();
    expect(t.host.textContent).toContain("Patched live without refetch.");
    expect(messageFetches).toBe(fetchesBeforeEvent);

    await createClient({ fetch: t.server.fetch }).api.createChannelMessage({
      workspaceId,
      channelId,
      body: { body: "Recovered on resync.", clientId: "p_resync_1" },
    });
    await act(() =>
      t.sockets.last.push({
        type: "subscribed",
        channelId,
        seq: 10,
        epoch: "ep_2",
        resync: true,
        reason: "evicted",
      }),
    );
    await settle();
    expect(messageFetches).toBeGreaterThan(fetchesBeforeEvent);
    expect(t.host.textContent).toContain("Recovered on resync.");

    await act(() => t.root.unmount());
    t.queryClient.clear();
  });

  test("a mutation refetches what it declares, and a reconnect refetches everything", async () => {
    const t = setup();
    const workspaceId = t.server.sample.workspaceId;
    let create: ((name: string) => void) | null = null;
    const heard: string[] = [];
    function Channels() {
      const list = useApiQuery("listChannels", { workspaceId });
      const add = useApiMutation("createChannel", {
        invalidates: () => [{ method: "listChannels", args: { workspaceId } }],
      });
      useRealtimeEvent("runner.paired", (e) => heard.push(e.payload.runnerId));
      create = (name) => add.mutate({ workspaceId, body: { name, visibility: "public" } });
      return <p>{list.data?.map((c) => c.name).join(",")}</p>;
    }
    await act(() =>
      t.root.render(
        <VanrProvider client={t.client} realtime={t.realtime} queryClient={t.queryClient}>
          <Channels />
        </VanrProvider>,
      ),
    );
    await settle();
    expect(t.host.textContent).toBe("general,firmware,field-tests");

    await t.client.api.createChannel({ workspaceId, body: { name: "handshake", visibility: "public" } });
    await act(() => t.sockets.last.open());
    await settle();
    expect(t.host.textContent).toBe("general,firmware,field-tests");

    await act(() => create?.("tides"));
    await settle();
    expect(t.host.textContent).toBe("general,firmware,field-tests,handshake,tides");

    t.sockets.last.drop();
    const firmware = t.server.state.channels[1];
    if (firmware) t.server.state.channels.push({ ...firmware, id: "ch_late", name: "late" });
    t.clock.advance(500);
    await act(() => t.sockets.last.open());
    await settle();
    expect(t.host.textContent).toContain("late");

    await act(() =>
      t.sockets.last.push({ type: "event", event: { type: "runner.paired", runnerId: "rnr_1" } }),
    );
    expect(heard).toEqual(["rnr_1"]);
    await act(() => t.root.unmount());
  });

  test("invalidates clientKey on every reconnect and resync, never on initial connect", async () => {
    const t = setup();
    const invalidate = spyOn(t.queryClient, "invalidateQueries");
    const workspaceId = t.server.sample.workspaceId;
    const expectedKey = clientKey(t.client);
    function Channels() {
      const list = useApiQuery("listChannels", { workspaceId });
      return <p>{list.data?.length ?? 0}</p>;
    }
    await act(() =>
      t.root.render(
        <VanrProvider client={t.client} realtime={t.realtime} queryClient={t.queryClient}>
          <Channels />
        </VanrProvider>,
      ),
    );
    await settle();
    expect(t.realtime.status).toBe("connecting");
    await act(() => t.sockets.last.open());
    await settle();
    expect(invalidate).toHaveBeenCalledTimes(0);

    t.sockets.last.drop();
    t.clock.advance(500);
    await act(() => t.sockets.last.open());
    await settle();
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenNthCalledWith(1, { queryKey: expectedKey });

    t.clock.advance(STABLE_AFTER_MS);
    t.sockets.last.drop();
    t.clock.advance(500);
    await act(() => t.sockets.last.open());
    await settle();
    expect(invalidate).toHaveBeenCalledTimes(2);
    expect(invalidate).toHaveBeenNthCalledWith(2, { queryKey: expectedKey });

    await act(() => t.sockets.last.push({ type: "resync", scope: "workspace" }));
    await settle();
    expect(invalidate).toHaveBeenCalledTimes(3);
    expect(invalidate).toHaveBeenNthCalledWith(3, { queryKey: expectedKey });

    invalidate.mockRestore();
    await act(() => t.root.unmount());
    t.queryClient.clear();
  });

  test("invalidates once when initial connect fails before opening and retries", async () => {
    const t = setup();
    const invalidate = spyOn(t.queryClient, "invalidateQueries");
    const expectedKey = clientKey(t.client);
    await act(() =>
      t.root.render(
        <VanrProvider client={t.client} realtime={t.realtime} queryClient={t.queryClient}>
          <p>ok</p>
        </VanrProvider>,
      ),
    );
    await settle();
    expect(t.realtime.status).toBe("connecting");
    t.sockets.last.drop();
    expect(t.realtime.status).toBe("reconnecting");
    t.clock.advance(500);
    await act(() => t.sockets.last.open());
    await settle();
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenNthCalledWith(1, { queryKey: expectedKey });

    invalidate.mockRestore();
    await act(() => t.root.unmount());
    t.queryClient.clear();
  });

  test("pre-opened socket skips mount invalidation and invalidates on subsequent reconnect", async () => {
    const t = setup();
    const invalidate = spyOn(t.queryClient, "invalidateQueries");
    t.realtime.start();
    t.sockets.last.open();
    expect(t.realtime.status).toBe("open");

    await act(() =>
      t.root.render(
        <VanrProvider client={t.client} realtime={t.realtime} queryClient={t.queryClient}>
          <p>ok</p>
        </VanrProvider>,
      ),
    );
    await settle();
    expect(invalidate).toHaveBeenCalledTimes(0);

    t.sockets.last.drop();
    t.clock.advance(500);
    await act(() => t.sockets.last.open());
    await settle();
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenNthCalledWith(1, { queryKey: clientKey(t.client) });

    invalidate.mockRestore();
    await act(() => t.root.unmount());
    t.queryClient.clear();
  });

  test("under StrictMode the provider opens one socket, skips initial invalidation, and invalidates on reconnect", async () => {
    const t = setup();
    const invalidate = spyOn(t.queryClient, "invalidateQueries");
    await act(() =>
      t.root.render(
        <StrictMode>
          <VanrProvider client={t.client} realtime={t.realtime} queryClient={t.queryClient}>
            <p>ok</p>
          </VanrProvider>
        </StrictMode>,
      ),
    );
    await settle();
    expect(t.sockets.sockets).toHaveLength(1);
    expect(t.realtime.status).toBe("connecting");
    await act(() => t.sockets.last.open());
    await settle();
    expect(invalidate).toHaveBeenCalledTimes(0);

    t.sockets.last.drop();
    t.clock.advance(500);
    await act(() => t.sockets.last.open());
    await settle();
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenNthCalledWith(1, { queryKey: clientKey(t.client) });

    invalidate.mockRestore();
    await act(() => t.root.unmount());
    expect(t.realtime.status).toBe("stopped");
    t.queryClient.clear();
  });

  test("switching client and realtime skips initial invalidation and invalidates only the new client key on reconnect", async () => {
    const t = setup();
    const invalidate = spyOn(t.queryClient, "invalidateQueries");
    await act(() =>
      t.root.render(
        <VanrProvider client={t.client} realtime={t.realtime} queryClient={t.queryClient}>
          <p>ok</p>
        </VanrProvider>,
      ),
    );
    await settle();
    await act(() => t.sockets.last.open());
    await settle();
    expect(invalidate).toHaveBeenCalledTimes(0);

    const oldSocket = t.sockets.last;
    const nextClient = createClient({ fetch: t.server.fetch });
    const nextSockets = fakeSockets();
    const nextRealtime = new RealtimeClient({
      workspaceId: "ws_2",
      baseUrl: "http://localhost",
      createSocket: nextSockets.create,
      clock: t.clock,
      random: () => 1,
    });

    await act(() =>
      t.root.render(
        <VanrProvider client={nextClient} realtime={nextRealtime} queryClient={t.queryClient}>
          <p>ok</p>
        </VanrProvider>,
      ),
    );
    await settle();
    expect(t.realtime.status).toBe("stopped");
    expect(oldSocket.closedWith?.code).toBe(1000);
    await act(() => nextSockets.last.open());
    await settle();
    expect(invalidate).toHaveBeenCalledTimes(0);

    nextSockets.last.drop();
    t.clock.advance(500);
    await act(() => nextSockets.last.open());
    await settle();
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenNthCalledWith(1, { queryKey: clientKey(nextClient) });

    invalidate.mockRestore();
    await act(() => t.root.unmount());
    t.queryClient.clear();
  });
}
