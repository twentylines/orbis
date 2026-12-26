import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ContainerTelemetry } from '@runtipi/common/schemas';
import { useContainerTelemetry } from '../containers';
import { useHostUpdateWatch } from '../host-update-watch';
import { useDesktopActivity } from '../use-desktop-activity';
import { useSystemTaskActivity } from '../use-system-task-activity';
import { useIdlePreload } from '@/lib/idle-preload';
import { type BarTask, followBarTasks, nothingFollowed } from './bar-tasks';

const doneTime = 1500;
const unhealthyApps = ({ containers }: ContainerTelemetry) =>
  new Set(containers.flatMap(({ health, appUrn }) => (health === 'unhealthy' && appUrn ? [appUrn] : []))).size;

/** Everything the pill beside the field shows, read from where the task centre reads it too. */
export function useBarTasks() {
  const [settled, setSettled] = useState(false);
  useIdlePreload(
    useCallback(() => setSettled(true), []),
    !settled,
  );
  const { tasks, names, groups } = useDesktopActivity();
  const { records: system } = useSystemTaskActivity(settled);
  const { watch } = useHostUpdateWatch();
  const [followed, setFollowed] = useState(nothingFollowed);
  const next = followBarTasks(followed, { tasks, names, groups, system, download: watch?.download });
  if (next !== followed) setFollowed(next);
  const { running, failed, done } = next;
  useEffect(() => {
    if (!done) return;
    const timer = window.setTimeout(() => setFollowed((state) => (state.done === done ? { ...state, done: null } : state)), doneTime);
    return () => window.clearTimeout(timer);
  }, [done]);
  const dismiss = useCallback((id: string) => setFollowed((state) => ({ ...state, failed: state.failed.filter((one) => one.id !== id) })), []);
  const busy = running.length + failed.length > 0;
  const { data: unhealthy = 0 } = useContainerTelemetry('health', busy, unhealthyApps);
  const rows = useMemo((): BarTask[] => {
    const attention: BarTask[] =
      busy && unhealthy
        ? [
            {
              id: 'attention',
              icon: 'alert',
              tone: 'failed',
              text: unhealthy === 1 ? '1 app needs attention' : `${unhealthy} apps need attention`,
              path: '/monitor?section=usage&health=attention#containers',
            },
          ]
        : [];
    return [...running, ...failed, ...attention];
  }, [running, failed, busy, unhealthy]);
  return { rows, head: rows[0] ?? done, dismiss };
}
