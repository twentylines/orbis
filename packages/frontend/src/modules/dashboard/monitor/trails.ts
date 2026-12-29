import type { HostSensors } from '@runtipi/common/schemas';
import type { Telemetry } from '@/desktop/telemetry';
import { appendLiveSample, appendProcessorSample, percentReading, type ProcessorSample } from '../components/logical-processor-history';

export type Reading = { at: number; value: number | null };

/** What was read lately from each server, so that a chart is not empty again whenever it is opened. */
const trails = new Map<string, ProcessorSample[]>();
const kept = 24;
const sensorWindowMs = 10 * 60_000;

function keep(key: string, samples: ProcessorSample[]) {
  trails.delete(key);
  trails.set(key, samples);
  if (trails.size > kept) trails.delete(trails.keys().next().value ?? '');
  return samples;
}

export const keepCores = (path: string, sample: Telemetry) => keep(path, appendProcessorSample(trails.get(path) ?? [], sample));
export const coreTrail = (path: string, sample: Telemetry | undefined) => {
  const before = trails.get(path) ?? [];
  return sample ? appendProcessorSample(before, sample) : before;
};

/** The parts of a graphics card for video have a line of their own. */
export const videoOf = (id: string) => `${id} video`;

type Sensors = Extract<HostSensors, { available: true }>;
const all = ({ temperatures, fans, gpus }: Sensors) => [
  ...temperatures.map(({ id, celsius }) => [id, celsius] as const),
  ...fans.map(({ id, rpm }) => [id, rpm] as const),
  ...gpus.map(({ id, utilizationPercent }) => [id, percentReading(utilizationPercent)] as const),
  ...gpus.flatMap(({ id, videoPercent }) => (videoPercent == null ? [] : [[videoOf(id), percentReading(videoPercent)] as const])),
];
const sensorGapMs = 45_000;
/** A line starts anew after a pause, because nothing is known of what was in between. */
function unbroken(points: ProcessorSample[], now: number) {
  let start = points.length;
  let next = now;
  while (start > 0 && next - (points[start - 1]?.at ?? 0) <= sensorGapMs) {
    start -= 1;
    next = points[start]?.at ?? next;
  }
  return points.slice(start);
}
function withSensors(path: string, data: Sensors) {
  const readings = all(data);
  const ids = readings.map(([id]) => id);
  const identity = JSON.stringify(ids);
  return appendLiveSample(
    unbroken(trails.get(path) ?? [], Date.parse(data.sampledAt)).map((point) => {
      if (point.identity === identity) return point;
      // A sensor that comes or goes does not end the lines of the others.
      const before = JSON.parse(point.identity) as string[];
      return { at: point.at, identity, values: ids.map((id) => point.values[before.indexOf(id)] ?? null) };
    }),
    data.sampledAt,
    identity,
    readings.map(([, value]) => value),
    sensorWindowMs,
  );
}
/** The line always takes the whole width. Until ten minutes were read it stands for less time. */
export function sensorView(points: Reading[]) {
  const to = points.at(-1)?.at ?? 0;
  const first = points[0]?.at ?? 0;
  return { from: Math.max(to - sensorWindowMs + 60_000, Math.min(first, to - 1000)), to, gapMs: sensorGapMs };
}
export function keepSensors(path: string, data: HostSensors) {
  if (data.available && !data.stale) keep(path, withSensors(path, data));
  return data;
}
export function sensorTrail(path: string, data: HostSensors | undefined, id: string | undefined): Reading[] {
  if (!data?.available || !id) return [];
  const index = all(data).findIndex(([key]) => key === id);
  return withSensors(path, data).map(({ at, values }) => ({ at, value: values[index] ?? null }));
}
