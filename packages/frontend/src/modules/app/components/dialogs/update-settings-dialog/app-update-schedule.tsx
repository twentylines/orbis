import { useId, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { appUpdateScheduleOptions, saveAppUpdateSchedule, type AppUpdateRule } from '@/desktop/automatic-updates-api';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { TimeField, useTimeField } from '@/components/ui/TimeField/TimeField';
import { useDesktopPreferences } from '@/desktop/preferences';
import { appUpdateModeDraft, appUpdateRuleForSave } from '@/desktop/automatic-update-time';
import './app-update-schedule.css';

export function useAppUpdateSchedule(urn: string, operator: boolean) {
  const client = useQueryClient();
  const options = appUpdateScheduleOptions(urn);
  const status = useQuery({ ...options, enabled: operator });
  const [draft, setDraft] = useState<AppUpdateRule | null>(null);
  const saved = status.data?.rule;
  const rule: AppUpdateRule = draft ?? saved ?? { mode: 'disabled' };
  const changed = operator && draft !== null && (rule.mode !== saved?.mode || (rule.mode === 'custom' && rule.time !== saved?.time));
  const invalid = changed && (!appUpdateRuleForSave(rule) || (!status.data?.available && rule.mode !== 'disabled'));
  const save = useMutation({
    meta: { invalidates: false },
    mutationFn: (value: AppUpdateRule) => saveAppUpdateSchedule(urn, value),
    onSuccess: (value) => {
      client.setQueryData(options.queryKey, value);
      void client.invalidateQueries({ queryKey: ['orbis-automatic-updates'] });
      setDraft(null);
    },
    retry: false,
  });
  const change = (value: AppUpdateRule) => {
    setDraft(value);
    save.reset();
  };
  return { status, rule, save, change, changed, invalid };
}

export function AppUpdateSchedule({ schedule, pending }: { schedule: ReturnType<typeof useAppUpdateSchedule>; pending: boolean }) {
  const id = useId();
  const { preferences, updateAppearance } = useDesktopPreferences();
  const { status, rule, change, save } = schedule;
  const [customTime, setCustomTime] = useState<string | null | undefined>(undefined);
  const time = useTimeField({
    value: customTime === undefined ? (rule.time ?? status.data?.shared.time ?? '03:00') : customTime,
    format: preferences.appearance.timeFormat,
    onFormatChange: (timeFormat) => updateAppearance({ timeFormat }),
    onChange: (next) => {
      setCustomTime(next);
      change({ mode: 'custom', time: next ?? '' });
    },
  });
  const shared = status.data?.shared;
  return (
    <section className="app-update-schedule" aria-labelledby={id}>
      <div className="app-update-schedule-row">
        <div>
          <h3 id={id}>Automatic updates</h3>
          {shared && (
            <p id={`${id}-hint`}>
              {rule.mode === 'disabled'
                ? 'Manual updates only.'
                : `${rule.mode === 'global' ? `Daily at ${shared.time}` : 'Daily'} (${shared.timezone}). Updates may restart this app.`}
            </p>
          )}
        </div>
        {shared && (
          <Select
            value={rule.mode}
            disabled={pending}
            onValueChange={(mode) => {
              if (mode !== 'custom' && mode !== 'disabled' && mode !== 'global') return;
              const next = appUpdateModeDraft(rule, customTime, shared.time, mode);
              setCustomTime(next.remembered);
              change(next.rule);
            }}
          >
            <SelectTrigger id={`${id}-mode`} aria-label="Update schedule" aria-describedby={`${id}-hint`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="disabled">Disabled</SelectItem>
              <SelectItem value="global" disabled={!status.data?.available}>
                Shared schedule
              </SelectItem>
              <SelectItem value="custom" disabled={!status.data?.available}>
                Custom time
              </SelectItem>
            </SelectContent>
          </Select>
        )}
      </div>
      {status.isPending && <output>Reading update schedule…</output>}
      {status.isError && (
        <p role="alert">
          The schedule could not be loaded.{' '}
          <button part="button" type="button" className="btn btn-secondary" onClick={() => void status.refetch()}>
            Retry
          </button>
        </p>
      )}
      {shared && rule.mode === 'custom' && <TimeField control={time} label="Update time" id={`${id}-time`} disabled={pending} />}
      {status.data?.reason && <p>{status.data.reason}</p>}
      {status.data?.lastAttempt?.state === 'deferred' && <p>{status.data.lastAttempt.message}</p>}
      {save.isError && <p role="alert">{save.error.message}</p>}
    </section>
  );
}
