import { describe, expect, it } from 'vitest';
import type { HostHistoryBucket } from '../host-device-history.model';
import { HostHistoryBuckets, MetricMinutes } from '../history-store';
import type { MetricBucket } from '../metric-history.model';

const minute = (at: number, peak: number): MetricBucket => ({
  bucketAt: at * 60000,
  firstAt: at * 60000 + 367,
  lastAt: at * 60000 + 59999,
  samples: 6,
  cpuScope: 'mixed',
  memoryScope: 'cgroup',
  cpu: [0, 0, 0],
  memory: [peak * 1.7, peak, 6],
  download: [123456789.123, 98765432.1, 5],
  upload: [0.1, 0.1, 1],
});
const bucket = (at: number, names: string[]): HostHistoryBucket => ({
  seconds: 60,
  bucketAt: at * 60000,
  firstAt: at * 60000 + 5,
  lastAt: at * 60000 + 50005,
  samples: 6,
  rows: new Map(
    names.map((name) => [
      `network:${name}`,
      {
        kind: 'network',
        name,
        sourceId: name === 'gone' ? null : 'a'.repeat(64),
        firstAt: at * 60000 + 5,
        lastAt: at * 60000 + 50005,
        samples: 6,
        inbound: [1.25, 2.5, 6],
        outbound: [0.1, 0.2, 5],
        busy: [0, 0, 0],
      },
    ]),
  ),
});

describe('packed history', () => {
  it('returns every minute exactly as it was stored', () => {
    const minutes = new MetricMinutes(10);
    minutes.set(20 * 60000, minute(20, 3));
    minutes.set(20 * 60000, minute(20, 40.5));
    minutes.set(19 * 60000, minute(19, 7));
    expect(minutes.size).toBe(2);
    expect(minutes.get(20 * 60000)).toEqual(minute(20, 40.5));
    expect(minutes.since(0)).toEqual([minute(19, 7), minute(20, 40.5)]);
    expect(minutes.since(20 * 60000)).toEqual([minute(20, 40.5)]);
  });

  it('gives the place of an old minute to the new one and forgets what is too old', () => {
    const minutes = new MetricMinutes(10);
    for (let at = 20; at <= 30; at++) minutes.set(at * 60000, minute(at, at));
    expect(minutes.size).toBe(10);
    expect(minutes.get(20 * 60000)).toBeUndefined();
    minutes.forgetBefore(29 * 60000);
    expect(minutes.size).toBe(2);
    expect(minutes.since(0).map(({ bucketAt }) => bucketAt / 60000)).toEqual([29, 30]);
  });

  it('keeps the devices of a tier, and removes one device or the oldest buckets', () => {
    const buckets = new HostHistoryBuckets(60);
    for (const at of [3, 1, 2]) buckets.set(at * 60000, bucket(at, ['eth0', 'gone']));
    expect(buckets.get(60000)).toEqual(bucket(1, ['eth0', 'gone']));
    buckets.forgetDevices(['network:gone']);
    expect(buckets.values()).toEqual([3, 1, 2].map((at) => bucket(at, ['eth0'])));
    buckets.forgetBefore(0, 2);
    expect(buckets.has(60000)).toBe(false);
    buckets.forgetBefore(3 * 60000, 5);
    expect(buckets.size).toBe(1);
  });
});
