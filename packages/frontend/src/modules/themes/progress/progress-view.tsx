import { portChanges } from '@/desktop/port-changes';
import { resolveTemplate, type ViewAction } from '@runtipi/common/schemas/template-view';
import { appActions, type PartName, type taskStateNames } from '@runtipi/common/schemas/theme/registry';
import { taskIsActive } from '@runtipi/common/schemas/task-labels';
import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ComponentType } from 'react';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import { cancelAppJob } from '@/api-client/sdk.gen';
import { taskStep } from '@/desktop/app-task';
import { verbs } from '@/desktop/desktop-activity-state';
import { useTemplateActions } from '@/modules/widgets/template-actions';
import { TemplateView, type TemplateHost } from '@/modules/widgets/template-view';
import { TranslatableError } from '@/types/error.types';
import { createPictures, type Icons } from '../shell/pictures';
import { useFormat } from '../templates/page-arrangement';
import { useThemeScope } from '../templates/theme-scope';
import './progress.css';

export type ProgressViewProps = { task: TaskRecord; name: string; close: () => void };
type State = (typeof taskStateNames)[number];

export const progressState = (task: TaskRecord): State => {
  if (task.status === 'cancelling' || task.status === 'cancelled') return task.status;
  if (taskIsActive(task)) return 'running';
  return task.status === 'succeeded' ? 'done' : 'failed';
};
export const progressTitle = (task: TaskRecord, name: string) => `${verbs[task.action]} ${name}`;

const words: Partial<Record<TaskRecord['action'], [done: string, noun: string]>> = {
  install: ['was installed', 'installation'],
  update: ['was updated', 'update'],
  uninstall: ['was uninstalled', 'removal'],
  backup: ['was backed up', 'backup'],
  restore: ['was restored', 'restore'],
};
/** How it ended, in the words of the server where it failed. */
export function progressResult(task: TaskRecord, name: string): string | undefined {
  const [done, noun] = words[task.action] ?? ['is done', 'operation'];
  switch (progressState(task)) {
    case 'done':
      return portChanges(task.portChanges, name) ?? `${name} ${done}.`;
    case 'cancelled':
      return `The ${noun} was cancelled.`;
    case 'failed':
      return task.error ?? (task.status === 'unconfirmed' ? `Orbis could not confirm how the ${noun} ended. Check the app.` : `The ${noun} failed.`);
    default:
      return undefined;
  }
}

const part = (name: PartName, children: TemplateNode[] = [], more: Partial<Extract<TemplateNode, { type: 'part' }>> = {}): TemplateNode => ({
  type: 'part',
  name,
  children,
  ...more,
});
const text = (...pieces: (string | { value: string })[]): TemplateNode => ({ type: 'text', text: pieces });
const when = (data: string, children: TemplateNode[], more: { is?: string; not?: boolean } = {}): TemplateNode => ({
  type: 'if',
  data,
  children,
  not: more.not ?? false,
  ...(more.is ? { test: 'is', than: more.is } : { test: 'exists' }),
});
/** For a theme without progress.html. */
export const defaultProgress: readonly TemplateNode[] = [
  { type: 'element', tag: 'img', src: '{task.icon}', alt: [], children: [] },
  when('task.busy', [part('name', [text({ value: 'task.name' })])]),
  when('task.state', [part('name', [text({ value: 'task.name' })])], { is: 'failed' }),
  when('task.step', [part('line', [text({ value: 'task.step' })])]),
  when('task.text', [part('line', [text({ value: 'task.text' })])]),
  when('task.busy', [part('progress', [], { value: 'task.percent' })]),
  part('group', [
    when('task.busy', [part('button', [text('Cancel')], { action: 'cancel-task' })]),
    when('task.openable', [part('button', [text('Open')], { action: 'open-app' })]),
    when('task.state', [part('button', [text('Details')], { action: 'task-details' })], { is: 'failed' }),
    when('task.busy', [part('button', [text('Close')], { action: 'close-window' })], { not: true }),
  ]),
];

/** Draws progress.html inside the window of one operation. */
export function createProgressView({
  nodes = defaultProgress,
  asset = () => undefined,
  icons = {},
}: {
  nodes?: readonly TemplateNode[] | undefined;
  asset?: TemplateHost['asset'];
  icons?: Icons;
} = {}): ComponentType<ProgressViewProps> {
  const picture = createPictures(icons, asset);

  return function ProgressView({ task, name, close }) {
    const { t } = useTranslation();
    const client = useQueryClient();
    const { press: pressHere, question } = useTemplateActions({ 'close-window': close });
    const cancel = useMutation({
      meta: { invalidates: false },
      mutationFn: () => cancelAppJob({ path: { urn: task.appUrn, requestId: task.id }, throwOnError: true }),
      onError: (error) =>
        toast.error(
          error instanceof TranslatableError
            ? t(error.message, error.intlParams)
            : 'It could not be cancelled. Look at the task before you try again.',
          { id: `cancel:${task.id}` },
        ),
      onSettled: () => void client.invalidateQueries({ queryKey: ['tasks'] }),
    });
    const state = progressState(task);
    const ended = state !== 'running' && state !== 'cancelling';
    const cancels = !ended && !task.server && task.cancellable !== undefined;
    const canCancel = cancels && task.cancellable === true && state === 'running' && !cancel.isPending;

    const press = ({ action, target }: ViewAction) => {
      if (action === 'cancel-task') return canCancel ? () => cancel.mutate() : undefined;
      if (action === 'close-window') return ended ? close : undefined;
      const ofApp = (appActions as readonly string[]).includes(action);
      const own = !target && (ofApp ? task.appUrn : action === 'task-details' ? task.id : undefined);
      const run = pressHere({ action, ...((own || target) && { target: own || target }) });
      if (!run || !own || !ended) return run;
      return () => {
        run();
        close();
      };
    };
    const openable =
      state === 'done' && !task.server && task.action !== 'uninstall' && task.action !== 'backup' && Boolean(press({ action: 'open-app-tab' }));
    const percent = ended ? undefined : task.percent;
    const scope = useThemeScope(nodes, {
      values: {
        'task.title': progressTitle(task, name),
        'task.name': name,
        'task.icon': task.appUrn,
        'task.action': task.action,
        'task.state': state,
        'task.busy': !ended,
        'task.openable': openable,
        ...(!ended && { 'task.step': taskStep(task) }),
        ...(percent !== undefined && { 'task.percent': percent }),
        ...(ended && { 'task.text': progressResult(task, name) }),
      },
    });
    const format = useFormat();
    const host: TemplateHost = { asset, picture, press, grey: ({ action }) => action === 'cancel-task' && cancels };
    return (
      <>
        <TemplateView nodes={resolveTemplate(nodes, scope, format)} host={host} />
        {question}
      </>
    );
  };
}
