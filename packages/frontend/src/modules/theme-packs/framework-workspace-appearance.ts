import { clearFrameworkAssets } from './framework-assets';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { useUserContext } from '@/context/user-context';
import type { ThemeFrameworkDocument } from '@runtipi/common/schemas/theme-framework-contract';
import {
  frameworkSelectionUpdateSchema,
  frameworkSettingsMatch,
  type FrameworkSettingValue,
  type FrameworkSettingValues,
  type FrameworkThemePreferences,
} from '@runtipi/common/schemas/theme-framework-preferences';
import { validateThemeFrameworkDocument } from '@runtipi/common/schemas/theme-framework-validation';
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { frameworkCustomisationRequest } from './framework-customisation-api';
import { frameworkAppearanceKey } from './framework-packages';

export type WorkspaceTheme = {
  revision: number;
  mode: 'framework';
  document: ThemeFrameworkDocument;
  values: FrameworkSettingValues;
};
type WorkspaceAppearance = WorkspaceTheme | { revision: number | null; mode: 'inherit' | 'default' };
type AppearanceChange = { expectedRevision: number; selection: FrameworkThemePreferences['selection'] };
export type WorkspaceAppearanceState = { appearance: WorkspaceAppearance | null; problem?: string };

class TemporaryAppearanceError extends Error {
  constructor() {
    super('Appearance is temporarily unavailable.');
  }
}

function appearanceReadFailure(error: unknown, session: AbortSignal, request: AbortSignal): never {
  session.throwIfAborted();
  if (request.aborted || error instanceof TypeError || (error instanceof DOMException && error.name === 'NetworkError')) {
    throw new TemporaryAppearanceError();
  }
  throw error;
}

export async function requestAppearance(signal: AbortSignal, change?: AppearanceChange): Promise<WorkspaceAppearance> {
  if (change && !frameworkSelectionUpdateSchema.allows(change)) throw new Error('Choose a supported workspace appearance.');
  const request = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
  const response = await dashboardFetch('/api/theme-framework/appearance', {
    method: change ? 'PUT' : 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    signal: request,
    ...(change ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change) } : {}),
  }).catch((error: unknown) => appearanceReadFailure(error, signal, request));
  signal.throwIfAborted();
  if (response.status === 401) throw new Error('Sign in again to load the workspace appearance.');
  if (response.status === 403) throw new Error('Your account cannot access this workspace appearance.');
  if (response.status === 409) throw new Error('Your appearance changed. Try again with the current settings.');
  if (response.status >= 500 || response.status === 408 || response.status === 429) throw new TemporaryAppearanceError();
  if (!response.ok) throw new Error('The workspace appearance is unavailable.');
  const value: unknown = await response.json().catch((error: unknown) => {
    if (error instanceof SyntaxError) throw new Error('The server returned an unsupported workspace appearance.');
    return appearanceReadFailure(error, signal, request);
  });
  signal.throwIfAborted();
  if (value && typeof value === 'object') {
    const { mode, revision, document, values } = value as Record<string, unknown>;
    const validRevision = typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0;
    if (mode === 'inherit' && validRevision) return { revision, mode };
    if (mode === 'default' && (validRevision || revision === null)) return { revision, mode };
    if (mode === 'framework' && validRevision) {
      const checked = validateThemeFrameworkDocument(document);
      if (checked.valid && frameworkSettingsMatch(checked.document, values)) return { revision, mode, document: checked.document, values };
    }
  }
  throw new Error('The server returned an unsupported workspace appearance.');
}

export function workspaceAppearanceOptions(accountId: number, session: AbortSignal) {
  return queryOptions({
    queryKey: frameworkAppearanceKey(accountId, session),
    queryFn: async ({ signal }): Promise<WorkspaceAppearanceState> => {
      const request = AbortSignal.any([signal, session]);
      try {
        return { appearance: await requestAppearance(request) };
      } catch (error) {
        request.throwIfAborted();
        if (error instanceof TemporaryAppearanceError) throw error;
        clearFrameworkAssets(session);
        // Replace cached data after a definitive failure so a later outage cannot restore a revoked theme.
        return { appearance: null, problem: error instanceof Error ? error.message : 'The workspace appearance is unavailable.' };
      }
    },
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
}

export function useFrameworkAppearance(accountId: number, active: boolean) {
  const { sessionAbortSignal } = useUserContext();
  const client = useQueryClient();
  const options = workspaceAppearanceOptions(accountId, sessionAbortSignal);
  const { queryKey } = options;
  const current = active && !sessionAbortSignal.aborted;
  const refreshAppearance = () => {
    if (active && !sessionAbortSignal.aborted) void client.invalidateQueries({ queryKey, exact: true });
  };
  const storeAppearance = (appearance: WorkspaceAppearance) => {
    if (!sessionAbortSignal.aborted) client.setQueryData(queryKey, { appearance });
  };
  const change = useMutation({
    mutationFn: (value: AppearanceChange) => requestAppearance(sessionAbortSignal, value),
    meta: { invalidates: false },
    onMutate: () => client.cancelQueries({ queryKey, exact: true }),
    onSuccess: storeAppearance,
    onError: refreshAppearance,
  });
  const edit = useMutation({
    mutationFn: async ({ current, key, value }: { current: WorkspaceTheme; key: string; value: FrameworkSettingValue }): Promise<WorkspaceTheme> => {
      const { id, version } = current.document;
      const values = [...current.values.filter((entry) => entry.key !== key), { key, value }];
      const saved = await frameworkCustomisationRequest({ id, version }, sessionAbortSignal, { expectedRevision: current.revision, values });
      return { mode: 'framework', revision: saved.revision, document: current.document, values: saved.values };
    },
    meta: { invalidates: false },
    onMutate: () => client.cancelQueries({ queryKey, exact: true }),
    onSuccess: storeAppearance,
    onError: refreshAppearance,
  });
  const query = useQuery({
    ...options,
    enabled: current && !change.isPending && !edit.isPending,
  });
  const appearance = current ? (query.data?.appearance ?? undefined) : undefined;
  return {
    appearance,
    loading: current && query.isPending,
    refreshing: current && query.isFetching,
    stale: appearance?.mode === 'framework' && query.error instanceof TemporaryAppearanceError,
    problem: current ? (query.error?.message ?? query.data?.problem) : undefined,
    refresh: refreshAppearance,
    change: change.mutateAsync,
    edit: edit.mutateAsync,
    pending: change.isPending || edit.isPending,
  };
}
