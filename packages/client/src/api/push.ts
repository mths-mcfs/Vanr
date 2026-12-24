// Typed Web Push helpers over the canonical push endpoints defined in `./work.ts`
// (`getPushKey`, `createPushSubscription`, `clearPushSubscriptions`).
import type { VanrClient } from "../client.ts";
import type { CallOptions } from "../endpoint.ts";

export interface PushKeyResponse {
  publicKey: string;
}

export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface PushSubscriptionResult {
  id: string;
}

export interface PushUnsubscribeResult {
  removed: number;
}

type PushClient = Pick<VanrClient, "api">;

export function getPushKey(client: PushClient, options?: CallOptions): Promise<PushKeyResponse> {
  return client.api.getPushKey(undefined, options);
}

export function subscribePush(
  client: PushClient,
  subscription: PushSubscriptionInput,
  options?: CallOptions,
): Promise<PushSubscriptionResult> {
  return client.api.createPushSubscription(
    {
      body: {
        endpoint: subscription.endpoint,
        keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth },
      },
    },
    options,
  );
}

export function unsubscribePush(
  client: PushClient,
  endpoint: string,
  options?: CallOptions,
): Promise<PushUnsubscribeResult> {
  return client.api.clearPushSubscriptions({ query: { endpoint } }, options);
}
