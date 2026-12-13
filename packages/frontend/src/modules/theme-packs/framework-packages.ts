import { dashboardFetch } from '@/lib/dashboard-session-transport';
import type { ThemeFrameworkCatalogue } from '@runtipi/common/schemas/theme-framework-catalogue';
import { frameworkIdSchema } from '@runtipi/common/schemas/theme-framework-contract';
import { compareThemeVersions } from './theme-catalogue';

type CatalogueTheme = ThemeFrameworkCatalogue['themes'][number];
export type InstalledFrameworkTheme = { id: string; name: string; version: string; previousVersion: string | null };
export type InstalledFrameworkThemes = { installed: InstalledFrameworkTheme[]; runtimeAvailable: boolean };
export type FrameworkPackageAction = { kind: 'install' | 'update' | 'rollback' | 'remove'; id: string; version: string };
type StoreEntry = { id: string; catalogue?: CatalogueTheme; installed?: InstalledFrameworkTheme };

const appearanceSessions = new WeakMap<AbortSignal, number>();
let appearanceSessionSequence = 0;

export function frameworkAppearanceKey(accountId: number, session: AbortSignal) {
  let sessionId = appearanceSessions.get(session);
  if (sessionId === undefined) {
    sessionId = ++appearanceSessionSequence;
    appearanceSessions.set(session, sessionId);
  }
  return ['framework-workspace-appearance', accountId, sessionId] as const;
}

const versionPattern = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const isVersion = (value: unknown): value is string => typeof value === 'string' && versionPattern.test(value);
const unsupported = () => new Error('The server returned an unsupported installed theme list.');

function decodeInstalledThemes(value: unknown): InstalledFrameworkThemes {
  if (!value || typeof value !== 'object') throw unsupported();
  const { installed, runtimeAvailable } = value as Record<string, unknown>;
  if (typeof runtimeAvailable !== 'boolean' || !Array.isArray(installed) || installed.length > 12) throw unsupported();
  const ids = new Set<string>();
  const themes = installed.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object') throw unsupported();
    const { id, name, version, previousVersion } = entry as Record<string, unknown>;
    if (
      !frameworkIdSchema.allows(id) ||
      ids.has(id) ||
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 160 ||
      !isVersion(version) ||
      (previousVersion !== null && (!isVersion(previousVersion) || previousVersion === version))
    )
      throw unsupported();
    ids.add(id);
    return { id, name, version, previousVersion };
  });
  return { installed: themes, runtimeAvailable };
}

async function packagesRequest(path: string, method: 'GET' | 'POST' | 'DELETE', signal: AbortSignal, timeout: number) {
  const response = await dashboardFetch(`/api/theme-framework/${path}`, {
    method,
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
  }).catch(() => {
    throw new Error(
      method === 'GET'
        ? 'Installed themes could not be loaded. Check the connection and retry.'
        : 'The theme request did not finish. Refresh to check the installed version before retrying.',
    );
  });
  if (!response.ok) {
    if (response.status === 401) throw new Error('Sign in again to manage themes.');
    if (response.status === 403) throw new Error('Theme package management requires an operator account.');
    if (method === 'GET') throw new Error('Installed themes could not be loaded.');
    if (response.status === 409 || response.status === 404) throw new Error('The theme version changed or is unavailable. Refresh and try again.');
    if (response.status === 422) throw new Error('The theme package did not pass verification.');
    if (response.status === 503) throw new Error('Theme package management is temporarily unavailable. Try again shortly.');
    if (response.status === 400 && method === 'POST') throw new Error('The theme could not be saved. Check available theme storage and try again.');
    throw new Error('The theme package change could not be saved.');
  }
  const value: unknown = await response.json().catch(() => {
    throw unsupported();
  });
  return decodeInstalledThemes(value);
}

export const readInstalledFrameworkThemes = (signal: AbortSignal) => packagesRequest('installed', 'GET', signal, 10_000);

export function manageFrameworkPackage({ kind, id, version }: FrameworkPackageAction, signal: AbortSignal) {
  if (!frameworkIdSchema.allows(id) || !isVersion(version)) throw new Error('Choose a valid theme version.');
  switch (kind) {
    case 'install':
    case 'update':
      return packagesRequest(`packages/${id}/${version}/install`, 'POST', signal, 45_000);
    case 'rollback':
      return packagesRequest(`installed/${id}/${version}/rollback`, 'POST', signal, 15_000);
    case 'remove':
      return packagesRequest(`installed/${id}/${version}`, 'DELETE', signal, 15_000);
  }
}

export function frameworkStoreEntries(
  catalogue: ThemeFrameworkCatalogue | null | undefined,
  installed: InstalledFrameworkThemes | undefined,
  legacyIds: ReadonlySet<string>,
  search: string,
): StoreEntry[] {
  const entries = new Map<string, StoreEntry>();
  for (const theme of installed?.installed ?? []) entries.set(theme.id, { id: theme.id, installed: theme });
  for (const theme of catalogue?.themes ?? []) {
    const previous = entries.get(theme.id);
    if (legacyIds.has(theme.id) && !previous?.installed) continue;
    if (!previous?.catalogue || compareThemeVersions(theme.version, previous.catalogue.version) > 0)
      entries.set(theme.id, { ...previous, id: theme.id, catalogue: theme });
  }
  const term = search.trim().toLowerCase();
  return [...entries.values()].filter(({ catalogue: item, installed: local }) =>
    term ? [item?.name, local?.name, item?.description, item?.author].some((value) => value?.toLowerCase().includes(term)) : true,
  );
}
