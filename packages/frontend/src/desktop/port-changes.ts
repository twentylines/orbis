import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import i18n from 'i18next';

type Changes = TaskRecord['portChanges'];
export function portChanges(changes: Changes, name: string, preview = false) {
  return (
    changes
      ?.map((change) =>
        'dns' in change
          ? i18n.t(preview ? 'APP_PORT_DNS_PLAN' : 'APP_PORT_DNS_DONE', { name })
          : i18n.t(preview ? 'APP_PORT_SWITCH_PLAN' : 'APP_PORT_SWITCH_DONE', { name, ...change }),
      )
      .join(' ') || undefined
  );
}

export function lastPortChange(tasks: TaskRecord[] | undefined, urn: string, name: string, port?: number | null, event?: string) {
  for (const task of tasks ?? []) {
    if (task.appUrn !== urn || task.status !== 'succeeded') continue;
    if (task.action === 'uninstall') break;
    if (event)
      return event === `${task.action}_success` && Date.now() - Date.parse(task.finishedAt ?? '') < 30000
        ? portChanges(task.portChanges, name)
        : undefined;
    if (task.portChanges)
      return portChanges(
        task.portChanges.filter((n) => 'dns' in n || n.to === port),
        name,
      );
    if (task.action === 'install') break;
  }
}
