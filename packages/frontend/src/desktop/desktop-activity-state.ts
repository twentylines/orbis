import { sentinelUpdateActive, type SentinelUpdateJob } from '@runtipi/common/schemas/sentinel-update-progress';
import { describeSentinelUpdate } from '@/modules/updates/sentinel-update-progress';
import type { TaskRecord } from '@runtipi/common/schemas';
import { coreUpdateTitle, coreWatchIsActive, type CoreUpdateWatch } from './core-update-state';
import { formatOrbisVersion } from './orbis-version';
import { taskProgressLabel } from './task-progress';

export type PackageActivityJob = { id: string; kind?: 'refresh' | 'smart-tools' | 'setup'; state: string; operationCount?: number; message?: string };
export type DesktopActivityItem = {
  id: string;
  kind: 'drives' | 'app' | 'core' | 'packages' | 'time-machine' | 'sentinel';
  title: string;
  detail: string;
  state: string;
  appUrn?: string;
};
export type DesktopActivity = {
  title: string;
  detail: string;
  appUrn?: string;
  kind: DesktopActivityItem['kind'];
  count: number;
  items: DesktopActivityItem[];
  percentage?: number;
};
const verbs: Record<TaskRecord['action'], string> = {
  start: 'Starting',
  stop: 'Stopping',
  install: 'Installing',
  uninstall: 'Uninstalling',
  reset: 'Resetting',
  restart: 'Restarting',
  generate_env: 'Configuring',
  backup: 'Backing up',
  restore: 'Restoring',
  update: 'Updating',
};

export function desktopActivity(
  tasks: readonly TaskRecord[],
  names: ReadonlyMap<string, string>,
  watch: CoreUpdateWatch | null,
  packageJob: PackageActivityJob | null,
  checks: readonly { id: string; target: string; operation: string; applying?: boolean }[] = [],
): DesktopActivity | null {
  const activeTasks = tasks
    .filter((task) => task.status === 'queued' || task.status === 'running')
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id));
  const name = (task: TaskRecord) => task.displayName || names.get(task.appUrn) || task.appUrn.split(':')[0] || 'Application';
  const items: DesktopActivityItem[] = activeTasks.map((task) => ({
    id: task.id,
    kind: 'app',
    title: `${verbs[task.action]} ${name(task)}`,
    detail: taskProgressLabel(task) ?? (task.status === 'queued' ? 'Queued' : 'In progress'),
    state: task.status,
    appUrn: task.appUrn,
  }));
  let summary: Omit<DesktopActivity, 'items'> | null = null;
  const latest = activeTasks[0];
  if (latest) {
    const group = activeTasks.filter((task) => task.action === latest.action);
    const appCount = new Set(group.map((task) => task.appUrn)).size;
    summary = {
      title: verbs[latest.action],
      detail: appCount === 1 ? name(latest) : `${appCount} apps${group.length > appCount ? ` · ${group.length} operations` : ''}`,
      appUrn: appCount === 1 ? latest.appUrn : undefined,
      kind: 'app',
      count: items.length,
    };
  }
  for (const check of checks.filter((check) => check.operation === 'downgrade')) {
    const title = 'Checking';
    const detail = formatOrbisVersion(check.target);
    items.unshift({ id: check.id, kind: 'core', title, detail, state: 'checking' });
    summary = { title, detail, kind: 'core', count: items.length };
  }
  if (packageJob && ['queued', 'running'].includes(packageJob.state)) {
    const count = packageJob.operationCount;
    const refresh = packageJob.kind === 'refresh';
    const tools = packageJob.kind === 'setup' ? 'System update tools' : packageJob.kind === 'smart-tools' ? 'Drive health tools' : null;
    const title = tools
      ? `Installing ${tools.toLowerCase()}`
      : refresh
        ? 'Refreshing package lists'
        : count
          ? `Updating ${count} system package${count === 1 ? '' : 's'}`
          : 'Updating system packages';
    items.unshift({
      id: packageJob.id,
      kind: 'packages',
      title,
      detail: packageJob.message || (packageJob.state === 'queued' ? 'Queued' : 'In progress'),
      state: packageJob.state,
    });
    summary = {
      title: tools ? 'Installing' : refresh ? 'Refreshing' : 'Updating',
      detail: tools ?? (refresh ? 'System package lists' : count ? `${count} system package${count === 1 ? '' : 's'}` : 'System packages'),
      kind: 'packages',
      count: items.length,
    };
  }
  const initialising = checks.find((check) => check.operation === 'update' && check.applying) ?? checks.find((check) => check.operation === 'update');
  if (watch && coreWatchIsActive(watch)) {
    const phase = coreUpdateTitle(watch.phase, watch.operation);
    const title = watch.progressUnavailable ? 'Reconnecting' : phase;
    const message = watch.progressUnavailable ? `Last reported: ${phase}` : watch.message;
    items.unshift({ id: watch.id, kind: 'core', title, detail: `${formatOrbisVersion(watch.targetTag)} · ${message}`, state: watch.phase });
    summary = {
      title: title.replace(/ Orbis$/, ''),
      detail: `Orbis ${formatOrbisVersion(watch.targetTag)}`,
      kind: 'core',
      count: items.length,
    };
  } else if (initialising) {
    const title = 'Initialising update';
    const detail = initialising.applying ? 'Checking the release and update readiness' : 'Checking release compatibility';
    items.unshift({ id: initialising.id, kind: 'core', title, detail, state: 'initialising' });
    summary = { title, detail: `Orbis ${formatOrbisVersion(initialising.target)}`, kind: 'core', count: items.length };
  }
  return summary ? { ...summary, count: items.length, items } : null;
}

export function desktopActivityGroups(
  tasks: readonly TaskRecord[],
  names: ReadonlyMap<string, string>,
  watch: CoreUpdateWatch | null,
  packages: PackageActivityJob | null,
  checks: Parameters<typeof desktopActivity>[4] = [],
  capture?: { id: string; title: string; detail: string; stage: string; percentage?: number } | null,
  sentinel: SentinelUpdateJob[] = [],
  drives: readonly { key: string; title: string; status: string; completed?: number }[] = [],
) {
  const groups: (DesktopActivity & { category: string })[] = [];
  const add = (category: string, activity: DesktopActivity | null) => {
    if (activity) groups.push({ ...activity, category });
  };
  add(
    'orbis',
    desktopActivity(
      [],
      names,
      watch,
      null,
      checks.filter((check) => check.operation === 'update'),
    ),
  );
  add('system', desktopActivity([], names, null, packages));
  add(
    'compatibility',
    desktopActivity(
      [],
      names,
      null,
      null,
      checks.filter((check) => check.operation === 'downgrade'),
    ),
  );
  if (capture)
    add('time-machine', {
      ...capture,
      kind: 'time-machine',
      count: 1,
      items: [{ id: capture.id, kind: 'time-machine', title: 'Time Machine capture', detail: capture.stage, state: 'running' }],
    });
  const sentinelJobs = sentinel.filter(sentinelUpdateActive).sort((a, b) => b.updatedAt - a.updatedAt);
  const latestSentinel = sentinelJobs[0];
  if (latestSentinel) {
    const progress = describeSentinelUpdate(latestSentinel);
    add('sentinel', {
      title: 'Updating Sentinel',
      detail: progress.status,
      kind: 'sentinel',
      count: sentinelJobs.length,
      percentage: sentinelJobs.length === 1 ? progress.percentage : undefined,
      items: sentinelJobs.map((job) => {
        const { status, detail } = describeSentinelUpdate(job);
        return {
          id: job.id,
          kind: 'sentinel',
          title: `Sentinel ${job.version}`,
          detail: detail ? `${status} · ${detail}` : status,
          state: job.phase,
        };
      }),
    });
  }
  const drive = drives[0];
  if (drive)
    add('drives', {
      kind: 'drives',
      title: drives.length === 1 ? drive.title : 'Drive self-tests',
      detail: drives.length === 1 ? drive.status : `${drives.length} drives`,
      percentage: drives.length === 1 ? drive.completed : undefined,
      count: drives.length,
      items: drives.map((item) => ({ id: item.key, kind: 'drives', title: item.title, detail: item.status, state: 'running' })),
    });
  const actions = new Set(tasks.filter((task) => ['queued', 'running'].includes(task.status)).map((task) => task.action));
  for (const action of actions)
    add(
      `app:${action}`,
      desktopActivity(
        tasks.filter((task) => task.action === action),
        names,
        null,
        null,
      ),
    );
  return groups;
}
