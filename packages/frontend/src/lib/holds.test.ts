import { expect, test } from 'bun:test';
import { holds } from './holds';

type Answer = { name: string; port?: number };
const isAnswer = (value: unknown) =>
  holds<Answer>(value, {
    name: (name) => typeof name === 'string',
    port: (port) => port === undefined || typeof port === 'number',
  });

test('an answer has exactly the known fields', () => {
  expect(isAnswer({ name: 'orbis' })).toBe(true);
  expect(isAnswer({ name: 'orbis', port: 443 })).toBe(true);
  expect(isAnswer({ name: 'orbis', port: '443' })).toBe(false);
  expect(isAnswer({ name: 'orbis', extra: true })).toBe(false);
  expect(isAnswer({ port: 443 })).toBe(false);
});

test('anything but an object is refused', () => {
  for (const value of [null, undefined, 'orbis', 1, [], ['orbis']]) expect(isAnswer(value)).toBe(false);
});
