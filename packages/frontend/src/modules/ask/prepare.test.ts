import { afterEach, expect, test, vi } from 'vitest';
import { prepareAssistant } from './prepare';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('asks the server to prepare at most once per choice in eight seconds and ignores its answer', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const sent = vi.fn(() => Promise.reject(new Error('offline')));
  vi.stubGlobal('fetch', sent);
  const choice = { program: 'claude:1', model: 'opus', effort: 'high', mode: 'ask' as const };
  prepareAssistant({ ...choice, conversation: 'c' });
  prepareAssistant(choice);
  prepareAssistant({ ...choice, model: 'haiku', effort: '' });
  expect(sent).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String((sent.mock.calls[1] as unknown as [string, RequestInit])[1].body))).toEqual({
    program: 'claude:1',
    model: 'haiku',
    mode: 'ask',
  });
  expect(JSON.parse(String((sent.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({ ...choice, conversation: 'c' });
  vi.advanceTimersByTime(8000);
  prepareAssistant(choice);
  expect(sent).toHaveBeenCalledTimes(3);
  await Promise.resolve();
});
