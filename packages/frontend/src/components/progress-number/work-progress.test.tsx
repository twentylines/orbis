import { expect, test } from 'bun:test';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { History } from '@/modules/memory-lane/lane-model';
import { FramedLook, type Look } from '@/modules/themes/active-look';
import { digitsAt } from './progress-number';
import { shareOf, WorkPicture, WorkProgress } from './work-progress';

const { doneOf, workOf } = await import('@/modules/memory-lane/memory-lane-card');
const GiB = 1024 ** 3;
const source = { appName: (urn: string) => urn.split(':')[0] ?? '', appIcon: (urn: string) => `/icon/${urn}` };
const history = (more: object) => ({ run: null, restore: null, ...more }) as unknown as History;
const run = { id: 'a', status: 'running', message: 'Copying files.', percent: 40, notes: [], addedBytes: 0 };

test('the digits stand still on whole numbers and turn over together', () => {
  expect(digitsAt(0)).toEqual([0, 0, 0]);
  expect(digitsAt(42)).toEqual([0, 4, 2]);
  expect(digitsAt(100)).toEqual([1, 0, 0]);
  expect(digitsAt(140)).toEqual([1, 0, 0]);
  expect(digitsAt(99)).toEqual([0, 9, 9]);
  const [hundreds, nines] = digitsAt(99.8);
  expect(hundreds).toBeCloseTo(nines - 9);
  expect(hundreds).toBeGreaterThan(0);
  const [, tens, ones] = digitsAt(39.8);
  expect(tens - 3).toBeCloseTo(ones - 9);
  expect(ones).toBeGreaterThan(9);
});

test('the default look shows a number, and nothing it does not know', () => {
  expect(renderToStaticMarkup(<WorkProgress label="Copying" value={12.4} />)).toContain('aria-valuenow="12"');
  const unknown = renderToStaticMarkup(<WorkProgress label="Copying" value={undefined} />);
  expect(unknown).toContain('aria-busy="true"');
  expect(unknown).not.toContain('progress-number');
  expect(renderToStaticMarkup(<WorkPicture value={75}>x</WorkPicture>)).toContain('--left:0.250');
  expect([shareOf(1, 4), shareOf(9, 4), shareOf(1, 0), shareOf(1, null)]).toEqual([25, 100, undefined, undefined]);
});

test('a theme keeps its own bar and its plain icons', () => {
  const themed = (content: ReactNode) =>
    renderToStaticMarkup(<FramedLook.Provider value={{ look: { theme: { name: 'XP' } } as unknown as Look }}>{content}</FramedLook.Provider>);
  expect(
    themed(
      <WorkProgress label="Copying" value={12}>
        <progress value={12} />
      </WorkProgress>,
    ),
  ).toBe('<progress value="12"></progress>');
  expect(themed(<WorkPicture value={12}>x</WorkPicture>)).toBe('x');
});

test('a backup says which app it saves and how much of it all is done', () => {
  expect(doneOf(1.9 * GiB, 12.4 * GiB)).toBe('1.9 of 12.4 GiB');
  expect(doneOf(20 * GiB, 12.4 * GiB)).toBe('12.4 of 12.4 GiB');
  const some = { ...run, app: 'immich:store', doneBytes: 1.9 * GiB, totalBytes: 12.4 * GiB };
  expect(workOf(history({ run: some }), source)?.line).toEqual({ icon: '/icon/immich:store', text: 'immich', more: '1.9 of 12.4 GiB' });
  expect(workOf(history({ run: { ...some, app: null } }), source)?.line).toEqual({ text: 'Orbis', more: '1.9 of 12.4 GiB' });
  expect(workOf(history({ run: { ...some, percent: 99, doneBytes: some.totalBytes } }), source)?.line.more).toBe('stops for a moment');
  expect(workOf(history({ run: { ...some, percent: 60, step: 'apps' } }), source)?.line.more).toBe('stops for a moment');
  expect(workOf(history({ run: { ...some, percent: 99, step: 'copy', doneBytes: some.totalBytes } }), source)?.line.more).toBe('12.4 of 12.4 GiB');
  expect(workOf(history({ run }), source)?.line).toEqual({ text: 'Copying files' });
  expect(workOf(history({ run: { ...run, status: 'succeeded' } }), source)).toBeNull();
});

test('a restore says what it brings back', () => {
  const restore = { id: 'b', status: 'running', app: 'immich:store', percent: null };
  expect(workOf(history({ restore }), source)).toMatchObject({
    percent: null,
    label: 'Restoring',
    line: { icon: '/icon/immich:store', text: 'Restoring immich' },
  });
  expect(workOf(history({ restore: { ...restore, app: null } }), source)?.line).toMatchObject({ text: 'Restoring the server' });
});
