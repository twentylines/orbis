import { useErrorToast } from '@/lib/hooks/use-error-toast';
import { getInstalledAppsQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { updateUserSettings } from '@/api-client/sdk.gen';
import { useAppContext } from '@/context/app-context';
import { useUserContext } from '@/context/user-context';
import type { TranslatableError } from '@/types/error.types';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { lazy, useState } from 'react';
import { type SettingsFormValues, UserSettingsForm } from '../components/user-settings-form/user-settings-form';
import { UpdateSchedules } from './automatic-updates-settings';
import { ReleaseChannelSettings } from './release-channel-settings';
import { followNetworkChange, isNetworkField, originAfter } from '../helpers/network-change';
import { useGeneralSettingToggles } from '../hooks/use-general-setting-toggles';

const SettingsBundleSettings = lazy(() =>
  import('@/modules/system-backups/settings-bundle-settings').then((module) => ({ default: module.SettingsBundleSettings })),
);
const SystemBackupsSettings = lazy(() =>
  import('@/modules/system-backups/system-backups-settings').then((module) => ({ default: module.SystemBackupsSettings })),
);
const HostTransferPanel = lazy(() => import('@/modules/host-transfer/host-transfer-panel').then((module) => ({ default: module.HostTransferPanel })));

type Props = {
  initialValues?: SettingsFormValues;
  section?: 'general' | 'updates' | 'backups';
};

export const UserSettingsContainer = ({ initialValues, section = 'general' }: Props) => {
  const showError = useErrorToast();
  const queryClient = useQueryClient();
  const { refreshAppContext, user, userSettings } = useAppContext();
  const { refreshUserContext, sessionAbortSignal } = useUserContext();
  const toggles = useGeneralSettingToggles(section === 'general');
  const [unreadable, setUnreadable] = useState<string | null>(null);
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
        onUnreadable: setUnreadable,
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

  if (user?.operator !== true) return <p className="settings-permission">Server settings are managed by an operator.</p>;
  if (section === 'updates')
    return (
      <div className="settings-update-groups">
        <div id="setting-release-channel">
          <ReleaseChannelSettings />
        </div>
        <UpdateSchedules />
      </div>
    );
  if (section === 'backups')
    return (
      <div id="setting-server-backups" className="settings-backup-groups">
        <SettingsBundleSettings />
        <SystemBackupsSettings downloadsOnly />
        <div id="setting-server-transfer">
          <HostTransferPanel contained />
        </div>
      </div>
    );
  return (
    <div className="settings-general-form">
      <UserSettingsForm
        key={user.id}
        initialValues={initialValues}
        onSubmit={onSubmit}
        signal={sessionAbortSignal}
        toggles={toggles}
        unreadable={unreadable}
      />
    </div>
  );
};
