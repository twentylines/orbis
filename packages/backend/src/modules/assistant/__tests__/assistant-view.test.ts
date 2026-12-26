import { createFormat, resolveTemplate, viewText } from '@runtipi/common/schemas/template-view';
import { it, expect } from 'vitest';
import type { AssistantMessage } from '@runtipi/common/schemas/assistant';
import { Secrets } from '../assistant-secrets';
import { showView } from '../assistant-view';

it('bounds views by count and total UTF-8 bytes and makes room for replacements', () => {
  const message: AssistantMessage = { id: 'answer', role: 'assistant', parts: [], at: 1 };
  const secrets = new Secrets();
  const draw = (id?: string, rows = 1) =>
    JSON.parse(
      showView(
        message,
        { id, title: 'Notes', template: '<p>Notes</p>', data: { notes: Array.from({ length: rows }, () => ({ text: '界'.repeat(1000) })) } },
        secrets,
      ),
    ).id as string;
  const first = draw(undefined, 60);
  expect(() => draw(undefined, 40)).toThrow('256 KiB');
  expect(message.parts).toHaveLength(1);
  expect(draw(first, 40)).toBe(first);
  draw(undefined, 40);
  for (let i = 0; i < 6; i++) draw();
  expect(() => draw()).toThrow('Eight views');
  expect(draw(first)).toBe(first);
  expect(message.parts).toHaveLength(8);
});

const GB = 1024 ** 3;
const disk = {
  mount: '/',
  mounts: ['/', '/home'],
  sizeBytes: 1300 * GB,
  usedBytes: 786 * GB,
  availableBytes: 481 * GB,
  accountedBytes: 40 * GB,
  unaccounted: 746 * GB,
  reasons: ['snapshots_are_not_counted'],
  folders: [
    { folder: '/usr', depth: 1, bytes: 14 * GB },
    { folder: '/', depth: 0, bytes: 40 * GB },
    { folder: '/var', depth: 1, bytes: 25 * GB },
    { folder: '/var/lib', depth: 2, bytes: 22 * GB },
  ],
  categories: [{ name: 'docker images', bytes: 1.5 * GB }],
};
const show = (measured: unknown, storage = '/', more: object = {}) => {
  const message: AssistantMessage = { id: 'answer', role: 'assistant', parts: [], at: 1 };
  const answer = JSON.parse(showView(message, { title: 'Main disk', storage, ...more }, new Secrets(), measured)) as { shown: string };
  const [part] = message.parts;
  if (part?.type !== 'view') throw new Error('no view');
  return { view: part.view, shown: answer.shown.replaceAll('\u00a0', ' ') };
};

it('distinguishes an old measurement from a first scan in progress', () => {
  const measuredAt = new Date(Date.now() - 12 * 60_000).toISOString();
  const old = show({ partial: true, disks: [{ ...disk, measuredAt, measuring: true }] });
  expect(old.shown).toContain('Measured 12 minutes ago · refreshing');
  const first = show({ partial: true, disks: [{ ...disk, partial: true, measuring: true, foldersMeasured: 3, foldersTotal: 9 }] });
  expect(first.shown).toContain('Still measuring, 3 of 9 folders');
  expect(first.shown).not.toContain('Measuring stopped early');
});

it('draws what fills a disk only from the measurement, with what is missing as its own row', () => {
  const { view, shown } = show({ partial: false, disks: [disk] }, '/home', { template: '<p>{own.used}</p>', data: { used: 1 } });
  expect(view.values['own.used']).toBe(786 * GB);
  expect(view.lists['own.rows']?.map((row) => [row.title, row.used, row.inside])).toEqual([
    ['/var', 25 * GB, '/var/lib'],
    ['/usr', 14 * GB, ''],
  ]);
  for (const words of ['786 GB', 'used of 1.3 TB', '481 GB free', 'Not accounted for', '746 GB', 'Snapshots are not counted', 'Docker images'])
    expect(shown).toContain(words);
  expect(shown).not.toContain('Measuring stopped early');
  expect(shown).toBe(viewText(resolveTemplate(view.nodes, view, createFormat({ hour12: false, locale: 'en' }))).replaceAll('\u00a0', ' '));
});

it('says when measuring stopped early, sums up small folders and hides a row for nothing missing', () => {
  const folders = Array.from({ length: 11 }, (_, at) => ({ folder: `/f${at}`, depth: 1, bytes: (20 - at) * GB }));
  const { view, shown } = show({ partial: true, disks: [{ ...disk, folders, unaccounted: 0 }] });
  expect(view.lists['own.rows']).toHaveLength(9);
  expect(view.lists['own.rows']?.at(-1)).toMatchObject({ title: '3 smaller folders', used: 33 * GB });
  expect(shown).toContain('Measuring stopped early');
  expect(shown).not.toContain('Not accounted for');
});

it('refuses a disk that was not measured and a view without anything to draw', () => {
  expect(() => show(undefined)).toThrow('Measure with disk_use first');
  expect(() => show({ disks: [disk] }, '/mnt')).toThrow('Use one of /.');
  expect(() => show({ disks: [disk] }, '/', { storage: undefined })).toThrow('Write a template');
});

it.each([{ categories: [] }, { reasons: [] }, { folders: [] }, { folders: [], categories: [], reasons: [] }])(
  'draws the measured totals without %j',
  (fields) => {
    const { shown } = show({ disks: [{ ...disk, ...fields }] });
    expect(shown).toContain('786 GB used');
    if (fields.folders && !fields.categories) expect(shown).toContain('Docker images');
  },
);

it('draws a totals-only reading from an older Host', () => {
  const { shown } = show({ partial: true, disks: [{ mount: '/', sizeBytes: 100 * GB, usedBytes: 18 * GB }] });
  expect(shown).toContain('18 GB used of 100 GB');
  expect(shown).toContain('Measuring stopped early');
});
