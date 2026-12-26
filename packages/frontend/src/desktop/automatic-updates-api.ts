import { jsonInit } from '@/lib/dashboard-json';
import { holds } from '@/lib/holds';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { queryOptions, type MutationFunctionContext } from '@tanstack/react-query';

export type AutomaticUpdateSettings = {
  orbis: { enabled: boolean; mode: 'idle' | 'scheduled' };
  apps?: { enabled: boolean };
  schedule: { time: string; timezone: string };
};
export type UpdateAttempt = { state: string; message?: string; at: number; targetVersion?: number };
export type AutomaticUpdateServerTime = { now: number; timezone: string };
export type IndependentUpdateSchedule = { time: string; timezone: string };
const isTimezone = (timeZone: unknown) => {
  if (typeof timeZone !== 'string' || !timeZone || timeZone.length > 100) return false;
  try {
    return Boolean(new Intl.DateTimeFormat('en', { timeZone }));
  } catch {
    return false;
  }
};
const isServerTime = (value: unknown) =>
  holds<AutomaticUpdateServerTime>(value, {
    now: (now) => Number.isInteger(now) && (now as number) >= 0 && (now as number) <= 8_640_000_000_000_000,
    timezone: isTimezone,
  });
const isSchedule = (value: unknown) =>
  holds<IndependentUpdateSchedule>(value, {
    time: (time) => typeof time === 'string' && /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(time),
    timezone: isTimezone,
  });
const areCapabilities = (value: unknown) =>
  Array.isArray(value) && value.length <= 16 && value.every((name) => typeof name === 'string' && name.length <= 80);
export type IndependentScheduleOptions = { orbisSchedule?: { time: string }; expectedRevision?: number };
export type AutomaticUpdateStatus = {
  settings: AutomaticUpdateSettings;
  appRules?: Record<string, AppUpdateRule>;
  pauseReason?: string | null;
  lastAttempt?: UpdateAttempt | null;
  available: boolean;
  reason?: string;
  serverTime?: AutomaticUpdateServerTime;
  revision?: number;
  capabilities?: string[];
  orbisSchedule?: IndependentUpdateSchedule;
};
export type AppUpdateRule = { mode: 'disabled' | 'global' | 'custom'; time?: string };
export type AppUpdateSchedule = {
  rule: AppUpdateRule;
  shared: { time: string; timezone: string };
  available: boolean;
  reason?: string;
  lastAttempt?: UpdateAttempt | null;
  serverTime?: AutomaticUpdateServerTime;
};
export type SystemUpdateSchedule = Omit<AppUpdateSchedule, 'rule'> & {
  settings: { enabled: boolean; schedule?: IndependentUpdateSchedule | null };
  revision?: number;
  capabilities?: string[];
  pauseReason?: string | null;
  unsupported?: string | null;
};
export function hasIndependentUpdateSchedules(value: { capabilities?: string[] } | null | undefined) {
  return value?.capabilities?.includes('independent-schedules.v1') === true;
}

export function formatAutomaticUpdateServerTime(value: AutomaticUpdateServerTime, elapsed = 0) {
  if (!isServerTime(value) || !Number.isFinite(elapsed) || elapsed < 0 || value.now + elapsed > 8_640_000_000_000_000) return null;
  return new Intl.DateTimeFormat(undefined, { timeZone: value.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(
    value.now + elapsed,
  );
}

async function automaticRequest<T>(suffix = '', body?: object, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const response = await dashboardFetch(`/api/host-updates/automatic${suffix}`, jsonInit({ method: body && 'PUT', body, signal, timeout: 20_000 }));
  signal?.throwIfAborted();
  const value = await response.json().catch(() => null);
  signal?.throwIfAborted();
  if (!response.ok)
    throw new Error(
      typeof value?.message === 'string'
        ? value.message
        : body === undefined
          ? 'Update preferences could not be read. Try again.'
          : 'The update schedule could not be saved. Try again.',
    );
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Update preferences could not be read. Try again.');
  if (value.serverTime !== undefined && !isServerTime(value.serverTime)) throw new Error('The server time could not be read safely. Try again.');
  if (value.capabilities !== undefined && !areCapabilities(value.capabilities))
    throw new Error('Update schedule capabilities could not be read safely.');
  if (hasIndependentUpdateSchedules(value)) {
    if (
      !Number.isSafeInteger(value.revision) ||
      value.revision < 0 ||
      (suffix === '/system'
        ? value.settings?.schedule !== null && !isSchedule(value.settings?.schedule)
        : suffix === '' && !isSchedule(value.orbisSchedule))
    )
      throw new Error('The independent update schedule could not be read safely.');
  }
  return value as T;
}
const scheduleQuery = { staleTime: 60_000, refetchOnMount: 'always', refetchOnWindowFocus: false, refetchOnReconnect: false, retry: false } as const;
export const readAutomaticUpdateSettings = (signal?: AbortSignal) => automaticRequest<AutomaticUpdateStatus>('', undefined, signal);
export const automaticUpdateSettingsOptions = () =>
  queryOptions({
    queryKey: ['orbis-automatic-updates'],
    queryFn: ({ signal }) => readAutomaticUpdateSettings(signal),
    ...scheduleQuery,
  });
export const appUpdateScheduleOptions = (urn: string) =>
  queryOptions({
    queryKey: ['orbis-app-update-schedule', urn],
    queryFn: ({ signal }) => automaticRequest<AppUpdateSchedule>(`/apps/${encodeURIComponent(urn)}`, undefined, signal),
    ...scheduleQuery,
  });
export const readAppUpdateSchedule = (urn: string) => automaticRequest<AppUpdateSchedule>(`/apps/${encodeURIComponent(urn)}`);
export const saveAutomaticUpdateSettings = (
  settings: AutomaticUpdateSettings,
  options: IndependentScheduleOptions | MutationFunctionContext = {},
  signal?: AbortSignal,
) => {
  const selected = 'client' in options ? {} : options;
  return automaticRequest<AutomaticUpdateStatus>(
    '',
    {
      orbis: settings.orbis,
      ...(settings.apps ? { apps: settings.apps } : {}),
      schedule: { time: settings.schedule.time },
      ...(selected.orbisSchedule ? { orbisSchedule: { time: selected.orbisSchedule.time } } : {}),
      ...(selected.expectedRevision !== undefined ? { expectedRevision: selected.expectedRevision } : {}),
    },
    signal,
  );
};
export const saveAppUpdateSchedule = (urn: string, rule: AppUpdateRule) =>
  automaticRequest<AppUpdateSchedule>(`/apps/${encodeURIComponent(urn)}`, rule);
export const readSystemUpdateSchedule = (signal?: AbortSignal) => automaticRequest<SystemUpdateSchedule>('/system', undefined, signal);
export const systemUpdateScheduleOptions = () =>
  queryOptions({
    queryKey: ['orbis-system-update-schedule'],
    queryFn: ({ signal }) => readSystemUpdateSchedule(signal),
    ...scheduleQuery,
  });
export const saveSystemUpdateSchedule = (
  settings: { enabled: boolean; schedule?: { time: string }; expectedRevision?: number },
  signal?: AbortSignal | MutationFunctionContext,
) =>
  automaticRequest<SystemUpdateSchedule>(
    '/system',
    {
      enabled: settings.enabled,
      ...(settings.schedule ? { schedule: { time: settings.schedule.time } } : {}),
      ...(settings.expectedRevision !== undefined ? { expectedRevision: settings.expectedRevision } : {}),
    },
    signal && 'client' in signal ? undefined : signal,
  );
