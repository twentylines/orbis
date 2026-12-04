import { afterEach, expect, it, vi } from 'vitest';
import { AuthAttemptBudget } from '../auth-attempt-budget';

afterEach(() => vi.useRealTimers());

it('refunds successful proof, limits parallel verification, and expires without extending the window', async () => {
  vi.useFakeTimers({ toFake: ['performance'] });
  const budget = new AuthAttemptBudget();
  const valid = () => 'verified';
  const invalid = () => {
    throw new Error('Invalid proof');
  };

  for (let attempt = 0; attempt < 12; attempt++) {
    await expect(budget.verify('password', 'account', valid)).resolves.toBe('verified');
  }
  let finish: (value: string) => void = () => undefined;
  const inFlight = budget.verify(
    'password',
    'account',
    () =>
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
  );
  await Promise.all(Array.from({ length: 9 }, () => expect(budget.verify('password', 'account', invalid)).rejects.toThrow('Invalid proof')));
  await expect(budget.verify('password', 'account', valid)).rejects.toMatchObject({ status: 429 });
  finish('verified');
  await expect(inFlight).resolves.toBe('verified');
  await expect(budget.verify('password', 'account', invalid)).rejects.toThrow('Invalid proof');
  await expect(budget.verify('password', 'unrelated account', valid)).resolves.toBe('verified');
  await expect(budget.verify('totp', 'account', valid)).resolves.toBe('verified');

  vi.advanceTimersByTime(59_999);
  await expect(budget.verify('password', 'account', valid)).rejects.toMatchObject({ status: 429 });
  vi.advanceTimersByTime(1);
  await expect(budget.verify('password', 'account', valid)).resolves.toBe('verified');
});
