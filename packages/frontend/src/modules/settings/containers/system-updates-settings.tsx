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
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { AutosavedSettingSwitch } from '../components/autosaved-setting-switch';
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
  return (
    <section id="setting-system-updates" className="automatic-updates-settings automatic-updates-system" aria-labelledby={`${id}-title`}>
      <header>
        <h2 id={`${id}-title`}>System packages</h2>
      </header>
      {status.isPending ? <output>Reading system update settings…</output> : null}
      {status.isError ? (
        <p role="alert">
          System update settings could not be read.{' '}
          <button part="button" type="button" className="btn btn-outline-primary ms-2" onClick={() => void status.refetch()}>
            Try again
          </button>
        </p>
      ) : null}
      {status.data?.unsupported ? <p>{status.data.unsupported}</p> : null}
      {status.data && systemScheduleOffered(status.data) ? (
        <fieldset className="settings-save-fields" disabled={!independent}>
          <TimeField
            control={time}
            label="System update time"
            id="setting-system-update-time"
            disabled={timeSave.pending || !ready}
            onCommit={commitTime}
          />
          <AutosavedSettingSwitch label="Update system packages automatically" toggle={toggle} />
          {savedTime ? null : <p>Set an update time before enabling automatic system updates.</p>}
          {independent ? null : <p role="note">Update Orbis to configure a separate system update schedule.</p>}
          {status.data.pauseReason && status.data.pauseReason !== status.data.lastAttempt?.message ? <p>{status.data.pauseReason}</p> : null}
          {status.data?.lastAttempt ? <p>Last system check: {status.data.lastAttempt.message ?? status.data.lastAttempt.state}</p> : null}
          {status.data?.available === false ? <p role="alert">{status.data.reason}</p> : null}
          {timeSave.error ? (
            <InlineFeedback>
              {timeSave.error}{' '}
              <button part="button" type="button" className="btn btn-outline-primary" onClick={timeSave.retry}>
                Retry
              </button>
            </InlineFeedback>
          ) : null}
        </fieldset>
      ) : null}
    </section>
  );
}
