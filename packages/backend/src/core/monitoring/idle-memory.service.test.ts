import { describe, expect, it } from 'vitest';
import { IdleMemoryService } from './idle-memory.service';
import type { MonitoringActivityService } from './monitoring-activity.service';

const MB = 1024 * 1024;
const MINUTE = 60_000;
const service = (idle: { value: boolean }) =>
  new IdleMemoryService({ isIdleFor: (time: number) => idle.value && time === MINUTE } as unknown as MonitoringActivityService);

describe('IdleMemoryService', () => {
  it('tidies once when quiet, then only after the memory has grown', () => {
    const memory = service({ value: true });
    expect(memory.tidy(0)).toBe(true);
    const kept = process.memoryUsage().heapTotal;
    expect(memory.tidy(MINUTE, kept)).toBe(false);
    expect(memory.tidy(2 * MINUTE, kept + 20 * MB)).toBe(true);
  });

  it('interrupts a server in use at most every quarter of an hour', () => {
    const idle = { value: true };
    const memory = service(idle);
    memory.tidy(0);
    idle.value = false;
    const large = process.memoryUsage().heapTotal + 200 * MB;
    expect(memory.tidy(5 * MINUTE, large)).toBe(false);
    expect(memory.tidy(16 * MINUTE, large)).toBe(true);
  });
});
