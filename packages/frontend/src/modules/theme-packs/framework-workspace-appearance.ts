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
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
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

export async function requestAppearance(signal: AbortSignal, change?: AppearanceChange): Promise<WorkspaceAppearance> {
  if (change && !frameworkSelectionUpdateSchema.allows(change)) throw new Error('Choose a supported workspace appearance.');
  const response = await dashboardFetch('/api/theme-framework/appearance', {
    method: change ? 'PUT' : 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
    ...(change ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change) } : {}),
  });
  if (response.status === 409) throw new Error('Your appearance changed. Try again with the current settings.');
  if (!response.ok) throw new Error('The workspace appearance is unavailable.');
  const value: unknown = await response.json();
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

export function useFrameworkAppearance(accountId: number, active: boolean) {
  const { sessionAbortSignal } = useUserContext();
  const client = useQueryClient();
  const queryKey = frameworkAppearanceKey(accountId);
  const refreshAppearance = () => {
    if (!sessionAbortSignal.aborted) void client.invalidateQueries({ queryKey, exact: true });
  };
  const change = useMutation({
    mutationFn: (value: AppearanceChange) => requestAppearance(sessionAbortSignal, value),
    meta: { invalidates: false },
    onMutate: () => client.cancelQueries({ queryKey, exact: true }),
    onSuccess: (value) => {
      if (!sessionAbortSignal.aborted) client.setQueryData(queryKey, value);
    },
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
    onSuccess: (value) => {
      if (!sessionAbortSignal.aborted) client.setQueryData(queryKey, value);
    },
    onError: refreshAppearance,
  });
  const query = useQuery({
    queryKey,
    enabled: active && !sessionAbortSignal.aborted && !change.isPending && !edit.isPending,
    queryFn: ({ signal }) => requestAppearance(AbortSignal.any([signal, sessionAbortSignal])),
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  return {
    appearance: active && !sessionAbortSignal.aborted && !query.isError ? query.data : undefined,
    loading: active && !sessionAbortSignal.aborted && query.isPending,
    change: change.mutateAsync,
    edit: edit.mutateAsync,
    pending: change.isPending || edit.isPending,
  };
}
