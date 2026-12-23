import type { MonitoringActivityService } from '@/core/monitoring/monitoring-activity.service';

/** Takes a sample every ten seconds, one at a time, from `start` until `stop`. */
export class HistorySampling {
  private timer?: ReturnType<typeof setInterval>;
  private unsubscribe?: () => void;
  private pending?: Promise<void>;
  closed = false;

  constructor(
    private readonly activity: MonitoringActivityService,
    private readonly sample: () => Promise<void>,
    private readonly unwatched: () => void,
  ) {}

  start() {
    if (this.closed || this.timer) return;
    this.unsubscribe = this.activity.subscribe((active) => {
      if (!active && !this.closed) this.unwatched();
    });
    this.timer = setInterval(() => void this.collect(), 10000);
    this.timer.unref();
    void this.collect();
  }

  /** Returns the sample that is still being taken. */
  stop() {
    this.closed = true;
    this.unsubscribe?.();
    clearInterval(this.timer);
    return this.pending;
  }

  collect(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.pending ??= this.sample().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }
}
