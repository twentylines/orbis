/// <reference types="bun" />
import { expect, test } from 'bun:test';
import type { HostTelemetry, HostSensors } from '@runtipi/common/schemas';
import type { Telemetry } from '@/desktop/telemetry';
import { statusNetwork, usagePercent, cpuTemperature, sensorRefreshInterval } from './system-readings';

test('a delayed sensor sample retains the valid package temperature and retries promptly', () => {
  const data = {
    available: true,
    stale: true,
    temperatures: [
      { label: 'Core 0', chip: 'coretemp', status: 'available', celsius: 60 },
      { label: 'Package id 0', chip: 'coretemp', status: 'available', celsius: 56 },
      { label: 'Composite', chip: 'nvme', status: 'available', celsius: 74 },
    ],
  } as HostSensors;
  expect(cpuTemperature(data)?.celsius).toBe(56);
  expect(sensorRefreshInterval(data)).toBe(2000);
  expect(sensorRefreshInterval({ ...data, stale: false } as HostSensors)).toBe(10_000);
  expect(sensorRefreshInterval({ available: false, reason: 'Collecting sensor readings.' })).toBe(2000);
  const board = { chip: 'asusec', label: 'CPU Package', celsius: 60, status: 'available' };
  const own = { chip: 'k10temp', label: 'Tctl', celsius: 58, status: 'available', criticalCelsius: 95 };
  expect(cpuTemperature({ available: true, temperatures: [board, own] } as never)).toEqual(own as never);
  expect(cpuTemperature({ available: false, reason: 'Not supported' })).toBeNull();
});
const network = (name: string, rx: number, speed: number | null = 1000) => ({
  interface: name,
  state: 'up',
  speedMbps: speed,
  rxBytesPerSecond: rx,
  txBytesPerSecond: 2,
  receivedBytes: 100,
  transmittedBytes: 20,
});
test('shows one explicitly named host interface instead of double-counting virtual bridges', () => {
  const host = {
    available: true,
    stale: false,
    network: [network('docker0', 9000), network('br-apps', 8000), network('eth0', 100)],
  } as HostTelemetry;
  expect(statusNetwork(host, undefined)).toMatchObject({ interface: 'eth0', rxBytesPerSecond: 100, label: 'Network', scope: 'host' });
});
test('does not present stale host counters as current or disguise container rates as host rates', () => {
  const host = { available: true, stale: true, network: [network('eth0', 100)] } as HostTelemetry;
  const core = {
    network: [{ interface: 'eth0', rxBytesPerSecond: 5, txBytesPerSecond: null, receivedBytes: 10, transmittedBytes: 20, scope: 'runtime' }],
  } as Telemetry;
  expect(statusNetwork(host, core)).toMatchObject({ label: 'Network', rxBytesPerSecond: 5, speedMbps: null, scope: 'runtime' });
  expect(statusNetwork(undefined, undefined)).toBeNull();
});
test('rejects invalid memory and filesystem readings instead of drawing invented percentages', () => {
  expect(usagePercent(12, 48)).toBe(25);
  expect(usagePercent(60, 48)).toBeNull();
  expect(usagePercent(null, 48)).toBeNull();
  expect(usagePercent(0, 0)).toBeNull();
});
