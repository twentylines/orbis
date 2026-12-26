import { useMutation, useQueryClient } from '@tanstack/react-query';
import { taskIsActive, taskProgressLabel } from '@runtipi/common/schemas/task-labels';
import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { backupApp, getAppComposeDiff, restartApp, startApp, stopApp, updateAllApps, updateApp } from '@/api-client';
import { useAppContext } from '@/context/app-context';
import { useUserContext } from '@/context/user-context';
import { appMutationInvalidation, batchUpdateChanged } from '@/desktop/app-event-cache';
import { isTaskHistory } from '@/desktop/tasks-validators';
import { readJson } from '@/lib/dashboard-json';
import type { KnownApp } from './ask-row';

export type Doable = 'start' | 'stop' | 'restart' | 'update' | 'backup';
type Job = { verb: Doable; apps: KnownApp[] };
export type Doing = {
  stage: 'asking' | 'working' | 'done' | 'failed' | 'unsure';
  label: string;
  detail: string;
  icon: ReactNode;
  /** The word on the button that says yes. */
  yes: string;
};

const wording: Record<Doable, { yes: string; asks?: string; now: (name: string) => string; done: (name: string) => string }> = {
  start: { yes: 'Start', now: (name) => `Starting ${name}`, done: (name) => `${name} is running` },
  stop: {
    yes: 'Stop',
    asks: 'Unavailable until you start it again. Its data stays.',
    now: (name) => `Stopping ${name}`,
    done: (name) => `${name} is stopped`,
  },
  restart: {
    yes: 'Restart',
    asks: 'Briefly unavailable. Its data stays.',
    now: (name) => `Restarting ${name}`,
    done: (name) => `${name} is running again`,
  },
  update: {
    yes: 'Update',
    asks: 'A backup is saved first. It may restart.',
    now: (name) => `Updating ${name}`,
    done: (name) => `${name} is up to date`,
  },
  backup: { yes: 'Back up', asks: 'Saves its data now.', now: (name) => `Backing up ${name}`, done: (name) => `${name} is backed up` },
};
const nameOf = ({ apps }: Job) => (apps.length === 1 ? (apps[0]?.name ?? '') : `${apps.length} apps`);
const every = 1000;
const pause = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    window.setTimeout(resolve, every);
    signal.addEventListener('abort', () => resolve(), { once: true });
  });

class NeedsReview extends Error {}

/** Does one thing to an app and stays with it until Orbis says how it ended. */
export function useAskDoing(onReview: (path: string) => void) {
  const { user } = useAppContext();
  const { sessionAbortSignal } = useUserContext();
  const { t } = useTranslation();
  const client = useQueryClient();
  const [asked, setAsked] = useState<Job>();
  const [phase, setPhase] = useState('');
  const gone = useRef<AbortController>(undefined);
  useEffect(() => () => gone.current?.abort(), []);

  const tasks = async (signal: AbortSignal) => {
    const history = await readJson('/api/tasks', signal, 'Task history is unavailable', 'no-store');
    if (!isTaskHistory(history)) throw new Error('Task history returned an invalid response');
    client.setQueryData(['tasks'], history);
    return history.tasks;
  };
  /** Waits for these tasks. Without an answer for a while it says so instead of claiming a result. */
  const follow = async (find: (all: TaskRecord[]) => TaskRecord[], count: number, signal: AbortSignal) => {
    let silent = 0;
    for (;;) {
      await pause(signal);
      if (signal.aborted) throw new Error('Your session ended.');
      const found = await tasks(signal).then(find, () => null);
      silent = found?.some(taskIsActive) ? 0 : silent + 1;
      const over = found?.filter((task) => !taskIsActive(task)) ?? [];
      if (found && over.length >= count) return found;
      if (silent >= 15) return found?.length ? found : null;
      if (!found?.length) continue;
      const active = found.find(taskIsActive);
      setPhase(
        count > 1
          ? `${over.length} of ${count} done`
          : active?.status === 'queued'
            ? 'Waits for another operation'
            : active
              ? (taskProgressLabel(active) ?? '')
              : '',
      );
    }
  };

  const mutation = useMutation({
    meta: { invalidates: false },
    mutationFn: async ({ verb, apps }: Job): Promise<'done' | 'unsure'> => {
      if (!user.operator || sessionAbortSignal.aborted) throw new Error('Your session ended. Sign in again.');
      setPhase('');
      gone.current?.abort();
      const left = new AbortController();
      gone.current = left;
      const signal = AbortSignal.any([sessionAbortSignal, left.signal]);
      const [app] = apps;
      let result: TaskRecord[] | null;
      if (apps.length > 1) {
        const before = new Set((await tasks(signal)).map(({ id }) => id));
        const { data } = await updateAllApps({ signal, throwOnError: true });
        const skipped = data?.skipped ?? [];
        const count = apps.length - skipped.length;
        if (count <= 0) throw new Error(skipped.join(' '));
        const urns = new Set(apps.map(({ urn }) => urn));
        result = await follow(
          (all) => all.filter((task) => !before.has(task.id) && task.action === 'update' && urns.has(task.appUrn)),
          count,
          signal,
        );
        if (skipped.length) throw new Error(skipped.join(' '));
        if (result && result.length < count) throw new Error(`${count - result.length} of ${count} apps were busy and not updated. Try again later.`);
      } else {
        if (!app) throw new Error('This app is no longer there.');
        const options = { path: { urn: app.urn }, signal, throwOnError: true as const };
        if (verb === 'update') {
          const { data: diff } = await getAppComposeDiff(options);
          if (diff.accessReview) throw new NeedsReview(app.path);
        }
        const { data } =
          verb === 'start'
            ? await startApp(options)
            : verb === 'stop'
              ? await stopApp(options)
              : verb === 'restart'
                ? await restartApp(options)
                : verb === 'backup'
                  ? await backupApp(options)
                  : await updateApp({ ...options, body: { performBackup: true } });
        result = await follow((all) => all.filter(({ id }) => id === data.requestId), 1, signal);
      }
      if (!result || result.some(({ status }) => status === 'unconfirmed' || status === 'interrupted')) return 'unsure';
      const wrong = result.filter(({ status }) => status !== 'succeeded');
      if (wrong.length)
        throw new Error(
          wrong
            .map(({ status, error, displayName }) =>
              status === 'cancelled' ? 'It was cancelled.' : (error ?? `${displayName ?? 'It'} did not work.`),
            )
            .join(' '),
        );
      return 'done';
    },
    onError: (error) => {
      if (error instanceof NeedsReview) onReview(`${error.message}/update`);
    },
    onSettled: (_data, _error, { apps }) => {
      const [app] = apps;
      const changed = apps.length > 1 || !app ? batchUpdateChanged : appMutationInvalidation(app.urn, true);
      return client.invalidateQueries({ predicate: ({ queryKey }) => changed(queryKey) });
    },
  });
  const { variables, reset, mutate } = mutation;

  const doing = ((): Doing | undefined => {
    const job = asked ?? variables;
    if (!job || (!asked && mutation.isIdle)) return;
    const { yes, asks = '', now, done } = wording[job.verb];
    const icon = job.apps.length === 1 ? job.apps[0]?.icon : undefined;
    const name = nameOf(job);
    if (asked) {
      const versions = job.apps[0]?.versions;
      const detail = job.apps.length > 1 ? 'Each gets a backup first. Apps may restart.' : asks;
      return {
        stage: 'asking',
        label: `${yes} ${name}?`,
        detail:
          job.verb === 'update' && job.apps.length === 1 && versions?.from && versions.to ? `${versions.from} to ${versions.to}. ${detail}` : detail,
        icon,
        yes,
      };
    }
    if (mutation.isPending) return { stage: 'working', label: now(name), detail: phase || 'Orbis does this itself', icon, yes };
    if (mutation.isError) {
      const { message } = mutation.error;
      const said = 'intlParams' in mutation.error ? t(message, mutation.error.intlParams as Record<string, string>) : message;
      return { stage: 'failed', label: `${yes} ${name} did not work`, detail: said, icon, yes };
    }
    if (mutation.data === 'unsure')
      return { stage: 'unsure', label: 'Orbis cannot tell how this ended', detail: `Look at ${name} before you try again.`, icon, yes };
    return {
      stage: 'done',
      label: job.apps.length > 1 ? `${name} are up to date` : done(name),
      detail: job.verb === 'backup' ? 'Saved on this server' : 'Finished',
      icon,
      yes,
    };
  })();

  return {
    doing,
    /** Asks first where Orbis asks today, and starts the rest at once. */
    begin: (job: Job) => {
      reset();
      if (wording[job.verb].asks) setAsked(job);
      else mutate(job);
    },
    confirm: () => {
      if (!asked) return;
      setAsked(undefined);
      mutate(asked);
    },
    clear: () => {
      setAsked(undefined);
      if (!mutation.isPending) reset();
    },
  };
}
