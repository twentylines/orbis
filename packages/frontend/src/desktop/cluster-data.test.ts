import { expect, test } from 'bun:test';
import type { Cluster } from './cluster';
import { pairedServers, seenFromHere } from './cluster-data';

const server = (id: string, role: 'admin' | 'member', local = false) => ({ id, name: id, url: local ? '' : `https://${id}`, role, local });
const cluster = (over: Partial<Cluster>): Cluster => ({ id: 'a', name: 'Home', role: 'admin', localId: 'a', servers: [], ...over });

test('a managed server manages nothing, but knows the others', () => {
  const seen = seenFromHere(
    cluster({
      role: 'member',
      localId: 'b',
      arrangement: 'main',
      admin: { id: 'a', name: 'a', apps: true },
      servers: [server('b', 'member', true), server('a', 'admin'), server('c', 'member')],
    }),
  );
  expect(seen).toMatchObject({ role: 'member', isMain: false });
  expect(seen.servers.map(({ id }) => id)).toEqual(['b']);
  expect(seen.others?.map(({ id }) => id)).toEqual(['a', 'c']);
  expect(pairedServers(seen).map(({ id }) => id)).toEqual(['a']);
});

test('every equal server manages the others', () => {
  const seen = seenFromHere(
    cluster({
      role: 'member',
      localId: 'b',
      arrangement: 'equal',
      admin: { id: 'a', name: 'a' },
      servers: [server('b', 'member', true), server('a', 'admin'), server('c', 'member')],
    }),
  );
  expect(seen).toMatchObject({ role: 'admin', isMain: false });
  expect(pairedServers(seen).map(({ id, role }) => [id, role])).toEqual([
    ['a', 'member'],
    ['c', 'member'],
  ]);
});

test('an older main server that shares no addresses still appears', () => {
  const seen = seenFromHere(cluster({ role: 'member', localId: 'b', admin: { id: 'a', name: 'Atlas' }, servers: [server('b', 'member', true)] }));
  expect(seen.others).toMatchObject([{ id: 'a', name: 'Atlas' }]);
});
