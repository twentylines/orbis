import { IconActivity, IconAlertTriangle } from '@tabler/icons-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { TaskRecord } from '@runtipi/common/schemas';
import { Link } from 'react-router';
import { cancelAppJob } from '@/api-client';
import { AppLogo } from '@/components/app-logo/app-logo';
import { useBar } from './bar-context';
import { BarTile } from './bar-tile';
import { Say } from './bar-words';
import { taskName, verbs } from './desktop-activity-state';
import { finished, type TaskPill } from './task-pill-state';
import { taskIsActive, taskLabels } from './tasks';
import { useDesktopActivity } from './use-desktop-activity';
import type { useTaskAttention } from './use-task-attention';

const outcome = ({ action, status }: TaskRecord) =>
  status === 'succeeded'
    ? finished[action]
    : status === 'cancelled'
      ? `${taskLabels[action].toLowerCase()} stopped`
      : `${taskLabels[action].toLowerCase()} failed`;

function StopTask({ task }: { task: TaskRecord }) {
  const client = useQueryClient();
  const stop = useMutation({
    meta: { invalidates: false },
    mutationKey: ['app-job-cancel', 'current', task.appUrn, task.id],
    mutationFn: () => cancelAppJob({ path: { urn: task.appUrn, requestId: task.id }, throwOnError: true }),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ['tasks'] });
      void client.invalidateQueries({ queryKey: ['app-job', 'current', task.appUrn] });
    },
  });
  const stopping = stop.isPending || task.status === 'cancelling';
  if (!stopping && !task.cancellable) return null;
  return (
    <button type="button" className="bar-action" disabled={stopping} onClick={() => stop.mutate()}>
      {stopping ? 'Stopping' : 'Stop'}
    </button>
  );
}

function BarTask({ task, name }: { task: TaskRecord; name: string }) {
  const active = taskIsActive(task);
  return (
    <span className="bar-task">
      <AppLogo urn={task.appUrn} size={26} alt="" />
      <span className="bar-line">
        <Say words={active ? [{ text: verbs[task.action], quiet: true }, { text: name }] : [{ text: name }, { text: outcome(task), quiet: true }]} />
      </span>
    </span>
  );
}

export function BarTasks({
  attention,
  pill,
  away,
}: {
  attention: ReturnType<typeof useTaskAttention>;
  pill: TaskPill | null;
  /** The dots show the time instead of it. */
  away: boolean;
}) {
  const { setOpen, phone } = useBar();
  const { tasks: records, names, groups } = useDesktopActivity();
  const { tasks, alerts, activeTasks, pendingRequests, attentionState, attentionStatus } = attention;
  const running = records.find(taskIsActive);
  const system = groups.find(({ kind }) => kind !== 'app');
  const goes = pill && (phone || (!running && system?.kind === 'backup')) ? pill.to : '/tasks';
  const recent = running ? [running] : [...records].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, phone ? 1 : 2);
  const count = pendingRequests || alerts || (away && pill?.percentage === undefined ? activeTasks : 0);
  const share = pill?.tone === 'running' && pill.percentage !== undefined ? Math.round(pill.percentage) : undefined;
  return (
    <BarTile
      name="tasks"
      label={`Tasks, ${activeTasks} active operation${activeTasks === 1 ? '' : 's'}${pendingRequests ? `, ${pendingRequests} pending restore request${pendingRequests === 1 ? '' : 's'}` : ''}${alerts ? `, ${alerts} new alert${alerts === 1 ? '' : 's'}` : ''}${attentionStatus ? `, ${attentionStatus}` : ''}`}
      icon={
        attentionState === 'unavailable' || tasks.isError ? (
          <IconAlertTriangle size={22} className="bar-warning" aria-hidden="true" />
        ) : away && share !== undefined ? (
          <span className="bar-away">{share}%</span>
        ) : (
          <IconActivity size={22} aria-hidden="true" />
        )
      }
      badge={
        count ? (
          <span className="desktop-task-badge desktop-task-count" data-alert={alerts > 0 || undefined} aria-hidden="true">
            {count}
          </span>
        ) : null
      }
    >
      {pendingRequests ? (
        <span className="bar-line">
          <Say words={[{ text: String(pendingRequests) }, { text: pendingRequests === 1 ? 'restore request' : 'restore requests', quiet: true }]} />
        </span>
      ) : tasks.isError ? (
        <span className="bar-line">Tasks did not load</span>
      ) : !running && system ? (
        <span className="bar-line">
          <Say words={[{ text: system.title, quiet: true }, { text: system.detail }]} />
        </span>
      ) : recent.length ? (
        recent.map((task) => <BarTask key={task.id} task={task} name={taskName(task, names)} />)
      ) : (
        <span className="bar-line">
          <span>No tasks yet</span>
        </span>
      )}
      {away || share === undefined ? null : (
        <span className="bar-share">
          {share}
          <small>%</small>
        </span>
      )}
      <span className="bar-actions">
        {running ? <StopTask key={running.id} task={running} /> : null}
        {tasks.isError ? (
          <button type="button" className="bar-action" onClick={() => void tasks.refetch({ cancelRefetch: false })}>
            Retry
          </button>
        ) : null}
        <Link to={goes} className="bar-action" onClick={() => setOpen(null)}>
          {goes === '/tasks' ? 'View all' : 'Open'}
        </Link>
      </span>
    </BarTile>
  );
}
