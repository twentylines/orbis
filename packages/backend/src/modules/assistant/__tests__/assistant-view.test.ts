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
  for (const words of ['786 GB', 'used of 1,300 GB', '481 GB free', 'Not accounted for', '746 GB', 'Snapshots are not counted'])
    expect(shown).toContain(words);
  expect(shown).not.toContain('Measuring stopped early');
  expect(shown).not.toContain('Docker images');
  expect(view.lists['own.kinds']).toBeUndefined();
});

it('says when measuring stopped early, sums up small folders and hides a row for nothing missing', () => {
  const folders = Array.from({ length: 11 }, (_, at) => ({ folder: `/f${at}`, depth: 1, bytes: (20 - at) * GB }));
  const { view, shown } = show({ partial: true, disks: [{ ...disk, folders, unaccounted: 0 }] });
  expect(view.lists['own.rows']).toHaveLength(6);
  expect(view.lists['own.rows']?.at(-1)).toMatchObject({ title: '6 smaller folders', used: 75 * GB });
  expect(shown).toContain('Measuring stopped early');
  expect(shown).not.toContain('Not accounted for');
});

it('refuses a disk that was not measured and a view without anything to draw', () => {
  expect(() => show(undefined)).toThrow('Measure with disk_use first');
  expect(() => show({ disks: [disk] }, '/mnt')).toThrow('Use one of /.');
  expect(() => show({ disks: [disk] }, '/', { storage: undefined })).toThrow('write a template');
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

it('looks below dominant folders and counts every measured byte once, including the rest', () => {
  const folders = [
    ['/home', 700],
    ['/home/a', 690],
    ['/home/a/photos', 360],
    ['/home/a/photos/old', 120],
    ['/home/a/music', 300],
    ['/home/a/music', 300],
    ['/home2', 45],
  ].map(([folder, size]) => ({ folder, bytes: Number(size) * GB }));
  const { view, shown } = show({
    disks: [
      { ...disk, folders, accountedBytes: 745 * GB, unaccounted: 41 * GB },
      { mount: '/media', sizeBytes: 50 * GB, usedBytes: 17 * GB },
    ],
  });
  const rows = view.lists['own.rows'] ?? [];
  expect(rows.map((r) => r.title)).toEqual(['/home/a/photos', '/home/a/music', '/home2', 'Other in /home/a', 'Other in /home']);
  expect(rows[0]?.inside).toBe('/home/a/photos/old');
  expect(rows.reduce((sum, row) => sum + Number(row.used), 0)).toBe(745 * GB);
  expect(view.lists['own.disks']).toEqual([{ title: '/media', used: 17 * GB, total: 50 * GB }]);
  expect(shown).toContain('/media');
  expect(shown).toContain('17 GB of 50 GB');
});

it('distinguishes the rest of the disk from missing data in a focused scan', () => {
  const { view, shown } = show({ folder: '/srv', disks: [{ ...disk, folders: [{ folder: '/srv/app', bytes: 40 * GB }] }] });
  expect(view.values['own.missing']).toBe(0);
  expect(shown).toContain('Only /srv');
  expect(shown).not.toContain('Not accounted for');
});

it('reports shared blocks and a missing breakdown in the visible note', () => {
  expect(show({ disks: [{ ...disk, accountedBytes: 800 * GB, unaccounted: -14 * GB }] }).view.values['own.note']).toContain('share data');
  const { view } = show({ disks: [{ mount: '/', usedBytes: 10, sizeBytes: 20, partial: true }] });
  expect(view.values['own.note']).toContain('No folder breakdown');
  expect(view.values['own.missing']).toBe(10);
});

it('folds even a handful of tiny folders into one exact sum without a zero bar in either rendering', () => {
  const folders = [
    { folder: '/home', bytes: 60 * GB },
    { folder: '/srv', bytes: 4096 },
    { folder: '/lost+found', bytes: 16384 },
    { folder: '/opt', bytes: 4096 },
  ];
  const usedBytes = 60 * GB + 24576;
  const { view, shown } = show({ disks: [{ mount: '/', sizeBytes: 100 * GB, usedBytes, folders }] });
  expect(view.lists['own.rows']).toMatchObject([
    { title: '/home', used: 60 * GB },
    { title: '3 smaller folders', used: 24576 },
  ]);
  const themed = viewText(resolveTemplate(view.nodes, view, createFormat({ hour12: false, locale: 'en' })));
  for (const text of [shown, themed]) {
    expect(text).toContain('3 smaller folders');
    expect(text).not.toMatch(/lost\+found|\/srv|\/opt|\b0%/);
  }
  expect(shown).toContain('<1 GB');
  expect(themed).toMatch(/24\sKB/);
});

it('keeps the largest few when even the largest is under one percent of capacity', () => {
  const folders = Array.from({ length: 9 }, (_, i) => ({ folder: `/f${i}`, bytes: (i + 1) * 1024 }));
  const { view, shown } = show({ disks: [{ mount: '/', sizeBytes: 100 * GB, usedBytes: 45 * 1024, folders }] });
  expect(view.lists['own.rows']?.map((row) => [row.title, row.used])).toEqual([
    ['/f8', 9 * 1024],
    ['/f7', 8 * 1024],
    ['/f6', 7 * 1024],
    ['6 smaller folders', 21 * 1024],
  ]);
  expect(shown).toContain('<1% used');
  expect(shown).not.toMatch(/\b0%|\b0 GB/);
});

it.each([35, 40, 55])('uses only the more complete breakdown with %i GB of categories including Docker under /var', (categorized) => {
  const selected = {
    mount: '/media',
    sizeBytes: 120 * GB,
    usedBytes: 90 * GB,
    accountedBytes: 85 * GB,
    folders: [
      { folder: '/media/var', bytes: 40 * GB },
      { folder: '/media/var/lib/docker', bytes: 30 * GB },
    ],
    categories: [
      { name: 'Docker images', bytes: 30 * GB },
      { name: 'App data', bytes: (categorized - 30) * GB },
    ],
  };
  const { view, shown } = show({ disks: [disk, selected] }, '/media');
  const rows = view.lists['own.rows'] ?? [];
  expect(rows.reduce((sum, row) => sum + Number(row.used), 0)).toBe(85 * GB);
  expect(view.lists['own.disks']).toEqual([{ title: 'Main disk', used: 786 * GB, total: 1300 * GB }]);
  expect(view.values['own.missing']).toBe(5 * GB);
  expect(view.lists['own.kinds']).toBeUndefined();
  const themed = viewText(resolveTemplate(view.nodes, view, createFormat({ hour12: false, locale: 'en' })));
  for (const text of [shown, themed]) {
    expect(text.includes('Docker images')).toBe(categorized > 40);
    expect(text.includes('/media/var')).toBe(categorized <= 40);
    expect(text).not.toContain('/usr');
  }
});
