import {
  type HoldInstanceLockOptions,
  holdInstanceLock,
  type InstanceLock,
  InstanceLocked,
} from "../instance-lock";
import { log } from "../logger";

export const LEADER_LOCK = 7_310_013;

export type LeaderRole = "leader" | "follower" | "stopped";

export interface LeaderElector {
  role(): LeaderRole;
  isLeader(): boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  onChange(listener: (role: LeaderRole) => void): () => void;
}

export interface PostgresLeaderElectorOptions {
  url: string;
  pollMs?: number;
  lockKey?: number;
  applicationName?: string;
  acquireLock?: (url: string, onLost?: () => void, opts?: HoldInstanceLockOptions) => Promise<InstanceLock>;
  onError?: (err: unknown) => void;
}

function createRoleNotifier(onError: (err: unknown) => void) {
  let current: LeaderRole = "stopped";
  const listeners = new Set<(role: LeaderRole) => void>();

  return {
    role: () => current,
    isLeader: () => current === "leader",
    onChange(listener: (role: LeaderRole) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    transition(next: LeaderRole) {
      if (current === next) return;
      current = next;
      for (const listener of [...listeners]) {
        try {
          listener(next);
        } catch (err) {
          onError(err);
        }
      }
    },
  };
}

export function createSingleLeaderElector(): LeaderElector {
  const state = createRoleNotifier((err) => log.warn("cluster.leader_listener_failed", { err }));

  return {
    role: state.role,
    isLeader: state.isLeader,
    onChange: state.onChange,
    async start() {
      state.transition("leader");
    },
    async stop() {
      state.transition("stopped");
    },
  };
}

export function createPostgresLeaderElector(opts: PostgresLeaderElectorOptions): LeaderElector {
  const rawPoll = opts.pollMs ?? 2_000;
  const pollMs = Math.max(10, Number.isFinite(rawPoll) ? rawPoll : 2_000);
  const lockKey = opts.lockKey ?? LEADER_LOCK;
  const applicationName = opts.applicationName ?? "vanr_leader";
  const acquireLock = opts.acquireLock ?? holdInstanceLock;
  const onError = opts.onError ?? ((err: unknown) => log.warn("cluster.leader_elect_failed", { err }));
  const state = createRoleNotifier(onError);

  let started = false;
  let generation = 0;
  let lockToken = 0;
  let lock: InstanceLock | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;

  function scheduleRetry(myGen: number) {
    if (!started || myGen !== generation || timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      if (!started || myGen !== generation) return;
      void attempt(myGen);
    }, pollMs);
    timer.unref?.();
  }

  async function attempt(myGen: number): Promise<void> {
    if (!started || myGen !== generation) return;
    const token = ++lockToken;
    let lostBeforeResolve = false;

    const onLost = () => {
      if (!started || myGen !== generation || token !== lockToken) return;
      lostBeforeResolve = true;
      lock = null;
      state.transition("follower");
      scheduleRetry(myGen);
    };

    try {
      const acquired = await acquireLock(opts.url, onLost, {
        waitMs: 0,
        lockKey,
        applicationName,
      });
      if (!started || myGen !== generation || token !== lockToken || lostBeforeResolve) {
        await acquired.release().catch(onError);
        return;
      }
      lock = acquired;
      state.transition("leader");
    } catch (err) {
      if (!started || myGen !== generation || token !== lockToken) return;
      if (!(err instanceof InstanceLocked)) {
        onError(err);
      }
      state.transition("follower");
      scheduleRetry(myGen);
    }
  }

  return {
    role: state.role,
    isLeader: state.isLeader,
    onChange: state.onChange,
    start() {
      if (started) return inFlight ?? Promise.resolve();
      started = true;
      const myGen = ++generation;
      const run = attempt(myGen).finally(() => {
        if (inFlight === run) inFlight = null;
      });
      inFlight = run;
      return run;
    },
    async stop() {
      started = false;
      generation++;
      lockToken++;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      const held = lock;
      lock = null;
      state.transition("stopped");
      if (held) {
        await held.release().catch(onError);
      }
    },
  };
}
