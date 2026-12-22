import { act, cleanup, renderHook } from '@testing-library/react';
import { useQuery } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { createAppQueryClient } from '@/lib/query-client';
import { useConnectionStore } from '@/stores/connection-store';
import { createTelemetryReceiver, hostTelemetryQueryKey, readingSchedule, telemetryQueryKey } from './telemetry';

const client = createAppQueryClient();
const stream = createTelemetryReceiver(client);
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

afterEach(() => {
  cleanup();
  stream.reset();
  client.clear();
  vi.useRealTimers();
});

it('polls only the silent channel while the app connection stays open, then stops on recovery', async () => {
  vi.useFakeTimers();
  useConnectionStore.getState().setStatus('connected');
  const system = vi.fn(async () => ({ sampledAt: 'fallback' }));
  const host = vi.fn(async () => ({ available: true }));
  stream.accept({ telemetry: { sampledAt: 'initial' }, hostTelemetry: { available: true } });
  const { rerender } = renderHook(
    (visible: boolean) => {
      const systemFresh = useConnectionStore((s) => s.telemetryFresh);
      const hostFresh = useConnectionStore((s) => s.hostTelemetryFresh);
      useQuery({ queryKey: telemetryQueryKey, queryFn: system, enabled: visible, ...readingSchedule(systemFresh) }, client);
      useQuery({ queryKey: hostTelemetryQueryKey, queryFn: host, enabled: visible, ...readingSchedule(hostFresh) }, client);
    },
    { initialProps: true },
  );
  for (let tick = 1; tick <= 4; tick++) {
    await advance(1000);
    act(() => stream.accept({ hostTelemetry: { available: true }, telemetry: tick % 2 ? undefined : {} }));
  }
  expect(useConnectionStore.getState().status).toBe('connected');
  expect(system).toHaveBeenCalledTimes(2);
  expect(host).not.toHaveBeenCalled();
  for (let tick = 1; tick <= 4; tick++) {
    act(() => stream.accept({ telemetry: { sampledAt: String(tick) }, hostTelemetry: tick % 2 ? undefined : {} }));
    await advance(1000);
  }
  expect(system).toHaveBeenCalledTimes(2);
  expect(host).toHaveBeenCalledTimes(2);
  rerender(false);
  await advance(5000);
  expect(system).toHaveBeenCalledTimes(2);
  expect(host).toHaveBeenCalledTimes(2);
  rerender(true);
  await advance(1);
  expect(system).toHaveBeenCalledTimes(3);
  expect(host).toHaveBeenCalledTimes(3);
});

it('prevents late HTTP fallback from overwriting resumed pushes and clears freshness on teardown', async () => {
  vi.useFakeTimers();
  let complete!: (data: { sampledAt: string }) => void;
  const pending = client
    .fetchQuery({
      queryKey: telemetryQueryKey,
      queryFn: () =>
        new Promise<{ sampledAt: string }>((resolve) => {
          complete = resolve;
        }),
    })
    .catch(() => undefined);
  stream.accept({ telemetry: { sampledAt: 'new' }, hostTelemetry: { available: true } });
  complete({ sampledAt: 'old' });
  await pending;
  expect(client.getQueryData(telemetryQueryKey)).toEqual({ sampledAt: 'new' });
  stream.reset();
  expect(useConnectionStore.getState()).toMatchObject({ telemetryFresh: false, hostTelemetryFresh: false });
});
