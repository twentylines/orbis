import { dashboardFetch } from '@/lib/dashboard-session-transport';
import type { ThemeFrameworkDocument } from '@runtipi/common/schemas/theme-framework-contract';
import {
  frameworkSettingsMatch,
  frameworkThemeReferenceSchema,
  type FrameworkSettingValues,
  type FrameworkThemeReference,
} from '@runtipi/common/schemas/theme-framework-preferences';
import { validateThemeFrameworkDocument } from '@runtipi/common/schemas/theme-framework-validation';

export type FrameworkCustomisationSnapshot = {
  document: ThemeFrameworkDocument;
  revision: number;
  values: FrameworkSettingValues;
  settingsNeedReview: boolean;
};

export async function frameworkCustomisationRequest(
  theme: FrameworkThemeReference,
  signal: AbortSignal,
  update?: { expectedRevision: number; values: FrameworkSettingValues },
): Promise<FrameworkCustomisationSnapshot> {
  if (!frameworkThemeReferenceSchema.allows(theme)) throw new Error('Choose a valid theme version.');
  const response = await dashboardFetch(`/api/theme-framework/installed/${theme.id}/${theme.version}/settings`, {
    method: update ? 'PUT' : 'GET',
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    ...(update ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(update) } : {}),
  }).catch(() => {
    throw new Error(update ? 'Saving did not finish. Reload the saved settings before retrying.' : 'Theme settings could not be loaded.');
  });
  if (!response.ok) {
    if (response.status === 409) throw new Error('These settings changed. Reload the saved settings before saving.');
    if (response.status === 404) throw new Error('This theme version is unavailable. Refresh the Store and try again.');
    if (response.status === 401) throw new Error('Sign in again to customise themes.');
    if (response.status === 403) throw new Error('Theme customisation requires an operator account.');
    throw new Error(update ? 'The theme settings could not be saved.' : 'The theme settings could not be loaded.');
  }
  const invalid = () => new Error('The server returned unsupported theme settings.');
  const value: unknown = await response.json().catch(() => {
    throw invalid();
  });
  if (!value || typeof value !== 'object') throw invalid();
  const raw = value as Record<string, unknown>;
  const result = validateThemeFrameworkDocument(raw.document);
  if (
    !result.valid ||
    result.document.id !== theme.id ||
    result.document.version !== theme.version ||
    typeof raw.revision !== 'number' ||
    !Number.isSafeInteger(raw.revision) ||
    raw.revision < 0 ||
    typeof raw.settingsNeedReview !== 'boolean' ||
    !frameworkSettingsMatch(result.document, raw.values)
  )
    throw invalid();
  return { document: result.document, revision: raw.revision, values: raw.values, settingsNeedReview: raw.settingsNeedReview };
}
