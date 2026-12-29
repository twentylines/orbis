import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { DriveHealth } from '@runtipi/common/schemas/drive-health';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const health = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('../components/drive-health', async (original) => ({
  ...(await original<typeof import('../components/drive-health')>()),
  useDriveHealth: () => health.current,
}));
const { Drives } = await import('./drives');

const drive = {
  id: 'one',
  device: '/dev/sda',
  model: 'Exos 1',
  protocol: 'SATA',
  firmware: null,
  capacityBytes: 4e12,
  health: 'passed',
  temperature: 31,
  sampledAt: '2026-12-29T10:00:00Z',
  powerOnHours: 100,
  percentageUsed: null,
  availableSpare: null,
  reallocatedSectors: 0,
  pendingSectors: 0,
  uncorrectableSectors: 0,
  mediaErrors: null,
  reasons: [],
  selfTest: { supported: true, running: false, remainingPercent: null, shortMinutes: 2, extendedMinutes: 300 },
  tests: [],
  errors: [],
  attributes: [],
  history: [],
} as unknown as DriveHealth;

const mutate = vi.fn();
const show = (own: Partial<DriveHealth> = {}, more: Record<string, unknown> = {}) => {
  const data = { available: true, sampledAt: drive.sampledAt, drives: [{ ...drive, ...own }] };
  health.current = {
    path: '/api/system/drives',
    visible: true,
    server: null,
    user: { operator: true },
    query: { data, isError: false, isPending: false, isFetching: false, refetch: vi.fn() },
    data,
    delayed: false,
    waitsForTest: () => false,
    test: { mutate, reset: vi.fn(), isPending: false, isError: false },
    ...more,
  };
  return render(<Drives />);
};
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  mutate.mockReset();
  vi.unstubAllGlobals();
});

test('one button starts a short or a long test', async () => {
  show();
  expect(screen.queryByText('All values')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Test drive' }));
  const long = await waitFor(() => screen.getByRole('button', { name: /^Long/ }));
  expect(long.textContent).toBe('Long5 h');
  fireEvent.click(long);
  expect(mutate.mock.calls[0]?.[0]).toMatchObject({ kind: 'extended', drive: { id: 'one' } });
});

test('a running test can be stopped', () => {
  show({ selfTest: { ...drive.selfTest, running: true, remainingPercent: 40 } });
  expect(screen.queryByRole('button', { name: 'Test drive' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Stop test' }));
  expect(mutate.mock.calls[0]?.[0]).toMatchObject({ kind: 'abort' });
});

test('a disk that says nothing stands last', () => {
  const disk = { ...drive, id: 'virtual', model: 'Virtual disk', health: 'unavailable' };
  const data = { available: true, sampledAt: drive.sampledAt, drives: [disk, drive] };
  show({}, { data });
  const picks = screen.getAllByRole('button', { pressed: true });
  expect(picks[0]?.textContent).toContain('Exos 1');
});

test('no test where it is not possible or not allowed', () => {
  show({ selfTest: { ...drive.selfTest, supported: false } });
  expect(screen.queryByRole('button', { name: 'Test drive' })).toBeNull();
  cleanup();
  show({}, { user: { operator: false } });
  expect(screen.queryByRole('button', { name: 'Test drive' })).toBeNull();
});
