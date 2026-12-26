import { portChanges } from '@/desktop/port-changes';
import { isTaskHistory } from '@/desktop/tasks-validators';
import { readJson } from '@/lib/dashboard-json';
import { appDetailsChanged } from '@/desktop/app-event-cache';
import { useChangedElsewhere } from '@/desktop/changed-elsewhere';
import { useUnsavedWork } from '@/desktop/page-frame';
import { getApp } from '@/api-client';
import { updateAppSettingsMutation } from '@/api-client/@tanstack/react-query.gen';
import { useAppContext } from '@/context/app-context';
import type { AppInfo } from '@/types/app.types';
import type { TranslatableError } from '@/types/error.types';
import { useMutation } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { createPortal } from 'react-dom';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import { type FormValues, InstallForm } from '../../install-form/install-form';
import { AppUpdateSchedule, useAppUpdateSchedule } from './app-update-schedule';
import './app-settings-editor.css';
import { AppSettingsSaveButton } from './app-settings-save-button';

export function AppSettingsEditor({
  info,
  config,
  revision,
  onSaved,
  saveTarget,
}: {
  info: AppInfo;
  config: Record<string, unknown>;
  revision?: string;
  onSaved: () => void;
  saveTarget?: HTMLElement | null;
}) {
  const { t } = useTranslation();
  const { user } = useAppContext();
  const schedule = useAppUpdateSchedule(info.urn, user.operator);
  const formId = useId();
  const [edited, setEdited] = useState(false);
  /** The newest version from another window. An editor in a panel keeps the values it was opened with. */
  const [newer, setNewer] = useState<{ version: number; config: Record<string, unknown> }>();
  const elsewhere = useChangedElsewhere({
    edited: () => edited,
    loaded: { value: config, revision },
    same: (left, right) => JSON.stringify(left) === JSON.stringify(right),
    read: async () => {
      const { app } = (await getApp({ path: { urn: info.urn }, cache: 'no-store', throwOnError: true })).data;
      return { value: app?.config ?? {}, revision: app?.settingsRevision };
    },
    take: (value) => setNewer((last) => ({ version: (last?.version ?? 0) + 1, config: value })),
    failed: (error) => {
      const { message, intlParams } = error as TranslatableError;
      const detail = t(message, intlParams);
      toast.error(schedule.changed ? `Schedule saved. ${detail}` : detail);
    },
  });
  const updateConfig = useMutation({
    meta: { invalidates: appDetailsChanged(info.urn) },
    ...updateAppSettingsMutation(),
    onSuccess: async (saved) => {
      const history =
        saved?.requestId &&
        (await readJson('/api/tasks', AbortSignal.timeout(650), 'Task history is unavailable', 'no-store').catch(() => undefined));
      const task = isTaskHistory(history) && history.tasks.find((item) => item.id === saved.requestId && item.appUrn === info.urn);
      const notice = task && portChanges(task.portChanges, info.name);
      toast.success([t('APP_UPDATE_CONFIG_SUCCESS'), notice].filter(Boolean).join(' '));
      onSaved();
    },
  });
  const pending = updateConfig.isPending || schedule.save.isPending;
  useUnsavedWork((edited || schedule.changed) && !pending);
  const submit = async (values?: FormValues) => {
    if (pending || schedule.invalid || (!values && !schedule.changed)) return;
    if (schedule.changed) {
      try {
        await schedule.save.mutateAsync(schedule.rule);
      } catch {
        // Keep both drafts open. The schedule section displays the request error.
        return;
      }
    }
    if (!values) {
      toast.success('Update schedule saved.');
      onSaved();
      return;
    }
    await saveSettings(values);
  };
  const saveSettings = (values: FormValues) =>
    elsewhere.save(
      () => ({ ...config, ...values }),
      (headers) =>
        updateConfig.mutateAsync({
          headers,
          path: { urn: info.urn },
          body: {
            ...values,
            port: values.port ? Number(values.port) : undefined,
            localSubdomain: values.localSubdomain || undefined,
            maxBackups: values.maxBackups !== undefined && Number.isNaN(values.maxBackups) ? undefined : values.maxBackups,
          },
        }),
    );
  const save = (
    <AppSettingsSaveButton
      formId={formId}
      pending={pending}
      disabled={schedule.invalid || (!edited && !schedule.changed)}
      header={Boolean(saveTarget)}
    />
  );
  return (
    <div className="app-settings-editor">
      <div className="app-settings-fields">
        <InstallForm
          key={newer?.version ?? 0}
          onDirtyChange={setEdited}
          onSubmit={submit}
          onSubmitUnchanged={submit}
          formFields={info.form_fields}
          info={info}
          initialValues={newer?.config ?? config}
          loading={pending}
          formId={formId}
        />
        {user.operator ? <AppUpdateSchedule schedule={schedule} pending={pending} /> : null}
      </div>
      {saveTarget === undefined ? <div className="app-settings-save">{save}</div> : saveTarget ? createPortal(save, saveTarget) : null}
      {elsewhere.question}
    </div>
  );
}
