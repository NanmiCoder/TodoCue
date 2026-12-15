/**
 * A one-shot timer for a wall-clock deadline that stays correct across sleep and clock changes.
 *
 * Node timers count monotonic time, which on some systems stops while the machine sleeps, so one
 * long `setTimeout` can fire hours late after a wake. This timer never waits more than `maxStepMs`
 * at a time: each step re-reads `now()` and fires once the deadline has passed. A deadline that is
 * already past fires on the next turn of the event loop. Timers are `unref`ed so they never keep a
 * process alive on their own.
 */
export class WallClockTimer {
  private handle: ReturnType<typeof setTimeout> | undefined;
  private deadline = Infinity;

  constructor(
    private readonly now: () => number,
    private readonly fire: () => void,
    private readonly maxStepMs = 60_000,
  ) {}

  /** Fire once at `deadline` (ms since epoch); replaces any earlier deadline. Infinity or NaN cancels. */
  at(deadline: number): void {
    this.cancel();
    if (!Number.isFinite(deadline)) return;
    this.deadline = deadline;
    this.arm();
  }

  cancel(): void {
    if (this.handle !== undefined) clearTimeout(this.handle);
    this.handle = undefined;
    this.deadline = Infinity;
  }

  get pending(): boolean {
    return this.handle !== undefined;
  }

  private arm(): void {
    const remaining = this.deadline - this.now();
    this.handle = setTimeout(() => {
      this.handle = undefined;
      if (this.deadline - this.now() > 0) {
        this.arm();
        return;
      }
      this.deadline = Infinity;
      this.fire();
    }, Math.max(0, Math.min(remaining, this.maxStepMs)));
    (this.handle as { unref?: () => void }).unref?.();
  }
}
