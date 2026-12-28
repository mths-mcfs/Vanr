import { type QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useEffect, useMemo } from "react";
import type { VanrClient } from "../client.ts";
import type { RealtimeClient } from "../realtime/socket.ts";
import { invalidateForChannelResync, invalidateForEvent } from "./invalidation.ts";
import { clientKey } from "./keys.ts";

interface VanrContextValue {
  client: VanrClient;
  realtime: RealtimeClient | null;
}

const VanrContext = createContext<VanrContextValue | null>(null);

export interface VanrProviderProps {
  client: VanrClient;
  realtime?: RealtimeClient | null;
  queryClient?: QueryClient;
  children?: ReactNode;
}

export function VanrProvider({ client, realtime = null, queryClient, children }: VanrProviderProps) {
  const value = useMemo(() => ({ client, realtime }), [client, realtime]);
  const inner = (
    <VanrContext.Provider value={value}>
      <RealtimeBridge realtime={realtime} />
      {children}
    </VanrContext.Provider>
  );
  return queryClient ? <QueryClientProvider client={queryClient}>{inner}</QueryClientProvider> : inner;
}

function RealtimeBridge({ realtime }: { realtime: RealtimeClient | null }) {
  const qc = useQueryClient();
  const { client } = useVanrContext();
  useEffect(() => {
    if (!realtime) return;
    const offEvent = realtime.onAny((event) => {
      void invalidateForEvent(qc, event, realtime.workspaceId, client);
    });
    const offResync = realtime.onChannelResync((channelId) => {
      void invalidateForChannelResync(qc, realtime.workspaceId, channelId, client);
    });
    const offReady = realtime.onStatus((status) => {
      if (status === "open") void qc.invalidateQueries({ queryKey: clientKey(client) });
    });
    // Deferred one microtask so StrictMode's remount does not open and immediately close a socket.
    let live = true;
    queueMicrotask(() => {
      if (live) realtime.start();
    });
    return () => {
      live = false;
      offEvent();
      offResync();
      offReady();
      realtime.stop();
    };
  }, [qc, realtime, client]);
  return null;
}

export function useVanrContext(): VanrContextValue {
  const value = useContext(VanrContext);
  if (!value) throw new Error("Vanr hooks need a <VanrProvider> above them");
  return value;
}
