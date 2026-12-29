import { expect, test } from 'bun:test';
import type { AppInfo } from '@/types/app.types';
import { pickWellKnown, unaskedForm } from './first-apps';

const info = (change: object = {}) =>
  ({
    id: 'jellyfin',
    name: 'Jellyfin',
    available: true,
    supported_architectures: ['amd64', 'arm64'],
    form_fields: [],
    ...change,
  }) as unknown as AppInfo;

test('the plain edition of an app stands for its numbered ones, in a fixed order', () => {
  const picked = pickWellKnown([{ id: 'memos' }, { id: 'immich-2' }, { id: 'immich' }, { id: 'immich-1' }, { id: 'jellyfin-1' }, { id: 'unknown' }]);
  expect(picked.map(({ id }) => id)).toEqual(['jellyfin-1', 'immich', 'memos']);
});

test('an app that has to ask something first is not offered', () => {
  const field = { type: 'text', label: 'Key', env_variable: 'KEY', required: true };
  expect(unaskedForm(info({ form_fields: [field] }))).toBeUndefined();
  expect(unaskedForm(info({ force_expose: true }))).toBeUndefined();
  expect(
    unaskedForm(
      info({
        form_fields: [
          { ...field, default: 'one' },
          { ...field, env_variable: 'NOTE', required: false },
          { ...field, type: 'random', env_variable: 'SECRET' },
        ],
      }),
    ),
  ).toMatchObject({
    KEY: 'one',
    exposed: false,
    openPort: true,
  });
});
