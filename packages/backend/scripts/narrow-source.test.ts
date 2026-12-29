import { expect, test } from 'bun:test';
import { narrowSource } from './narrow-source';

test('means the same with one byte for each character', () => {
  const source = "return ['a → b', `…${1}`, '🙂é', /^[—–]$/.test('–'), /^🙂$/u.test('🙂')]";
  const narrow = narrowSource(source);
  expect([...narrow].every((character) => character <= 'ÿ')).toBe(true);
  expect(new Function(narrow)()).toEqual(['a → b', '…1', '🙂é', true, true]);
});

test('refuses what an escape would change', () => {
  expect(() => narrowSource("'\\→'")).toThrow();
  expect(() => narrowSource('String.raw`→`')).toThrow();
});
