import { expect, test } from 'bun:test';
import {
  coreApplyTimeoutMs,
  updateRequestRejected,
  coreUpdateRequestPending,
  duringCoreUpdateRequest,
  readCoreUpdatePreparation,
} from './core-update-request';
import { coreUpdateIsPending } from './host-update-watch';

test('shows preparation synchronously and retains it through Host acknowledgement', async () => {
  let submitted!: () => void;
  let acknowledge!: () => void;
  const request = duringCoreUpdateRequest(
    (markSubmitted) => {
      submitted = markSubmitted;
      return new Promise<void>((resolve) => {
        acknowledge = resolve;
      });
    },
    { targetTag: 'v0.9.14' },
  );
  expect(readCoreUpdatePreparation()).toEqual({ targetTag: 'v0.9.14', submitted: false });
  submitted();
  expect(readCoreUpdatePreparation()).toEqual({ targetTag: 'v0.9.14', submitted: true });
  acknowledge();
  await request;
  expect(readCoreUpdatePreparation()).toBeNull();
});

test('the page is protected before preparation starts and through the Host acknowledgement', async () => {
  let acknowledge!: () => void;
  const response = new Promise<void>((resolve) => {
    acknowledge = resolve;
  });
  const steps: boolean[] = [];
  const request = duringCoreUpdateRequest(async () => {
    steps.push(coreUpdateRequestPending());
    expect(coreUpdateIsPending()).toBe(true);
    await response;
    steps.push(coreUpdateRequestPending());
    return 'accepted';
  });
  expect(coreUpdateRequestPending()).toBe(true);
  acknowledge();
  expect(await request).toBe('accepted');
  expect(steps).toEqual([true, true]);
  expect(coreUpdateRequestPending()).toBe(false);
  expect(coreUpdateIsPending()).toBe(false);
});

test('one completed request cannot release the guard for another pending request', async () => {
  let finish!: () => void;
  const first = duringCoreUpdateRequest(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  await duringCoreUpdateRequest(async () => undefined);
  expect(coreUpdateRequestPending()).toBe(true);
  finish();
  await first;
  expect(coreUpdateRequestPending()).toBe(false);
});

test('a preparation failure releases the guard and does not replay the request', async () => {
  let calls = 0;
  await expect(
    duringCoreUpdateRequest(async () => {
      calls += 1;
      expect(coreUpdateRequestPending()).toBe(true);
      throw new Error('Preparation unavailable');
    }),
  ).rejects.toThrow('Preparation unavailable');
  expect(calls).toBe(1);
  expect(coreUpdateRequestPending()).toBe(false);
});

test('Host has its full admission window and a timeout is never a rejection', () => {
  expect(coreApplyTimeoutMs).toBeGreaterThan(120_000);
  for (const error of [new DOMException('Timed out', 'TimeoutError'), { status: 408 }, { status: 502 }, { status: 504 }]) {
    expect(updateRequestRejected(error)).toBe(false);
  }
  expect(updateRequestRejected({ status: 409 })).toBe(true);
});
