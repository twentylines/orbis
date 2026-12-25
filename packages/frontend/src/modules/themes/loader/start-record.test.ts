import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { forgiveStarts, keepsFailing, recordStart } from './start-record';

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
});
afterEach(() => vi.useRealTimers());
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

test('gives up after two starts that never finished', () => {
  recordStart('/a');
  pass(20_000);
  expect(keepsFailing('/a')).toBe(false);
  recordStart('/a');
  pass(20_000);
  expect(keepsFailing('/a')).toBe(true);
  expect(keepsFailing('/b')).toBe(false);
  forgiveStarts('/a');
  expect(keepsFailing('/a')).toBe(false);
});

test('many tabs that start together are no failure, and neither is leaving in the usual way', () => {
  for (let tab = 0; tab < 5; tab++) recordStart('/a');
  expect(keepsFailing('/a')).toBe(false);
  window.dispatchEvent(new Event('pagehide'));
  pass(60_000);
  expect(keepsFailing('/a')).toBe(false);
});

test('one finished start clears the record', () => {
  recordStart('/a');
  recordStart('/a');
  recordStart('/a')();
  pass(60_000);
  expect(keepsFailing('/a')).toBe(false);
});

test('damaged storage counts as no record', () => {
  localStorage.setItem('orbis-theme-starts', '{"x":');
  expect(keepsFailing('/a')).toBe(false);
  localStorage.setItem('orbis-theme-starts', '[null,3,{"look":"/a"}]');
  expect(keepsFailing('/a')).toBe(false);
});
