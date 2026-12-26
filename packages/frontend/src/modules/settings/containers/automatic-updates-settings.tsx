import { useEffect, useId, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { TimeField } from '@/components/ui/TimeField/TimeField';
import { useWindowVisible } from '@/desktop/window-visibility';
import {
  automaticUpdateSettingsOptions,
  formatAutomaticUpdateServerTime,
  saveAutomaticUpdateSettings,
  readAutomaticUpdateSettings,
  hasIndependentUpdateSchedules,
} from '@/desktop/automatic-updates-api';
import './automatic-updates-settings.css';
import { SystemUpdatesSettings } from './system-updates-settings';
import { useGeneralSettingToggle } from '../hooks/use-general-setting-toggles';
import { AutomaticAppUpdateSwitch } from './app-update-policy';
import { useScheduleSave } from '../hooks/use-schedule-save';
import { AutosavedSettingSwitch } from '../components/autosaved-setting-switch';
import { automaticSettingsScope, useAutomaticUpdateToggle } from '../hooks/use-update-setting-toggles';
import { automaticSchedulePlan } from '../helpers/update-schedule-draft';

function AppUpdateBackupSwitch() {
  const toggle = useGeneralSettingToggle('app-update-backups', useWindowVisible());
  return <AutosavedSettingSwitch id="setting-app-update-backups" label="Back up apps before updating" toggle={toggle} />;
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
  return (
    <section
      id={mode === 'all' ? 'setting-orbis-updates' : 'setting-app-updates'}
      className="automatic-updates-settings"
      aria-labelledby={`${id}-title`}
    >
      <header>
        <h2 id={`${id}-title`}>{mode === 'apps' ? 'App updates' : 'Orbis updates'}</h2>
      </header>
      {mode === 'apps' ? <AppUpdateBackupSwitch /> : null}
      {status.isPending ? <output>Reading automatic update settings…</output> : null}
      {status.isError ? (
        <p role="alert">
          Automatic update settings could not be read.{' '}
          <button part="button" type="button" className="btn btn-outline-primary ms-2" onClick={() => void status.refetch()}>
            Try again
          </button>
        </p>
      ) : null}
      {status.data ? (
        <fieldset className="settings-save-fields" disabled={!independent}>
          {mode === 'all' ? (
            <>
              <AutosavedSettingSwitch label="Update Orbis automatically" toggle={orbis} />
              <fieldset disabled={!orbis.checked || !ready} className="automatic-updates-modes">
                <legend>When to update Orbis</legend>
                {(['idle', 'scheduled'] as const).map((choice) => (
                  <label key={choice} part="form.row">
                    <input part="radio" type="radio" name={`${id}-mode`} checked={selectedMode === choice} onChange={() => changeMode(choice)} />
                    <span>{choice === 'idle' ? 'When Orbis is idle' : 'After the daily update time'}</span>
                  </label>
                ))}
              </fieldset>
              {status.data?.pauseReason ? <p>{status.data.pauseReason}</p> : null}
              {status.data?.lastAttempt ? <p>Last Orbis check: {status.data.lastAttempt.message ?? status.data.lastAttempt.state}</p> : null}
            </>
          ) : null}
          {mode === 'apps' ? <AutomaticAppUpdateSwitch /> : null}
          <TimeField
            control={time}
            label={mode === 'apps' ? 'App update time' : 'Orbis update time'}
            id={mode === 'apps' ? 'setting-app-update-time' : 'setting-update-time'}
            disabled={timeSave.pending || !ready}
            describedBy={`${id}-server-time`}
            onCommit={commitTime}
          />
          <p id={`${id}-server-time`} className="automatic-updates-server-time">
            {currentServerTime ? (
              <>
                Server time: <time>{currentServerTime}</time> · {serverTime?.timezone}
              </>
            ) : (
              'Server time is unavailable.'
            )}
          </p>
          {independent ? null : <p role="note">Update Orbis to configure separate update schedules.</p>}
          {status.data?.available === false ? <p role="alert">{status.data.reason ?? 'Automatic updates are unavailable.'}</p> : null}
          {[modeSave, timeSave].map((result, index) =>
            result.error ? (
              <InlineFeedback key={index === 0 ? 'mode' : 'time'}>
                {result.error}{' '}
                <button part="button" type="button" className="btn btn-outline-primary" onClick={result.retry}>
                  Retry
                </button>
              </InlineFeedback>
            ) : null,
          )}
        </fieldset>
      ) : null}
    </section>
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
