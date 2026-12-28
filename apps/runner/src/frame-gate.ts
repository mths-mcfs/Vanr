interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
};

export class FrameGate<F> {
  private last = 0;
  private started = false;
  private stopped = false;
  private held: F | null = null;
  private timer: unknown = null;

  constructor(
    private fps: number,
    private readonly emit: (frame: F) => void,
    private readonly clock: Clock = realClock,
    private readonly dropped: (frame: F) => void = () => {},
  ) {}

  setFps(fps: number): void {
    this.fps = fps;
  }

  offer(frame: F): void {
    if (this.stopped) return;
    const wait = this.last + 1000 / this.fps - this.clock.now();
    if (wait <= 0 && this.timer === null) {
      this.send(frame);
      return;
    }
    if (this.held !== null) this.dropped(this.held);
    this.held = frame;
    if (this.timer !== null) return;
    this.timer = this.clock.setTimeout(
      () => {
        this.timer = null;
        const next = this.held;
        this.held = null;
        if (next !== null) this.send(next);
      },
      Math.max(0, wait),
    );
  }

  /** First frame can arrive after screencast; skip if older than sent. */
  first(frame: F): void {
    if (this.started || this.stopped) return;
    this.send(frame);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
    if (this.held !== null) this.dropped(this.held);
    this.held = null;
  }

  private send(frame: F): void {
    this.started = true;
    this.last = this.clock.now();
    this.emit(frame);
  }
}
