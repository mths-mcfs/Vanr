import { describe, expect, test } from "bun:test";
import {
  createPostgresLeaderElector,
  createSingleLeaderElector,
  LEADER_LOCK,
  type LeaderRole,
} from "../src/cluster/leader";
import {
  type HoldInstanceLockOptions,
  INSTANCE_LOCK,
  type InstanceLock,
  InstanceLocked,
} from "../src/instance-lock";

async function waitFor(predicate: () => boolean, timeoutMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await Bun.sleep(5);
  }
}

function createFakeClusterLock() {
  let holder: { id: number; onLost: () => void } | null = null;
  let nextId = 0;
  let releases = 0;
  const calls: { url: string; opts?: HoldInstanceLockOptions }[] = [];

  async function acquireLock(
    url: string,
    onLost: () => void = () => {},
    opts?: HoldInstanceLockOptions,
  ): Promise<InstanceLock> {
    calls.push({ url, opts });
    if (holder !== null) throw new InstanceLocked(opts?.lockKey ?? LEADER_LOCK);
    const mine = { id: ++nextId, onLost };
    holder = mine;
    let released = false;
    return {
      async release() {
        if (released) return;
        released = true;
        releases++;
        if (holder?.id === mine.id) holder = null;
      },
    };
  }

  return {
    acquireLock,
    calls,
    releaseCount: () => releases,
    dropCurrent() {
      const current = holder;
      holder = null;
      current?.onLost();
    },
  };
}

describe("leader-elector", () => {
  test("uses a dedicated LEADER_LOCK distinct from INSTANCE_LOCK", () => {
    expect(LEADER_LOCK).toBe(7_310_013);
    expect(LEADER_LOCK).not.toBe(INSTANCE_LOCK);
  });

  test("single leader elector stays leader between start and stop", async () => {
    const elector = createSingleLeaderElector();
    const transitions: LeaderRole[] = [];
    const unsubscribe = elector.onChange((role) => transitions.push(role));

    expect(elector.role()).toBe("stopped");
    expect(elector.isLeader()).toBe(false);

    await elector.start();
    await elector.start();
    expect(elector.role()).toBe("leader");
    expect(elector.isLeader()).toBe(true);

    unsubscribe();
    await elector.stop();
    expect(elector.role()).toBe("stopped");
    expect(elector.isLeader()).toBe(false);
    expect(transitions).toEqual(["leader"]);
  });

  test("coordinates leader and follower failover between two nodes", async () => {
    const cluster = createFakeClusterLock();
    const nodeA = createPostgresLeaderElector({
      url: "postgres://fake",
      pollMs: 15,
      acquireLock: cluster.acquireLock,
    });
    const nodeB = createPostgresLeaderElector({
      url: "postgres://fake",
      pollMs: 15,
      acquireLock: cluster.acquireLock,
    });
    const rolesA: LeaderRole[] = [];
    const rolesB: LeaderRole[] = [];
    nodeA.onChange((role) => rolesA.push(role));
    nodeB.onChange((role) => rolesB.push(role));

    await nodeA.start();
    await nodeB.start();

    expect(nodeA.role()).toBe("leader");
    expect(nodeB.role()).toBe("follower");
    expect(cluster.calls[0]?.opts).toMatchObject({
      waitMs: 0,
      lockKey: LEADER_LOCK,
      applicationName: "vanr_leader",
    });

    await nodeA.stop();
    await nodeA.stop();
    expect(nodeA.role()).toBe("stopped");
    expect(cluster.releaseCount()).toBe(1);

    await waitFor(() => nodeB.isLeader());
    expect(nodeB.role()).toBe("leader");
    expect(rolesA).toEqual(["leader", "stopped"]);
    expect(rolesB).toEqual(["follower", "leader"]);

    await nodeB.stop();
    expect(nodeB.role()).toBe("stopped");
    expect(cluster.releaseCount()).toBe(2);
  });

  test("demotes immediately on onLost and re-acquires leadership on retry", async () => {
    const cluster = createFakeClusterLock();
    const elector = createPostgresLeaderElector({
      url: "postgres://fake",
      pollMs: 15,
      acquireLock: cluster.acquireLock,
    });
    const transitions: LeaderRole[] = [];
    elector.onChange((role) => transitions.push(role));

    await elector.start();
    expect(elector.isLeader()).toBe(true);

    cluster.dropCurrent();
    expect(elector.role()).toBe("follower");
    expect(elector.isLeader()).toBe(false);

    await waitFor(() => elector.isLeader());
    expect(transitions).toEqual(["leader", "follower", "leader"]);

    await elector.stop();
  });

  test("retries after transient errors and isolates throwing listeners", async () => {
    const errors: unknown[] = [];
    let attempt = 0;
    let released = 0;
    const elector = createPostgresLeaderElector({
      url: "postgres://fake",
      pollMs: 15,
      onError: (err) => errors.push(err),
      acquireLock: async () => {
        attempt++;
        if (attempt === 1) throw new Error("connection reset");
        return {
          async release() {
            released++;
          },
        };
      },
    });
    const seen: LeaderRole[] = [];
    elector.onChange(() => {
      throw new Error("listener boom");
    });
    elector.onChange((role) => seen.push(role));

    await elector.start();
    expect(elector.role()).toBe("follower");
    await waitFor(() => elector.isLeader());
    expect(seen).toEqual(["follower", "leader"]);
    expect(errors.length).toBeGreaterThanOrEqual(3);

    await elector.stop();
    expect(released).toBe(1);
  });

  test("releases stale lock if stop runs or onLost fires before acquireLock resolves", async () => {
    let resolveAcquire!: (lock: InstanceLock) => void;
    let triggerLost!: () => void;
    let staleReleases = 0;

    const stoppedElector = createPostgresLeaderElector({
      url: "postgres://fake",
      pollMs: 15,
      acquireLock: (_url, onLost) => {
        triggerLost = onLost ?? (() => {});
        return new Promise((resolve) => {
          resolveAcquire = resolve;
        });
      },
    });

    const startPromise = stoppedElector.start();
    await stoppedElector.stop();
    resolveAcquire({
      async release() {
        staleReleases++;
      },
    });
    await startPromise;
    triggerLost();

    expect(stoppedElector.role()).toBe("stopped");
    expect(staleReleases).toBe(1);

    let lostBeforeResolveReleases = 0;
    let callCount = 0;
    const racingElector = createPostgresLeaderElector({
      url: "postgres://fake",
      pollMs: 15,
      acquireLock: async (_url, onLost) => {
        callCount++;
        if (callCount === 1) onLost?.();
        return {
          async release() {
            lostBeforeResolveReleases++;
          },
        };
      },
    });
    const transitions: LeaderRole[] = [];
    racingElector.onChange((role) => transitions.push(role));

    await racingElector.start();
    expect(lostBeforeResolveReleases).toBe(1);
    await waitFor(() => racingElector.isLeader());
    expect(transitions).toEqual(["follower", "leader"]);

    await racingElector.stop();
    expect(lostBeforeResolveReleases).toBe(2);
  });

  test("stop cancels pending retry timer without acquiring later", async () => {
    let calls = 0;
    const elector = createPostgresLeaderElector({
      url: "postgres://fake",
      pollMs: 20,
      acquireLock: async () => {
        calls++;
        throw new InstanceLocked(LEADER_LOCK);
      },
    });

    await elector.start();
    expect(elector.role()).toBe("follower");
    await elector.stop();
    const callsAtStop = calls;
    await Bun.sleep(60);
    expect(calls).toBe(callsAtStop);
    expect(elector.role()).toBe("stopped");
  });
});
