import { expect, it } from 'vitest';
import { minimumVersionProblem } from './minimum-version';

it('compares only versions that can be read', () => {
  expect(['4.5', 'latest', 'v'].map((minimum) => minimumVersionProblem('4.10.1', minimum))).toEqual(['unreadable', 'unreadable', 'unreadable']);
  expect(['4.10.1', 'v4.5.0', '', null, undefined].map((minimum) => minimumVersionProblem('4.10.1', minimum))).toEqual(Array(5).fill(undefined));
  expect(minimumVersionProblem('4.10.1', '4.11.0')).toBe('newer');
  expect(minimumVersionProblem('nightly', '4.11.0')).toBeUndefined();
});
