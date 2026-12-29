import { BadRequestException } from '@nestjs/common';
import { type } from 'arktype';
import { castAppUrn } from '@/common/helpers/app-helpers';

export const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const app = /^[^/:\s.][^/:\s]*:[^/:\s.][^/:\s]*$/;
export const schedule = type({
  '+': 'reject',
  every: "'never' | 'day' | 'week'",
  day: '0 <= number.integer <= 6',
  hour: '0 <= number.integer <= 23',
  minute: '0 <= number.integer <= 59',
});
export const spot = type({ moment: uuid, 'app?': app, path: 'string <= 4096', 'credentials?': 'object' });
export const search = type({ '+': 'reject', moment: uuid, 'app?': app, name: '1 <= string <= 255', 'limit?': '1 <= number.integer <= 100' });
const target = { moment: uuid, 'app?': app, 'path?': '1 <= string <= 4096' } as const;
export const back = type({
  '+': 'reject',
  ...target,
  reviewId: uuid,
  'acceptWithoutSafety?': 'boolean',
  confirmation: "'replace'",
  'credentials?': 'object',
});
export const look = type({ '+': 'reject', ...target });
export const saved = type({ '+': 'reject', end: '1 <= string <= 20' });
export const unlock = type({ '+': 'reject', key: '1 <= string <= 100', credentials: 'object' });
export const place = type({ '+': 'reject', folder: '1 <= string <= 4096 | null', 'acceptSameDisk?': 'boolean', credentials: 'object' });
export const one = type({ '+': 'reject', moment: uuid, 'credentials?': 'object' });

export function asked<T>(schema: (value: unknown) => T | type.errors, body: unknown): T {
  const value = schema(body);
  if (value instanceof type.errors) throw new BadRequestException('Choose something from the history and try again.');
  return value;
}

export function itemPath(app?: string, path?: string) {
  if (path === undefined) return;
  if (!app || !/^(data|volume\.[^/]+)\//.test(path) || path.split('/').some((part) => !part || part === '.' || part === '..' || part.includes('\0')))
    throw new BadRequestException('Choose a file or folder inside the app’s data.');
  return path;
}

export const urn = (value?: string) => (value === undefined ? undefined : castAppUrn(value));

export function searched({ moment, app, name, limit = 100 }: typeof search.infer) {
  if (!name.trim() || name.includes('/')) throw new BadRequestException('Enter part of a file name.');
  return { moment, app, name: name.trim(), limit };
}
