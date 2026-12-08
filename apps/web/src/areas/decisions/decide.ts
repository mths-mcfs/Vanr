// Resolving and dismissing an item. A 409 means the item moved since the person opened it (someone else
// decided, the effect behind an approval changed, the run that asked ended): nothing was written, and the
// screen says so with a way to reload, instead of a toast that goes away. Any other refusal is a toast.
import { isApiError } from "@vanr/client";
import { type KeyPrefix, useApiMutation } from "@vanr/client/react";
import type { DecisionItem } from "@vanr/contract";
import { useToast } from "@vanr/ui";
import { useRef, useState } from "react";
import { useErrorMessage } from "../../app/screens.tsx";
import { useMessages } from "../../i18n/react.tsx";
import type { ResolveBody } from "./payload.ts";

/**
 * What a conflict's Reload reads again: everything a resolution makes stale, and the wiki pages an edit was
 * drafted over, so the next attempt sends the effect's current hash and the page's current version.
 */
export function reloadAfterConflict(
  workspaceId: string,
  item: Pick<DecisionItem, "id" | "approvalId">,
): KeyPrefix[] {
  return [
    ...staleAfter(workspaceId, item),
    { method: "getWikiPage", args: { workspaceId } },
    { method: "listWikiPages", args: { workspaceId } },
  ];
}

/** The reads a resolution makes stale: the item, the queue, the coverage and, for an approval, its card. */
export function staleAfter(workspaceId: string, item: Pick<DecisionItem, "id" | "approvalId">): KeyPrefix[] {
  return [
    { method: "getDecision", args: { workspaceId, decisionId: item.id } },
    { method: "listDecisions", args: { workspaceId } },
    { method: "getDecisionCoverage", args: { workspaceId } },
    ...(item.approvalId === null
      ? []
      : [
          { method: "getApproval" as const, args: { workspaceId, approvalId: item.approvalId } },
          { method: "listApprovals" as const, args: { workspaceId } },
        ]),
  ];
}

export function useDecide(workspaceId: string, item: Pick<DecisionItem, "id" | "approvalId">) {
  const t = useMessages("decisions");
  const toast = useToast();
  const describe = useErrorMessage("decisions");
  const [conflict, setConflict] = useState<unknown>(null);
  const busy = useRef(false);
  const invalidates = () => staleAfter(workspaceId, item);
  const resolve = useApiMutation("resolveDecision", { invalidates });
  const dismiss = useApiMutation("dismissDecision", { invalidates });
  const callbacks = (done: string, after?: () => void, onConflict?: () => void) => ({
    onSuccess: () => {
      setConflict(null);
      toast.push({ tone: "success", title: done });
      after?.();
    },
    onError: (error: unknown) => {
      if (isApiError(error) && error.status === 409) {
        setConflict(error);
        onConflict?.();
      } else toast.push({ tone: "danger", title: describe(error) });
    },
    onSettled: () => {
      busy.current = false;
    },
  });
  /** Starts once: a second click before the pending flag reaches the screen is dropped. */
  const once = (start: () => void) => {
    if (busy.current) return;
    busy.current = true;
    start();
  };
  return {
    pending: resolve.isPending || dismiss.isPending,
    /** The 409 the last attempt got, until the person reloads. */
    conflict,
    clearConflict: () => setConflict(null),
    resolve: (body: ResolveBody, after?: () => void) =>
      once(() =>
        resolve.mutate(
          { workspaceId, decisionId: item.id, body },
          callbacks(body.choice === "reject" ? t("toast.rejected") : t("toast.resolved"), after),
        ),
      ),
    /** `close` runs once the dismissal is done, or refused with a 409 that the page shows. */
    dismiss: (note: string, close?: () => void) =>
      once(() =>
        dismiss.mutate(
          { workspaceId, decisionId: item.id, body: note.trim() === "" ? {} : { note: note.trim() } },
          callbacks(t("toast.dismissed"), close, close),
        ),
      ),
  };
}

export type Decide = ReturnType<typeof useDecide>;
