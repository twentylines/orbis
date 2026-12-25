import { SHA256 } from '@/common/values';
import { type } from 'arktype';

/** Everything fits into a settings export, and restoring one stays within a single undoable change. */
export const maximumThemes = 24;
export const maximumStored = 95 * 1024 * 1024;

const digest = type(SHA256);
export const themeIdSchema = type(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).and('string <= 60');
const time = type('0 < number.integer <= 9007199254740991');
export const withdrawnSchema = type({ reason: '0 < string <= 500', by: "'operator' | 'catalogue'" }).onUndeclaredKey('reject');

export const installedThemeSchema = type({
  id: themeIdSchema,
  name: '0 < string <= 60',
  version: '0 < string <= 60',
  api: 'number.integer >= 1',
  digest,
  bytes: '0 < number.integer <= 33554432',
  addedAt: time,
  source: "'file' | 'catalogue'",
  'withdrawn?': withdrawnSchema,
}).onUndeclaredKey('reject');
export type InstalledTheme = typeof installedThemeSchema.infer;

export const installedSchema = type({
  version: '1',
  themes: installedThemeSchema.array().atMostLength(maximumThemes),
  'catalogue?': type({ key: 'string <= 200', issue: 'number.integer >= 0' }).onUndeclaredKey('reject'),
})
  .onUndeclaredKey('reject')
  .narrow(({ themes }) => new Set(themes.map(({ id }) => id)).size === themes.length);
export type Installed = typeof installedSchema.infer;

export const choiceSchema = type({
  theme: themeIdSchema.or('null'),
  'mode?': "'light' | 'dark' | 'system' | null",
  'scheme?': type('0 < string <= 60').or('null'),
}).onUndeclaredKey('reject');
export type Choice = { theme: string | null; mode: 'light' | 'dark' | 'system' | null; scheme: string | null };
export const noChoice: Choice = { theme: null, mode: null, scheme: null };
