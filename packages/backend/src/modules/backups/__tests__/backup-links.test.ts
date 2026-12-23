import { describe, expect, it } from 'vitest';
import type { ArchiveEntry } from '@/core/archive/archive.service';
import { validateArchiveLinks } from '../backup-links';
import path from 'node:path';

const normal = (value: string) => {
  if (path.posix.isAbsolute(value)) throw new Error('Backup contains unsupported file types');
  const result = path.posix.normalize(value.replace(/^(\.\/)+/, ''));
  if (result === '..' || result.startsWith('../')) throw new Error('Backup contains unsupported file types');
  return result;
};
describe('backup archive links', () => {
  it.each(['app-data', 'app', 'user-config'])('preserves container targets as link text in %s', (group) => {
    expect(() =>
      validateArchiveLinks(
        [
          { path: group, type: 'd' },
          { path: `${group}/absolute`, type: 'l', linkTarget: '/container/config.yaml' },
          { path: `${group}/external`, type: 'l', linkTarget: '../../outside' },
          { path: `${group}/dangling`, type: 'l', linkTarget: 'not-created-yet' },
          { path: `${group}/cycle-a`, type: 'l', linkTarget: 'cycle-b' },
          { path: `${group}/cycle-b`, type: 'l', linkTarget: 'cycle-a' },
        ],
        normal,
      ),
    ).not.toThrow();
  });

  it.each(['app-data', 'app', 'user-config'])('rejects entries beneath a link in %s in either archive order', (group) => {
    const entries = [
      { path: `${group}/redirect`, type: 'l', linkTarget: '/outside' },
      { path: `${group}/redirect/overwrite`, type: '-' },
    ];
    for (const ordered of [entries, [...entries].reverse()]) expect(() => validateArchiveLinks(ordered, normal)).toThrow('unsupported file types');
  });

  it.each(
    [
      [{ path: '.', type: 'l', linkTarget: '/outside' }],
      [{ path: 'app-data', type: 'l', linkTarget: '/outside' }],
      [{ path: 'app', type: 'l', linkTarget: '/outside' }],
      [{ path: 'user-config', type: 'l', linkTarget: '/outside' }],
      [{ path: '/outside', type: '-' }],
      [{ path: '../outside', type: '-' }],
      [{ path: 'unknown/link', type: 'l', linkTarget: '/outside' }],
      [{ path: 'app-data/link', type: 'l' }],
      [{ path: 'app-data/link', type: 'l', linkTarget: 'bad\nname' }],
      [{ path: 'app-data/link', type: 'l', linkTarget: 'x'.repeat(4097) }],
      [{ path: 'app-data/pipe', type: 'p' }],
      [{ path: 'app-data/redirect/../overwrite', type: '-' }],
      [{ path: 'app-data/./redirect/../../overwrite', type: '-' }],
      [{ path: 'app-data/hard', type: 'h', linkTarget: '/outside' }],
      [
        { path: 'app-data/link', type: 'l', linkTarget: '/outside' },
        { path: './app-data/link', type: '-' },
      ],
    ].map((entries) => ({ entries: entries as ArchiveEntry[] })),
  )('still rejects invalid members, roots, link text and special files: $entries', ({ entries }) => {
    expect(() => validateArchiveLinks(entries, normal)).toThrow('unsupported file types');
  });
});
