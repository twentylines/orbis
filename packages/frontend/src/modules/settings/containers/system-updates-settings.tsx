import { useId } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useWindowVisible } from '@/desktop/window-visibility';
import {
  saveSystemUpdateSchedule,
  readSystemUpdateSchedule,
  systemUpdateScheduleOptions,
  hasIndependentUpdateSchedules,
} from '@/desktop/automatic-updates-api';
import { TimeField } from '@/components/ui/TimeField/TimeField';
import { useScheduleSave } from '../hooks/use-schedule-save';
import { SettingCard, SettingProblem, SettingRow, SettingToggleRow } from '../components/setting-rows/setting-rows';
import { systemScheduleOffered, systemSettingsScope, useSystemUpdateToggle } from '../hooks/use-update-setting-toggles';

export function SystemUpdatesSettings() {
  const id = useId();
  const visible = useWindowVisible();
  const client = useQueryClient();
  const options = systemUpdateScheduleOptions();
  const status = useQuery({ ...options, enabled: visible });
  const toggle = useSystemUpdateToggle(status.data, visible);
  const independent = hasIndependentUpdateSchedules(status.data);
  const savedTime = status.data?.settings.schedule?.time ?? null;
  const ready = Boolean(status.data?.available && independent);
  const { time, timeSave, commitTime } = useScheduleSave({
    scope: systemSettingsScope,
    savedTime,
    ready,
    read: readSystemUpdateSchedule,
    submit: (latest, edit, signal) => {
      if (!hasIndependentUpdateSchedules(latest) || !edit.time) throw new Error('Update Orbis to configure a system update schedule.');
      return saveSystemUpdateSchedule({ enabled: latest.settings.enabled, schedule: { time: edit.time }, expectedRevision: latest.revision }, signal);
    },
    onSaved: (value) => {
      client.setQueryData(options.queryKey, value);
      void client.invalidateQueries({ queryKey: ['orbis-automatic-updates'] });
    },
  });
  const { data } = status;
  const last = data?.pauseReason ?? (data?.lastAttempt ? `Last check: ${data.lastAttempt.message ?? data.lastAttempt.state}` : undefined);
  return (
    <SettingCard id="setting-system-updates" title="System packages">
      {status.isPending ? <output className="setting-quiet">Reading system updates…</output> : null}
      {status.isError ? <SettingProblem onRetry={() => void status.refetch()}>System update settings could not be read.</SettingProblem> : null}
      {data?.unsupported ? <p className="setting-quiet">{data.unsupported}</p> : null}
      {data && systemScheduleOffered(data) ? (
        <fieldset className="setting-rows" disabled={!independent}>
          <SettingToggleRow
            id="setting-update-system"
            label="Update automatically"
            detail={savedTime ? last : 'Needs a time first'}
            toggle={toggle}
          />
          <SettingRow label="Time" labelId={`${id}-time`} field>
            <TimeField
              bare
              control={time}
              label="System update time"
              id="setting-system-update-time"
              disabled={timeSave.pending || !ready}
              onCommit={commitTime}
            />
          </SettingRow>
          {independent ? null : (
            <p className="setting-quiet" role="note">
              Update Orbis to set a separate time.
            </p>
          )}
          {data.available === false ? <SettingProblem>{data.reason ?? 'System updates are unavailable.'}</SettingProblem> : null}
          {timeSave.error ? <SettingProblem onRetry={timeSave.retry}>{timeSave.error}</SettingProblem> : null}
        </fieldset>
      ) : null}
    </SettingCard>
  );
}
