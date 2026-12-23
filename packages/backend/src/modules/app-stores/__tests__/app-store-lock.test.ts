import { setImmediate } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { readAppRepository, withAppRepositoryCustody } from '../app-store-lock';

describe('App repository', () => {
  it('is read by several at once and changed by one alone, in the order they came', async () => {
    const log: string[] = [];
    const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
    const step = (name: string) => () => {
      log.push(name);
      const gate = Promise.withResolvers<void>();
      gates.set(name, gate);
      return gate.promise;
    };
    const finish = async (name: string) => {
      gates.get(name)?.resolve();
      await setImmediate();
    };
    const all = [
      readAppRepository('a', step('read 1')),
      readAppRepository('a', step('read 2')),
      withAppRepositoryCustody('a', step('write')),
      readAppRepository('a', step('read 3')),
      readAppRepository('b', step('other')),
    ];
    await setImmediate();
    expect(log.sort()).toEqual(['other', 'read 1', 'read 2']);
    await finish('read 1');
    expect(log).not.toContain('write');
    await finish('read 2');
    expect(log).toContain('write');
    expect(log).not.toContain('read 3');
    await finish('write');
    expect(log).toContain('read 3');
    await Promise.all(['read 3', 'other'].map(finish));
    await Promise.all(all);
  });

  it('goes on after a reader failed', async () => {
    await expect(readAppRepository('a', () => Promise.reject(new Error('unreadable')))).rejects.toThrow('unreadable');
    await expect(withAppRepositoryCustody('a', async () => 'changed')).resolves.toBe('changed');
  });
});
