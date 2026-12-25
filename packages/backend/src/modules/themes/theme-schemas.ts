import { SHA256 } from '@/common/values';
import { parseVersion } from '@runtipi/common/schemas/theme/version';
import { type } from 'arktype';

/** Everything fits into a settings export, and restoring one stays within a single undoable change. */
export const maximumThemes = 24;
export const maximumStored = 95 * 1024 * 1024;

const digest = type(SHA256);
export const themeIdSchema = type(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).and('string <= 60');
const time = type('0 < number.integer <= 9007199254740991');
export const withdrawnSchema = type({ reason: '0 < string <= 500', by: "'operator' | 'catalogue'" }).onUndeclaredKey('reject');
export type Withdrawn = typeof withdrawnSchema.infer;

export const publicKeySchema = type(/^[A-Za-z0-9+/]{43}=$/);
const originSchema = type({ store: publicKeySchema, publisher: publicKeySchema.or('null') }).onUndeclaredKey('reject');
export type Origin = typeof originSchema.infer;
export const sameOrigin = (a?: Origin, b?: Origin) => !!a && a.store === b?.store && a.publisher === b.publisher;
const installedFields = {
  'origin?': originSchema,
  id: themeIdSchema,
  name: '0 < string <= 60',
  version: '0 < string <= 60',
  api: 'number.integer >= 1',
  digest,
  bytes: '0 < number.integer <= 33554432',
  addedAt: time,
  source: "'file' | 'catalogue'",
} as const;
export const installedThemeSchema = type(installedFields).onUndeclaredKey('reject');
export const savedThemeSchema = type({ ...installedFields, 'withdrawn?': withdrawnSchema }).onUndeclaredKey('reject');
export type InstalledTheme = typeof installedThemeSchema.infer;

export const installedSchema = type({
  version: '1',
  themes: installedThemeSchema.array().atMostLength(maximumThemes),
})
  .onUndeclaredKey('reject')
  .narrow(({ themes }) => new Set(themes.map(({ id }) => id)).size === themes.length);

export const versionSchema = type('string').narrow((value) => parseVersion(value) !== null);
/** Without versions the whole theme is withdrawn. */
export const storeWithdrawalSchema = type({ id: themeIdSchema, 'versions?': versionSchema.array(), reason: '0 < string <= 500' });

export const maximumRecord = 16 * 1024 * 1024;
/**
 * What was ever withdrawn, whether the theme is installed or not. Entries are never taken out: whoever allows a theme again
 * says so with an empty reason, and a store only replaces its own part with a newer signed one.
 */
export const themeRecordSchema = type({
  version: '1',
  own: type({ id: themeIdSchema, 'version?': '0 < string <= 60', reason: type('0 < string <= 500').or('null') }).array(),
  stores: type({ key: 'string <= 200', issue: 'number.integer >= 0', withdrawn: storeWithdrawalSchema.array() }).array(),
  /** Set once a record was lost. What it withdrew is not known any more, so every theme stays off until somebody allows it. */
  'lost?': 'true',
  /** Packages that came from a store, so its withdrawals count for them. */
  fromStore: digest.or(type({ digest, origin: originSchema })).array(),
}).onUndeclaredKey('reject');
export type ThemeRecord = typeof themeRecordSchema.infer;
export const emptyRecord: ThemeRecord = { version: 1, own: [], stores: [], fromStore: [] };

export function rememberOrigins(record: ThemeRecord, themes: InstalledTheme[]): ThemeRecord {
  const digests = new Set(themes.map(({ digest }) => digest));
  const fromStore = record.fromStore.filter((entry) => !digests.has(typeof entry === 'string' ? entry : entry.digest));
  for (const { digest, source, origin } of themes) if (source === 'catalogue') fromStore.push(origin ? { digest, origin } : digest);
  return { ...record, fromStore };
}

export const choiceSchema = type({
  theme: themeIdSchema.or('null'),
  'mode?': "'light' | 'dark' | 'system' | null",
  'scheme?': type('0 < string <= 60').or('null'),
}).onUndeclaredKey('reject');
export type Choice = { theme: string | null; mode: 'light' | 'dark' | 'system' | null; scheme: string | null };
export const noChoice: Choice = { theme: null, mode: null, scheme: null };
