import { useEffect, useId, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { TimeField } from '@/components/ui/TimeField/TimeField';
import { useWindowVisible } from '@/desktop/window-visibility';
import {
  automaticUpdateSettingsOptions,
  formatAutomaticUpdateServerTime,
  saveAutomaticUpdateSettings,
  readAutomaticUpdateSettings,
  hasIndependentUpdateSchedules,
} from '@/desktop/automatic-updates-api';
import { SystemUpdatesSettings } from './system-updates-settings';
import { useGeneralSettingToggle } from '../hooks/use-general-setting-toggles';
import { AutomaticAppUpdateSwitch } from './app-update-policy';
import { useScheduleSave } from '../hooks/use-schedule-save';
import { SettingCard, SettingChoiceRow, SettingProblem, SettingRow, SettingToggleRow } from '../components/setting-rows/setting-rows';
import { ReleaseChannelSettings } from './release-channel-settings';
import { automaticSettingsScope, useAutomaticUpdateToggle } from '../hooks/use-update-setting-toggles';
import { automaticSchedulePlan } from '../helpers/update-schedule-draft';

const moments = [
  { value: 'idle', label: 'When idle' },
  { value: 'scheduled', label: 'At a set time' },
] as const;

function UpdateBackupSwitch({ of }: { of: 'orbis' | 'app' }) {
  const id = `${of}-update-backups` as const;
  const toggle = useGeneralSettingToggle(id, useWindowVisible());
  return (
    <SettingToggleRow
      id={`setting-${id}`}
      label="Back up before updating"
      detail={of === 'app' ? 'Memory Lane keeps each app as it was' : 'Memory Lane saves your apps and settings first'}
      toggle={toggle}
    />
  );
}

export function AutomaticUpdatesSettings({ mode = 'all' }: { mode?: 'all' | 'apps' }) {
  const id = useId();
  const visible = useWindowVisible();
  const client = useQueryClient();
  const options = automaticUpdateSettingsOptions();
  const status = useQuery({ ...options, enabled: visible });
  const serverTime = status.data?.serverTime;
  const clock = useMemo(() => (serverTime ? { value: serverTime, receivedAt: performance.now() } : null), [serverTime]);
  const [, refreshClock] = useState(0);
  useEffect(() => {
    if (!visible || !clock) return;
    const timer = setInterval(() => refreshClock((value) => value + 1), 60_000);
    return () => clearInterval(timer);
  }, [visible, clock]);
  const currentServerTime = clock ? formatAutomaticUpdateServerTime(clock.value, Math.max(0, performance.now() - clock.receivedAt)) : null;
  const orbis = useAutomaticUpdateToggle('orbis', status.data, visible && mode === 'all');
  const independent = hasIndependentUpdateSchedules(status.data);
  const savedTime = (mode === 'apps' ? status.data?.settings.schedule.time : status.data?.orbisSchedule?.time) ?? null;
  const ready = Boolean(status.data?.available && independent);
  const { time, timeSave, modeSave, requestedMode, changeMode, commitTime } = useScheduleSave({
    scope: automaticSettingsScope,
    savedTime,
    ready,
    read: readAutomaticUpdateSettings,
    submit: (latest, edit, signal) => {
      const { settings, options } = automaticSchedulePlan(mode, latest, edit);
      return saveAutomaticUpdateSettings(settings, options, signal);
    },
    onSaved: (result, edit) => {
      client.setQueryData(options.queryKey, result);
      void client.invalidateQueries({ queryKey: ['orbis-system-update-schedule'] });
      if (mode === 'apps' && edit.time !== undefined) void client.invalidateQueries({ queryKey: ['orbis-app-update-schedule'] });
    },
  });
  const selectedMode = requestedMode ?? status.data?.settings.orbis.mode;
  const { data } = status;
  const last = data?.pauseReason ?? (data?.lastAttempt ? `Last check: ${data.lastAttempt.message ?? data.lastAttempt.state}` : undefined);
  return (
    <SettingCard id={mode === 'apps' ? 'setting-app-updates' : 'setting-orbis-updates'} title={mode === 'apps' ? 'Apps' : 'Orbis'}>
      {mode === 'all' ? <ReleaseChannelSettings /> : null}
      {status.isPending ? <output className="setting-quiet">Reading automatic updates…</output> : null}
      {status.isError ? <SettingProblem onRetry={() => void status.refetch()}>Automatic update settings could not be read.</SettingProblem> : null}
      {data ? (
        <fieldset className="setting-rows" disabled={!independent}>
          {mode === 'all' ? <SettingToggleRow id="setting-update-orbis" label="Update automatically" detail={last} toggle={orbis} /> : null}
          {mode === 'apps' ? <AutomaticAppUpdateSwitch /> : null}
          <UpdateBackupSwitch of={mode === 'apps' ? 'app' : 'orbis'} />
          {mode === 'all' ? (
            <SettingChoiceRow
              label="When"
              value={selectedMode}
              options={moments}
              disabled={!orbis.checked || !ready}
              busy={modeSave.pending}
              onChange={changeMode}
            />
          ) : null}
          <div hidden={mode === 'all' && selectedMode !== 'scheduled'}>
            <SettingRow
              label="Time"
              labelId={`${id}-time`}
              detail={currentServerTime ? `It is ${currentServerTime} on this server (${serverTime?.timezone})` : 'Server time is unavailable'}
              field
            >
              <TimeField
                bare
                control={time}
                label={mode === 'apps' ? 'App update time' : 'Orbis update time'}
                id={mode === 'apps' ? 'setting-app-update-time' : 'setting-update-time'}
                disabled={timeSave.pending || !ready}
                describedBy={`${id}-time-detail`}
                onCommit={commitTime}
              />
            </SettingRow>
          </div>
          {independent ? null : (
            <p className="setting-quiet" role="note">
              Update Orbis to set separate times.
            </p>
          )}
          {data.available === false ? <SettingProblem>{data.reason ?? 'Automatic updates are unavailable.'}</SettingProblem> : null}
          {[modeSave, timeSave].map((result, index) =>
            result.error ? (
              <SettingProblem key={index === 0 ? 'mode' : 'time'} onRetry={result.retry}>
                {result.error}
              </SettingProblem>
            ) : null,
          )}
        </fieldset>
      ) : null}
    </SettingCard>
  );
}

export function UpdateSchedules() {
  return (
    <>
      <AutomaticUpdatesSettings />
      <AutomaticUpdatesSettings mode="apps" />
      <SystemUpdatesSettings />
    </>
  );
}
