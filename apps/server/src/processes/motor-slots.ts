export class Mailbox {
  private pending = false;
  private resolve: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  get parked() {
    return this.resolve !== null;
  }
  poke() {
    const r = this.resolve;
    if (!r) {
      this.pending = true;
      return;
    }
    this.resolve = null;
    if (this.timer) clearTimeout(this.timer);
    r();
  }
  sleep(ms: number): Promise<void> {
    if (this.pending) {
      this.pending = false;
      return Promise.resolve();
    }
    return new Promise((r) => {
      this.resolve = r;
      this.timer = setTimeout(() => {
        this.resolve = null;
        r();
      }, ms);
    });
  }
}

export class SectorSlots {
  private active = new Map<string, number>();
  private caps = new Map<string, number>();
  private queues = new Map<string, (() => void)[]>();

  async run<T>(sectorId: string, limit: number, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw new Error("Aborted");
    const cap = Math.max(1, limit);
    this.caps.set(sectorId, cap);
    this.grant(sectorId);
    const q = this.queues.get(sectorId);
    const cur = this.active.get(sectorId) ?? 0;
    if (cur < cap && (!q || q.length === 0)) {
      this.active.set(sectorId, cur + 1);
    } else {
      await new Promise<void>((resolve, reject) => {
        const list = this.queues.get(sectorId) ?? [];
        const onAbort = () => {
          const idx = list.indexOf(wake);
          if (idx >= 0) {
            list.splice(idx, 1);
            if (list.length === 0) this.queues.delete(sectorId);
            reject(new Error("Aborted"));
          }
        };
        const wake = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        list.push(wake);
        this.queues.set(sectorId, list);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    try {
      return await fn();
    } finally {
      const left = Math.max(0, (this.active.get(sectorId) ?? 1) - 1);
      if (left === 0) this.active.delete(sectorId);
      else this.active.set(sectorId, left);
      this.grant(sectorId);
      if (!this.active.has(sectorId) && !this.queues.has(sectorId)) this.caps.delete(sectorId);
    }
  }

  private grant(sectorId: string) {
    const q = this.queues.get(sectorId);
    if (!q || q.length === 0) return;
    const cap = this.caps.get(sectorId) ?? 1;
    let cur = this.active.get(sectorId) ?? 0;
    while (cur < cap && q.length > 0) {
      const wake = q.shift();
      if (!wake) break;
      cur++;
      this.active.set(sectorId, cur);
      wake();
    }
    if (q.length === 0) this.queues.delete(sectorId);
  }

  busy(sectorId: string) {
    return this.active.get(sectorId) ?? 0;
  }
}

export const defaultWorkerSlots = new SectorSlots();
