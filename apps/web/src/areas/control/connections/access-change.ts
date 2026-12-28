import { useQueryClient } from "@tanstack/react-query";
import { isApiError } from "@vanr/client";
import { prefixKey, useApiMutation, useVanrClient } from "@vanr/client/react";
import type { AgentAccess, ScopeGrant } from "@vanr/contract";
import { useOutcome } from "../shared.tsx";
import { type ConnLevel, everythingSpelledOut, withBuiltin, withLevel } from "./levels.ts";
import { useForgetOnLoss, useOneChange } from "./shared.tsx";

const READS = ["getAgentAccess", "listAgentScopes"] as const;
/** What a stale column or agent shows in: the matrix, the agent's page and its access. */
const STALE = ["listAgents", "getAgent", ...READS] as const;

const isStale = (error: unknown) =>
  isApiError(error) &&
  ((error.status === 400 && error.code === "access.unknown_connection") ||
    (error.status === 409 && error.code === "agent.archived"));

export function useAccessChange(workspaceId: string, agentId: string, onDone?: () => void) {
  const client = useVanrClient();
  const queryClient = useQueryClient();
  const outcome = useOutcome();
  const change = useOneChange();
  const forget = useForgetOnLoss(workspaceId, READS);
  const args = { workspaceId, agentId };
  const invalidates = () => [
    { method: "getAgentAccess" as const, args },
    { method: "listAgentScopes" as const, args },
  ];
  const scopes = useApiMutation("setAgentScopes", { invalidates });
  const everything = useApiMutation("setAgentAccess", { invalidates });
  const reload = () => {
    for (const { method, args: of } of invalidates())
      void queryClient.invalidateQueries({ queryKey: prefixKey(client, { method, args: of }) });
  };
  const failed = (error: unknown) => {
    forget(error);
    if (isStale(error))
      for (const method of STALE)
        void queryClient.invalidateQueries({
          queryKey: prefixKey(client, { method, args: { workspaceId } }),
        });
    outcome.failed(error);
  };
  const run = (work: () => Promise<"written" | "unchanged">) =>
    change.run(() => work().then((done) => (done === "written" ? onDone?.() : reload()), failed));
  const rewrite = (next: (current: ScopeGrant[]) => ScopeGrant[]) =>
    run(() =>
      client
        .call("listAgentScopes", args)
        .then((current) =>
          scopes.mutateAsync({ ...args, body: { scopes: next(current.scopes), version: current.version } }),
        )
        .then(() => "written" as const),
    );
  return {
    pending: change.busy,
    onFocusCapture: change.onFocusCapture,
    setLevel: (connection: AgentAccess["connectors"][number], level: ConnLevel) =>
      rewrite((current) => withLevel(current, connection, level)),
    setBuiltin: (scope: string, on: boolean) => rewrite((current) => withBuiltin(current, scope, on)),
    // From the access as it is now: when someone else already made the switch, nothing is written and
    // the screen catches up, so a stale screen never widens or resets what they saved.
    setEverything: (on: boolean) =>
      run(() =>
        client.call("getAgentAccess", args).then((access) => {
          if (access.all === on) return "unchanged" as const;
          const write = on
            ? everything.mutateAsync({ ...args, body: { all: true } })
            : scopes.mutateAsync({
                ...args,
                body: { scopes: everythingSpelledOut(access), version: access.version },
              });
          return write.then(() => "written" as const);
        }),
      ),
  };
}
