import { Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { MonitoringActivityService } from './monitoring-activity.service';

const MINUTE = 60_000;
const MB = 1024 * 1024;

type Collect = (options: { type: 'major'; execution: 'sync'; flavor: 'last-resort' }) => void;

/** Node keeps the memory of finished work until it needs it again. This gives it back while nobody is looking. */
@Injectable()
export class IdleMemoryService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private collect?: Collect;
  private keptAfterLast = 0;
  private lastAt = 0;

  constructor(private readonly activity: MonitoringActivityService) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => this.tidy(), MINUTE);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  tidy(now = Date.now(), held = process.memoryUsage().heapTotal) {
    const grown = held - this.keptAfterLast;
    const quiet = this.activity.isIdleFor(MINUTE);
    if (quiet ? grown < 6 * MB : grown < 16 * MB || now - this.lastAt < 15 * MINUTE) return false;
    this.collect ??= collector();
    this.collect({ type: 'major', execution: 'sync', flavor: 'last-resort' });
    this.keptAfterLast = process.memoryUsage().heapTotal;
    this.lastAt = now;
    return true;
  }
}

function collector(): Collect {
  setFlagsFromString('--expose-gc');
  const collect = runInNewContext('gc') as Collect;
  setFlagsFromString('--no-expose-gc');
  return collect;
}
