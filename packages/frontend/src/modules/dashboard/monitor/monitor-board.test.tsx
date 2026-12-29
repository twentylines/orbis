import { describe, expect, test } from 'bun:test';
import type { HostGpu, HostSensors, HostTemperature } from '@runtipi/common/schemas';
import { gpuFacts, nameGpus } from '../components/gpu';
import type { ContainerReading } from '@runtipi/common/schemas/container-telemetry';
import type { Telemetry } from '@/desktop/telemetry';
import { heatOf } from './drives';
import { boardPlace, boardSections } from './monitor-board';
import { columnsFor, grouped, processors } from './processors';
import { limitOf, uptimeParts, viewOf, warm } from './readings';
import { sensorNames } from './sensors';
import { rowsOf, tileRects } from './tiles';
import { keepSensors, sensorTrail, sensorView } from './trails';
import { byUse, complaint, usageRows } from './usage-rows';
import { curves, drawn } from './wave';

describe('Where an address leads', () => {
  test('five sections, devices are part of Performance', () => {
    expect(boardSections.map(({ value }) => value)).toEqual(['overview', 'usage', 'performance', 'drives', 'sensors']);
    expect(boardPlace('', '')).toEqual({ section: 'overview', resource: 'cpu' });
    expect(boardPlace('?section=performance&metric=storage', '')).toEqual({ section: 'performance', resource: 'storage' });
    expect(boardPlace('?section=devices', '')).toEqual({ section: 'performance', resource: 'storage' });
  });

  test('old links still arrive', () => {
    const links = {
      '#telemetry-cpu-title': 'performance cpu',
      '#telemetry-memory-title': 'performance memory',
      '#monitor-network-history-title': 'performance network',
      '#host-storage-title': 'performance storage',
      '#telemetry-disks-title': 'performance storage',
      '#host-disk-activity-title': 'performance storage',
      '#host-network-title': 'performance network',
      '#telemetry-network-title': 'performance network',
    };
    for (const [hash, expected] of Object.entries(links)) {
      const { section, resource } = boardPlace('', hash);
      expect(`${hash} ${section} ${resource}`).toBe(`${hash} ${expected}`);
    }
    expect(boardPlace('?hostDevice=network:eth0', '#device-history').resource).toBe('network');
    expect(boardPlace('?hostDevice=disk:sda', '#device-history').resource).toBe('storage');
    expect(boardPlace('', '#drive-health-title').section).toBe('drives');
    for (const hash of ['#sensors', '#host-temperatures-title', '#host-fans-title', '#host-gpus-title'])
      expect(boardPlace('', hash).section).toBe('sensors');
    for (const hash of ['#containers', '#processes']) expect(boardPlace('?health=attention', hash).section).toBe('usage');
  });
});

describe('Tiles', () => {
  const inside = (rects: ReturnType<typeof tileRects>, width: number) => {
    for (const { left, top, width: own, height } of rects.rects) {
      expect(own).toBeGreaterThan(0);
      expect(left).toBeGreaterThanOrEqual(0);
      expect(left + own).toBeLessThanOrEqual(width + 0.01);
      expect(top + height).toBeLessThanOrEqual(rects.height);
    }
  };
  test('fill the width, whatever is open', () => {
    for (const width of [340, 569, 570, 900, 1600])
      for (const open of [-1, 0, 1, 2, 3]) {
        const placed = tileRects([2, 1, 1, 1], open, width);
        inside(placed, width);
        expect(Math.max(...placed.rects.map(({ left, width: own }) => left + own))).toBeCloseTo(width);
      }
  });
  test('the open one is the largest', () => {
    const { rects } = tileRects([2, 1, 1, 1], 2, 900);
    expect(rects.filter(({ width }) => width === 92)).toHaveLength(3);
    expect(rects[2]?.width).toBe(900 - 30 - 3 * 92);
  });
  test('no tile stands alone in the last row', () => {
    const lengths = (count: number, size: number) => rowsOf(Array.from({ length: count }), size).map((row) => row.length);
    expect(lengths(0, 4)).toEqual([]);
    expect(lengths(1, 4)).toEqual([1]);
    expect(lengths(3, 4)).toEqual([3]);
    expect(lengths(4, 3)).toEqual([2, 2]);
    expect(lengths(5, 3)).toEqual([3, 2]);
    expect(lengths(5, 4)).toEqual([5]);
    expect(lengths(9, 4)).toEqual([3, 3, 3]);
    expect(lengths(12, 4)).toEqual([4, 4, 4]);
    expect(lengths(14, 4)).toEqual([4, 4, 3, 3]);
    for (let count = 2; count < 40; count++)
      for (const size of [3, 4]) {
        const rows = lengths(count, size);
        expect(rows.reduce((sum, row) => sum + row, 0)).toBe(count);
        expect(Math.min(...rows)).toBeGreaterThan(1);
      }
  });
});

describe('Processors', () => {
  const sample = (values: number[], cores?: number) =>
    ({ cpu: { scope: 'host-proc', perCorePercent: values, cores, reportedClockGHz: 3.2 } }) as unknown as Telemetry;
  test('counts cores, and says so when they have two threads', () => {
    expect(processors(sample([1, 2, 3, 4], 2))).toMatchObject({
      count: '2',
      label: 'Cores',
      name: 'Thread',
      threads: '4 threads',
      clock: '3.20 GHz',
    });
    expect(processors(sample([1, 2, 3, 4]))).toMatchObject({ count: '4', name: 'Core', threads: null });
    expect(processors(undefined)).toMatchObject({ count: '–', values: [], clock: null });
  });
  test('groups many bars, and leaves out what is not known', () => {
    expect(grouped([1, 2], 8)).toEqual([1, 2]);
    expect(grouped([10, 20, null, null], 2)).toEqual([15, null]);
    expect(
      grouped(
        Array.from({ length: 128 }, () => 5),
        16,
      ),
    ).toHaveLength(16);
  });
  test('full rows', () => {
    for (const count of [4, 8, 12, 16, 24, 32, 64, 128]) expect(count % columnsFor(count)).toBe(0);
    expect(columnsFor(6)).toBe(3);
  });
});

describe('Lines', () => {
  test('a gap or a missing reading parts the line', () => {
    const at = (second: number, value: number | null) => ({ at: second * 1000, value });
    const parts = curves([at(0, 0), at(1, 50), at(2, null), at(3, 100), at(9, 100)], 0, 10_000, 0, 100, 2500);
    expect(parts.map((part) => part.length)).toEqual([2, 1, 1]);
    expect(parts[0]?.[0]).toEqual([0, 99]);
    expect(parts[1]?.[0]).toEqual([30, 2]);
    expect(drawn([])).toBe('');
    expect(drawn([[0, 99]])).toBe('M0 99h.4');
    expect(drawn(parts[0] ?? [])).toBe('M0 99C5 99 5 50.5 10 50.5');
  });
  test('the newest reading stands at the edge, an old one does not', () => {
    const now = 1_000_000_000;
    expect(viewOf('5m', now, now - 1000).to).toBe(now - 1000);
    expect(viewOf('5m', now, now - 200_000).to).toBe(now);
    expect(viewOf('5m', now, undefined).to).toBe(now);
  });
});

test('uptime says the largest unit first', () => {
  expect(uptimeParts(5 * 86_400 + 18 * 3600 + 58 * 60)).toEqual(['5', 'days', '18 h 58 min']);
  expect(uptimeParts(86_400)).toEqual(['1', 'day', '0 h 0 min']);
  expect(uptimeParts(3600)).toEqual(['1', 'hour', '0 min']);
  expect(uptimeParts(30)).toEqual(['0', 'min', '']);
  expect(uptimeParts(null)).toEqual(['–', '', '']);
});

test('sensors get names people know, and no two are the same', () => {
  const sensor = (id: string, chip: string, label: string) => ({ id, chip, label });
  const names = sensorNames([
    sensor('a', 'k10temp', 'Tctl'),
    sensor('b', 'nvme', 'Composite'),
    sensor('c', 'nvme', 'Composite'),
    sensor('d', 'iwlwifi_1', 'temp1'),
    sensor('e', 'nct6798', 'fan2'),
    sensor('f', 'coretemp', 'Core 3'),
    sensor('g', 'strange', ''),
  ]);
  expect([...names.values()]).toEqual(['CPU', 'Drive 1', 'Drive 2', 'Wi-Fi card', 'Fan 2', 'Core 3', 'strange']);
});

test('graphics cards are called by their model', () => {
  const names = sensorNames([
    { id: 'a', chip: 'nvidia', label: 'GPU', device: 'NVIDIA GeForce RTX 5080' },
    { id: 'b', chip: 'amdgpu', label: 'edge', device: 'AMD Radeon RX 7900 XTX' },
    { id: 'c', chip: 'amdgpu', label: 'junction', device: 'AMD Radeon RX 7900 XTX' },
    { id: 'd', chip: 'amdgpu', label: 'fan1', device: 'AMD Radeon RX 7900 XTX' },
  ]);
  expect([...names.values()]).toEqual(['GeForce RTX 5080', 'Radeon RX 7900 XTX', 'Radeon RX 7900 XTX, hottest spot', 'Radeon RX 7900 XTX, fan']);
  const gpu = { id: 'g', label: 'card0', vendor: 'Intel' } as HostGpu;
  const older = nameGpus({ available: true, gpus: [gpu, { ...gpu, label: 'Intel UHD Graphics 630' }] } as HostSensors);
  expect(older.available && older.gpus.map(({ label }) => label)).toEqual(['Intel graphics', 'Intel UHD Graphics 630']);
});

test('a graphics card shows only what its driver tells', () => {
  const gpu = { memoryUsedBytes: null, memoryTotalBytes: null } as HostGpu;
  expect(gpuFacts(gpu)).toEqual([]);
  expect(gpuFacts({ ...gpu, memoryUsedBytes: 20480, clockMhz: 0, watts: 0, fanPercent: 0 })).toEqual([
    ['Memory', '20 KB'],
    ['Power', '0.0 W'],
    ['Clock', 'Idle'],
    ['Fan', 'Off'],
  ]);
  expect(
    gpuFacts({
      ...gpu,
      memoryUsedBytes: 2 ** 30,
      memoryTotalBytes: 2 ** 34,
      celsius: 40.6,
      watts: 24.6,
      wattsLimit: 360,
      clockMhz: 1552,
      fanRpm: 900,
    }),
  ).toEqual([
    ['Memory', '1 GB of 16 GB'],
    ['Temperature', '41 °C'],
    ['Power', '25 W of 360 W'],
    ['Clock', '1.55 GHz'],
    ['Fan', '900 rpm'],
  ]);
});

test('a limit is only shown when the hardware states one', () => {
  const sensor = { chip: 'k10temp', label: 'Tctl', celsius: 82, criticalCelsius: null } as HostTemperature;
  expect(limitOf(sensor)).toBeUndefined();
  expect(limitOf({ ...sensor, criticalCelsius: 95 })).toEqual({ value: 95, label: 'limit 95 °C' });
  expect(warm(sensor)).toBe(true);
  expect(warm({ ...sensor, criticalCelsius: 95 })).toBe(false);
});

test('sensor lines follow the sensor, not its place, and skip old readings', () => {
  const read = (second: number, temperatures: Partial<HostTemperature>[], stale = false) =>
    ({
      available: true,
      stale,
      sampledAt: new Date(1_790_000_000_000 + second * 1000).toISOString(),
      temperatures,
      fans: [],
      gpus: [],
    }) as unknown as HostSensors;
  const both = [
    { id: 'cpu', celsius: 50 },
    { id: 'drive', celsius: 30 },
  ];
  keepSensors('one', read(0, both));
  keepSensors('one', read(30, both));
  keepSensors('one', read(45, both, true));
  const now = read(60, both);
  expect(sensorTrail('one', now, 'drive').map(({ value }) => value)).toEqual([30, 30, 30]);
  expect(sensorTrail('two', now, 'drive')).toHaveLength(1);
  expect(sensorTrail('one', now, undefined)).toEqual([]);
  const { from, to } = sensorView(sensorTrail('one', now, 'cpu'));
  expect(to - from).toBe(60_000);
});

test('sensor lines start anew after a pause, and go on when another sensor comes', () => {
  const read = (second: number, readings: Record<string, number>) =>
    ({
      available: true,
      stale: false,
      sampledAt: new Date(1_790_000_000_000 + second * 1000).toISOString(),
      temperatures: Object.entries(readings).map(([id, celsius]) => ({ id, celsius })),
      fans: [],
      gpus: [],
    }) as unknown as HostSensors;
  const values = (data: HostSensors, id: string) => sensorTrail('pause', data, id).map(({ value }) => value);
  keepSensors('pause', read(0, { cpu: 40 }));
  keepSensors('pause', read(300, { cpu: 50 }));
  keepSensors('pause', read(310, { cpu: 51 }));
  const grown = read(320, { drive: 30, cpu: 52 });
  expect(values(grown, 'cpu')).toEqual([50, 51, 52]);
  expect(values(grown, 'drive')).toEqual([null, null, 30]);
  const { from, to } = sensorView(sensorTrail('pause', grown, 'cpu'));
  expect(to - from).toBe(20_000);
  const alone = sensorView(sensorTrail('new', grown, 'cpu'));
  expect(alone.to - alone.from).toBe(1000);
});

test('drive temperatures are in order and end with the one of now', () => {
  const points = heatOf({
    history: [
      { at: '2026-12-29T10:00:00Z', temperature: 41 },
      { at: '2026-12-29T09:00:00Z', temperature: 40 },
    ] as never,
    temperature: 42,
    sampledAt: '2026-12-29T10:30:00Z',
  });
  expect(points.map(({ value }) => value)).toEqual([40, 41, 42]);
});

test('usage adds the containers of an app and keeps stopped ones apart', () => {
  const container = (name: string, appUrn: string | null, cpuPercent: number | null, state = 'running') =>
    ({ name, displayName: name, appUrn, cpuPercent, memoryBytes: 10, state, health: null }) as unknown as ContainerReading;
  const { rows, stopped } = usageRows(
    [container('web', 'immich:store', 3), container('db', 'immich:store', 1), container('portainer', null, null)],
    [
      { urn: 'immich:store', name: 'Immich', running: true },
      { urn: 'jellyfin:store', name: 'Jellyfin', running: false },
    ],
  );
  expect(rows.sort(byUse('cpuPercent')).map(({ name, cpuPercent, memoryBytes }) => [name, cpuPercent, memoryBytes])).toEqual([
    ['Immich', 4, 20],
    ['portainer', null, 10],
  ]);
  expect(rows.map(complaint)).toEqual([undefined, undefined]);
  expect(stopped.map(({ name }) => name)).toEqual(['Jellyfin']);
});
