import { useErrorToast } from '@/lib/hooks/use-error-toast';
import { MemoryLaneSettings } from '@/modules/memory-lane/memory-lane-settings';
import { getInstalledAppsQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { updateUserSettings } from '@/api-client/sdk.gen';
import { useAppContext } from '@/context/app-context';
import { useUserContext } from '@/context/user-context';
import type { TranslatableError } from '@/types/error.types';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense } from 'react';
import { type SettingsFormValues, UserSettingsForm } from '../components/user-settings-form/user-settings-form';
import { ServerName } from '../components/server-name/server-name';
import { SettingCard, SettingRow } from '../components/setting-rows/setting-rows';
import { SettingsFile } from '../components/settings-file/settings-file';
import { UpdateSchedules } from './automatic-updates-settings';
import { followNetworkChange, isNetworkField, originAfter } from '../helpers/network-change';
import { useGeneralSettingToggles } from '../hooks/use-general-setting-toggles';

const RestoreFromFile = lazy(() => import('@/modules/system-backups/restore-from-file').then((module) => ({ default: module.RestoreFromFile })));
const HostTransferPanel = lazy(() => import('@/modules/host-transfer/host-transfer-panel').then((module) => ({ default: module.HostTransferPanel })));

type Props = {
  initialValues?: SettingsFormValues;
  section?: 'general' | 'network' | 'updates' | 'backups';
};

export const UserSettingsContainer = ({ initialValues, section = 'general' }: Props) => {
  const showError = useErrorToast();
  const queryClient = useQueryClient();
  const { refreshAppContext, user, userSettings } = useAppContext();
  const { refreshUserContext, sessionAbortSignal } = useUserContext();
  const toggles = useGeneralSettingToggles(section === 'general' || section === 'network');
  const updateSettings = useMutation({
    meta: { invalidates: false },
    scope: { id: 'general-settings' },
    networkMode: 'always',
    retry: false,
    mutationFn: async ({ body, signal }: { body: SettingsFormValues; signal: AbortSignal }) => {
      signal.throwIfAborted();
      const { networkChange, tailnetAddress } = (await updateUserSettings({ body, signal, throwOnError: true })).data;
      signal.throwIfAborted();
      if (!networkChange) return;
      const next = await followNetworkChange({
        id: networkChange,
        tailnetAddress,
        moved: (address) => originAfter(window.location, userSettings, { ...userSettings, ...body }, address),
        signal,
      });
      signal.throwIfAborted();
      if (!next) return;
      const { pathname, search, hash } = window.location;
      window.location.assign(next + pathname + search + hash);
    },
    onError: (e: TranslatableError, { body, signal }) => {
      if (!signal.aborted && !Object.keys(body).every(isNetworkField)) showError(e);
    },
    onSuccess: (_, { body, signal }) => {
      if (signal.aborted) return;
      refreshAppContext();
      refreshUserContext();
      if (body.localDomain) void queryClient.invalidateQueries({ queryKey: getInstalledAppsQueryKey() });
    },
  });

  const onSubmit = (body: SettingsFormValues) => updateSettings.mutateAsync({ body, signal: sessionAbortSignal });

  if (user?.operator !== true)
    return section === 'network' ? null : (
      <div className="setting-cards">
        <SettingCard title="Server">
          <ServerName />
        </SettingCard>
        <SettingCard title="Import and export">
          <SettingsFile />
        </SettingCard>
        <p className="settings-permission">Server settings are managed by an operator.</p>
      </div>
    );
  if (section === 'updates')
    return (
      <div className="setting-cards">
        <UpdateSchedules />
      </div>
    );
  if (section === 'backups')
    return (
      <MemoryLaneSettings
        bring={
          <SettingCard title="Import and export" tab="Transfer">
            <SettingsFile />
            <Suspense fallback={null}>
              <HostTransferPanel />
              <SettingRow id="setting-restore-file" label="Backup file" detail="Restore from a file">
                <RestoreFromFile />
              </SettingRow>
            </Suspense>
          </SettingCard>
        }
      />
    );
  return (
    <UserSettingsForm key={user.id} page={section} initialValues={initialValues} onSubmit={onSubmit} signal={sessionAbortSignal} toggles={toggles} />
  );
};
