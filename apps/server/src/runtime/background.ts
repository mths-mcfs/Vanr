// Background work the server tracks (notification delivery, debate rounds, routines): `settle` waits for running work including work started during the wait, stop waits for what's in progress, and a piece's error is logged and breaks nothing.
import { log } from "../logger";

export class BackgroundWork {
  private readonly running = new Set<Promise<unknown>>();

  track(work: Promise<unknown>, what: string): void {
    const tracked: Promise<unknown> = work
      .catch((err) => log.error("runtime.background_failed", { what, err }))
      .finally(() => this.running.delete(tracked));
    this.running.add(tracked);
  }

  async settle(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running]);
  }

  stop(): Promise<void> {
    return this.settle();
  }
}
