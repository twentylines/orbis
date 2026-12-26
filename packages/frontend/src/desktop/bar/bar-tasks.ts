import type { TaskRecord } from '@runtipi/common/schemas';
import type { DesktopActivity, DesktopActivityItem } from '../desktop-activity-state';
import { taskName } from '../desktop-activity-state';
import type { DownloadProgress } from '../download-progress';
import type { SystemActivityRecord } from '../system-task-activity';
import { taskResult } from '../task-pill-state';

export type BarTask = {
  id: string;
  /** The app whose picture stands for it. */
  urn?: string;
  icon: 'app' | 'orbis' | 'packages' | 'drives' | 'backup' | 'data' | 'alert';
  text: string;
  tone: 'running' | 'done' | 'failed';
  /** Between 0 and 1. Missing as long as nobody knows how much is left. */
  value?: number;
  path: string;
};

const shareOf = (done: number | null | undefined, all: number | null | undefined) =>
  typeof done === 'number' && typeof all === 'number' && all > 0 ? Math.min(1, Math.max(0, done / all)) : undefined;
export const percentOf = (value: number | undefined) => (value === undefined ? undefined : `${Math.floor(value * 100)}%`);

const kinds: Record<DesktopActivityItem['kind'], BarTask['icon']> = { app: 'app', core: 'orbis', packages: 'packages', drives: 'drives' };
const paths: Record<DesktopActivityItem['kind'], string> = {
  app: '/tasks',
  core: '/updates',
  packages: '/updates',
  drives: '/monitor?section=devices',
};
const phases: Partial<Record<string, string>> = {
  pulling_images: 'Downloading',
  backing_up: 'Backing up',
  archiving: 'Backing up',
  saving: 'Backing up',
};
const taskPath = (id: string) => `/tasks?task=${encodeURIComponent(id)}`;

type Reading = {
  tasks: readonly TaskRecord[];
  names: ReadonlyMap<string, string>;
  groups: readonly DesktopActivity[];
  system: readonly SystemActivityRecord[];
  download?: DownloadProgress;
};

const systemWords = (record: SystemActivityRecord) =>
  record.feed === 'exports'
    ? 'Backing up settings'
    : record.feed === 'restore'
      ? 'Restoring settings'
      : record.feed === 'data'
        ? 'Moving app data'
        : record.state === 'uploading'
          ? 'Uploading a backup'
          : 'Reviewing a backup';
const isOwnFeed = ({ feed }: SystemActivityRecord) => feed !== 'core' && feed !== 'drives';

export function runningBarTasks({ tasks, names, groups, system, download }: Reading): BarTask[] {
  const items = groups.flatMap(({ items, percentage }) =>
    items.map((item): BarTask => {
      const record = item.kind === 'app' ? tasks.find(({ id }) => id === item.id) : undefined;
      const phase = record?.phase && phases[record.phase];
      return {
        id: item.id,
        urn: item.appUrn,
        icon: kinds[item.kind],
        text: record && phase ? `${phase} ${taskName(record, names)}` : item.state === 'checking' ? `${item.title} ${item.detail}` : item.title,
        tone: 'running',
        value:
          item.kind === 'drives'
            ? shareOf(percentage, 100)
            : item.kind === 'core' && item.state === 'downloading'
              ? shareOf(download?.currentBytes, download?.totalBytes)
              : undefined,
        path: item.kind === 'app' ? taskPath(item.id) : paths[item.kind],
      };
    }),
  );
  const own = system
    .filter((record) => isOwnFeed(record) && record.bucket === 'active')
    .map(
      (record): BarTask => ({
        id: record.key,
        icon: record.feed === 'data' ? 'data' : 'backup',
        text: systemWords(record),
        tone: 'running',
        value: shareOf(record.completed, record.total),
        path: record.path,
      }),
    );
  return [...items, ...own];
}

const ends: Partial<Record<string, [done: string, failed: string]>> = {
  exports: ['Settings backed up', 'Settings backup failed'],
  imports: ['Backup reviewed', 'Backup import failed'],
  restore: ['Settings restored', 'Settings restore failed'],
  data: ['App data moved', 'App data not moved'],
};
const wentWell = new Set(['ready', 'reviewed', 'consumed', 'succeeded', 'complete']);
const wentWrong = new Set(['failed', 'interrupted', 'rolled-back', 'recovery-required']);

/** How something that was followed ended. Work that merely disappears says nothing. */
export function endedBarTask(task: BarTask, { tasks, names, system }: Pick<Reading, 'tasks' | 'names' | 'system'>): BarTask | undefined {
  const record = tasks.find(({ id }) => id === task.id);
  if (record) {
    if (record.status !== 'succeeded' && record.status !== 'failed') return undefined;
    const isFailed = record.status === 'failed';
    return { ...task, value: undefined, tone: isFailed ? 'failed' : 'done', text: taskResult(record, taskName(record, names)) };
  }
  const own = system.find(({ key }) => key === task.id);
  const words = own && ends[own.feed];
  if (!words || !own.state) return undefined;
  if (wentWell.has(own.state)) return { ...task, value: undefined, tone: 'done', text: words[0] };
  return wentWrong.has(own.state) ? { ...task, value: undefined, tone: 'failed', text: words[1] } : undefined;
}

export type Followed = { running: readonly BarTask[]; failed: readonly BarTask[]; done: BarTask | null };
export const nothingFollowed: Followed = { running: [], failed: [], done: null };
const isSame = (one: BarTask | null, other: BarTask | null) =>
  one === other ||
  (one !== null && other !== null && (['id', 'text', 'tone', 'value', 'path', 'icon', 'urn'] as const).every((key) => one[key] === other[key]));
const areSame = (some: readonly BarTask[], others: readonly BarTask[]) =>
  some.length === others.length && some.every((one, index) => isSame(one, others[index] ?? null));

/** What the pill knew and what is read now. Something that was shown first stays first. */
export function followBarTasks(before: Followed, reading: Reading): Followed {
  const found = runningBarTasks(reading);
  const known = before.running.flatMap((one) => found.find(({ id }) => id === one.id) ?? []);
  const running = [...known, ...found.filter(({ id }) => !before.running.some((one) => one.id === id))];
  const ended = before.running.filter(({ id }) => !found.some((one) => one.id === id)).flatMap((one) => endedBarTask(one, reading) ?? []);
  const failed = [...before.failed, ...ended.filter(({ tone }) => tone === 'failed')].filter(
    ({ id, urn }, index, all) => !(urn && running.some((one) => one.urn === urn)) && all.findIndex((one) => one.id === id) === index,
  );
  const good = ended.filter(({ tone }) => tone === 'done');
  const last = good.at(-1);
  const done =
    running.length || failed.length ? null : last ? (good.length > 1 ? { ...last, text: `${good.length} tasks finished` } : last) : before.done;
  return areSame(running, before.running) && areSame(failed, before.failed) && isSame(done, before.done) ? before : { running, failed, done };
}
