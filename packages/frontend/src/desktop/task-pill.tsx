import { Suspense, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createLazy } from '@/lib/lazy-component';
import { useIdlePreload } from '@/lib/idle-preload';
import { taskName } from './desktop-activity-state';
import { finishedBackupPill, finishedTaskPill, runningTaskPill, type TaskPill } from './task-pill-state';
import { useDesktopActivity } from './use-desktop-activity';
import './task-pill.css';

const resultTime = 2400;
const shortestVisit = 900;

const animatedTaskPillFace = createLazy(
  () => import('./task-pill-motion'),
  (module) => module.AnimatedTaskPillFace,
);
const AnimatedTaskPillFace = animatedTaskPillFace.Component;

export function useTaskPill() {
  const { tasks, names, groups, backup } = useDesktopActivity();
  const running = runningTaskPill(groups);
  const [pill, setPill] = useState<TaskPill | null>(null);
  const followed = useRef(new Map<string, string>());
  const openedAt = useRef(0);
  for (const task of tasks) if (task.status === 'queued' || task.status === 'running') followed.current.set(task.id, taskName(task, names));
  const saving = useRef<string>(undefined);
  if (backup?.status === 'running') saving.current = backup.id;
  const applications = groups.some((group) => group.kind === 'app');
  const records = useRef({ tasks, backup });
  records.current = { tasks, backup };
  const label = running?.label;
  const name = running?.name;
  const percentage = running?.percentage;
  const to = running?.to ?? '';
  const visible = useRef(false);
  visible.current = pill !== null;
  useEffect(() => {
    if (label) {
      if (!applications) followed.current.clear();
      if (!visible.current) openedAt.current = performance.now();
      setPill({ label, name, percentage, tone: 'running', to });
      return;
    }
    if (!visible.current) return;
    const result = finishedTaskPill(records.current.tasks, followed.current) ?? finishedBackupPill(records.current.backup, saving.current);
    followed.current.clear();
    saving.current = undefined;
    if (result) setPill(result);
    const timer = window.setTimeout(() => setPill(null), result ? resultTime : Math.max(0, openedAt.current + shortestVisit - performance.now()));
    return () => window.clearTimeout(timer);
  }, [label, name, percentage, to, applications]);
  return pill;
}

export function TaskPillFace({ pill, children }: { pill: TaskPill | null; children: ReactNode }) {
  const LoadedFace = useSyncExternalStore(
    animatedTaskPillFace.subscribe,
    () => animatedTaskPillFace.getLoaded(),
    () => null,
  );
  useIdlePreload(animatedTaskPillFace.preload, !LoadedFace);
  const [engaged, setEngaged] = useState(false);
  if (!engaged && pill !== null) setEngaged(true);
  if (LoadedFace) return <LoadedFace pill={pill}>{children}</LoadedFace>;
  if (!engaged && pill === null) {
    return (
      <span className="desktop-task-symbol">
        <span>{children}</span>
      </span>
    );
  }
  return (
    <Suspense
      fallback={
        <span className="desktop-task-symbol">
          <span>{children}</span>
        </span>
      }
    >
      <AnimatedTaskPillFace pill={pill}>{children}</AnimatedTaskPillFace>
    </Suspense>
  );
}
