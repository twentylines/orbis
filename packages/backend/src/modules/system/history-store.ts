import type { HostHistoryBucket, HostHistoryRow, HostHistoryTier } from './host-device-history.model';
import { hostHistoryKey } from './host-device-history.model';
import { metricCpuScopes, metricFields, metricMemoryScopes, type MetricBucket } from './metric-history.model';

const minute = 60000;

/** The minutes of the last week as plain numbers. A minute always has the same place, so an older week is overwritten. */
export class MetricMinutes {
  private readonly at: Uint32Array;
  private readonly small: Uint16Array;
  private readonly large: Float64Array;
  size = 0;

  constructor(private readonly capacity: number) {
    this.at = new Uint32Array(capacity);
    this.small = new Uint16Array(capacity * 9);
    this.large = new Float64Array(capacity * 8);
  }

  get(bucketAt: number): MetricBucket | undefined {
    const place = (bucketAt / minute) % this.capacity;
    return this.at[place] === bucketAt / minute ? this.read(place) : undefined;
  }

  set(bucketAt: number, bucket: MetricBucket) {
    const place = (bucketAt / minute) % this.capacity;
    if (!this.at[place]) this.size++;
    this.at[place] = bucketAt / minute;
    this.small.set(
      [
        bucket.firstAt - bucketAt,
        bucket.lastAt - bucketAt,
        bucket.samples,
        metricCpuScopes.indexOf(bucket.cpuScope),
        metricMemoryScopes.indexOf(bucket.memoryScope),
        ...metricFields.map((field) => bucket[field][2]),
      ],
      place * 9,
    );
    this.large.set(
      metricFields.flatMap((field) => bucket[field].slice(0, 2)),
      place * 8,
    );
  }

  /** Every minute whose last reading is not older than `from`, oldest first. */
  since(from: number): MetricBucket[] {
    const found: MetricBucket[] = [];
    for (let place = 0; place < this.capacity; place++) if (this.at[place] && this.lastAt(place) >= from) found.push(this.read(place));
    return found.sort((left, right) => left.bucketAt - right.bucketAt);
  }

  forgetBefore(cutoff: number) {
    for (let place = 0; place < this.capacity; place++) {
      if (!this.at[place] || this.lastAt(place) >= cutoff) continue;
      this.at[place] = 0;
      this.size--;
    }
  }

  private lastAt(place: number) {
    return (this.at[place] ?? 0) * minute + (this.small[place * 9 + 1] ?? 0);
  }

  private read(place: number): MetricBucket {
    const bucketAt = (this.at[place] ?? 0) * minute;
    const [first = 0, last = 0, samples = 0, cpuScope = 0, memoryScope = 0, ...counts] = this.small.subarray(place * 9, place * 9 + 9);
    const bucket = {
      bucketAt,
      firstAt: bucketAt + first,
      lastAt: bucketAt + last,
      samples,
      cpuScope: metricCpuScopes[cpuScope],
      memoryScope: metricMemoryScopes[memoryScope],
    } as MetricBucket;
    for (const [index, field] of metricFields.entries())
      bucket[field] = [this.large[place * 8 + index * 2] ?? 0, this.large[place * 8 + index * 2 + 1] ?? 0, counts[index] ?? 0];
    return bucket;
  }
}

type Series = Pick<HostHistoryRow, 'kind' | 'name' | 'sourceId'>;
type PackedBucket = Pick<HostHistoryBucket, 'firstAt' | 'lastAt' | 'samples'> & { series: Series[]; values: Float64Array };
const rowValues = 12;

/** The buckets of one tier. Each device is named once, its readings are plain numbers. */
export class HostHistoryBuckets {
  private readonly packed = new Map<number, PackedBucket>();
  private readonly known = new Map<string, Series>();

  constructor(private readonly seconds: HostHistoryTier) {}

  get size() {
    return this.packed.size;
  }

  has(bucketAt: number) {
    return this.packed.has(bucketAt);
  }

  get(bucketAt: number): HostHistoryBucket | undefined {
    const packed = this.packed.get(bucketAt);
    return packed && this.unpack(bucketAt, packed);
  }

  set(bucketAt: number, { firstAt, lastAt, samples, rows }: HostHistoryBucket) {
    const values = new Float64Array(rows.size * rowValues);
    const series: Series[] = [];
    for (const row of rows.values()) {
      values.set([row.firstAt, row.lastAt, row.samples, ...row.inbound, ...row.outbound, ...row.busy], series.length * rowValues);
      series.push(this.nameOnce(row));
    }
    this.packed.set(bucketAt, { firstAt, lastAt, samples, series, values });
  }

  values(): HostHistoryBucket[] {
    return [...this.packed].map(([bucketAt, packed]) => this.unpack(bucketAt, packed));
  }

  forgetDevices(keys: string[]) {
    for (const [bucketAt, packed] of this.packed) {
      if (!packed.series.some((series) => keys.includes(hostHistoryKey(series)))) continue;
      const bucket = this.unpack(bucketAt, packed);
      for (const key of keys) bucket.rows.delete(key);
      this.set(bucketAt, bucket);
    }
  }

  forgetBefore(cutoff: number, limit: number) {
    for (const [bucketAt, { lastAt }] of this.packed) if (lastAt < cutoff) this.packed.delete(bucketAt);
    if (this.packed.size > limit)
      for (const bucketAt of [...this.packed.keys()].sort((left, right) => left - right).slice(0, this.packed.size - limit))
        this.packed.delete(bucketAt);
  }

  private nameOnce({ kind, name, sourceId }: HostHistoryRow): Series {
    const key = `${kind}:${name}:${sourceId}`;
    let series = this.known.get(key);
    if (!series) {
      if (this.known.size >= 256) this.known.clear();
      series = { kind, name, sourceId };
      this.known.set(key, series);
    }
    return series;
  }

  private unpack(bucketAt: number, { firstAt, lastAt, samples, series, values }: PackedBucket): HostHistoryBucket {
    const rows = new Map<string, HostHistoryRow>();
    for (const [index, device] of series.entries()) {
      const [rowFirst = 0, rowLast = 0, rowSamples = 0, ...means] = values.subarray(index * rowValues, (index + 1) * rowValues);
      const mean = (at: number): HostHistoryRow['busy'] => [means[at] ?? 0, means[at + 1] ?? 0, means[at + 2] ?? 0];
      rows.set(hostHistoryKey(device), {
        ...device,
        firstAt: rowFirst,
        lastAt: rowLast,
        samples: rowSamples,
        inbound: mean(0),
        outbound: mean(3),
        busy: mean(6),
      });
    }
    return { seconds: this.seconds, bucketAt, firstAt, lastAt, samples, rows };
  }
}
