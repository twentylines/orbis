import type { TemplateScope, TemplateTypes } from './template-view.js';
import { pickedValues } from './template-view.js';
import { widgetNames } from './theme/check.js';
import type { WidgetManifest } from './theme/manifest.js';
import type { ValueType, WidgetSize } from './theme/registry.js';
import { ownPrefix } from './theme/widget-source.js';
import type { WidgetRow, WidgetValue } from './widgets.js';

/** The type of every value and list the template may name. */
export function widgetTypes(manifest: Pick<WidgetManifest, 'data' | 'source'>): TemplateTypes {
  const { data, lists } = widgetNames(manifest);
  return {
    values: Object.fromEntries(Object.entries(data).map(([name, { type }]) => [name, type])),
    lists: Object.fromEntries(Object.entries(lists).map(([name, { fields }]) => [name, fields])),
  };
}

const gigabyte = 1024 ** 3;
const known: Record<string, WidgetValue> = {
  'server.name': 'My server',
  'user.name': 'Alex',
  'cpu.percent': 23,
  'cpu.history': [14, 16, 13, 18, 22, 19, 26, 38, 31, 24, 22, 28, 46, 41, 30, 26, 23, 20, 24, 34, 29, 25, 27, 22, 23],
  'memory.percent': 41,
  'memory.history': [38, 38, 39, 39, 38, 39, 40, 44, 45, 44, 42, 41, 41, 42, 44, 46, 46, 45, 43, 42, 41, 41, 42, 41, 41],
  'memory.used': 6.5 * gigabyte,
  'memory.total': 16 * gigabyte,
  'storage.percent': 64,
  'storage.used': 640 * gigabyte,
  'storage.free': 360 * gigabyte,
  'storage.total': 1000 * gigabyte,
  'network.download': 4.2 * 1024 ** 2,
  'network.upload': 380 * 1024,
  'download.history': [1.2, 1.4, 1.1, 2.6, 5.8, 6.4, 6.1, 3.2, 1.8, 1.5, 1.4, 2.2, 7.4, 8.1, 7.9, 4.6, 2.1, 1.9, 3.4, 4.2].map(
    (rate) => rate * 1024 ** 2,
  ),
  'upload.history': [310, 290, 340, 420, 680, 720, 610, 400, 350, 330, 320, 360, 840, 900, 860, 520, 390, 360, 370, 380].map((rate) => rate * 1024),
  'battery.percent': 82,
  'battery.charging': true,
  'uptime.seconds': 788_400,
  'apps.running': 9,
  'apps.installed': 10,
  'apps.attention': 1,
  'apps.failing': 1,
  'updates.available': 4,
  'updates.orbis': true,
  'updates.system': 0,
  'tasks.running': 1,
  'tasks.failed': 1,
  'ai.today': 1_840_000,
  'ai.week': 9_600_000,
  'ai.left': 58,
  'ai.resets': 8_100,
  'ai.days': [1_400_000, 900_000, 2_100_000, 1_200_000, 300_000, 1_860_000, 1_840_000],
};
/** Logos every Store has. Where one is missing, the sign for an app stands instead. */
const app = (id: string) => `${id}:runtipi`;
const rows: Record<string, (now: number) => WidgetRow[]> = {
  apps: () =>
    ['Jellyfin', 'Immich', 'Nextcloud', 'Vaultwarden', 'Pihole', 'Gitea', 'Syncthing', 'FreshRSS', 'Audiobookshelf', 'Kavita'].map((title) => ({
      id: app(title.toLowerCase()),
      title,
      icon: app(title.toLowerCase()),
      ...(title === 'Gitea' ? { status: 'running', off: true, level: 'warning' } : { status: 'running', off: false, level: 'success' }),
    })),
  attention: () => [{ id: app('gitea'), title: 'Gitea', icon: app('gitea'), reason: 'Not running' }],
  updates: () =>
    ['Immich', 'Nextcloud', 'FreshRSS', 'Kavita'].map((title, at) => ({ title, icon: app(title.toLowerCase()), version: `${at + 2}.0.1` })),
  working: () => [{ title: 'Update', name: 'Jellyfin', icon: app('jellyfin'), step: 'Downloading', percent: 62 }],
  tasks: (now) => [
    { title: 'Update Nextcloud', icon: app('nextcloud'), status: 'In progress', level: 'warning', time: now - 60_000 },
    { title: 'Install Jellyfin', icon: app('jellyfin'), status: 'Completed', level: 'success', time: now - 3_600_000 },
    { title: 'Back up Immich', icon: app('immich'), status: 'Failed', level: 'error', time: now - 7_200_000 },
  ],
  disks: () => [
    { title: 'System disk', percent: 64, used: 640 * gigabyte, free: 360 * gigabyte, total: 1000 * gigabyte },
    { title: 'Media disk', percent: 65, used: 2.6 * 1024 * gigabyte, free: 1.4 * 1024 * gigabyte, total: 4 * 1024 * gigabyte },
  ],
  'ai-tools': (): WidgetRow[] => [
    {
      title: 'Claude Code',
      icon: 'mark:claude',
      today: 1_200_000,
      week: 6_400_000,
      days: [900_000, 600_000, 1_500_000, 800_000, 200_000, 1_200_000, 1_200_000],
      sessionLeft: 58,
      sessionResets: 8_100,
      weekLeft: 71,
      weekResets: 259_200,
    },
    {
      title: 'Codex',
      icon: 'mark:openai',
      today: 640_000,
      week: 3_200_000,
      days: [500_000, 300_000, 600_000, 400_000, 100_000, 660_000, 640_000],
      sessionLeft: 82,
      sessionResets: 16_800,
      weekLeft: 46,
      weekResets: 345_600,
    },
  ],
};
const example = (type: ValueType, at: number, now: number): WidgetValue => {
  switch (type) {
    case 'number':
      return 12 * (at + 1);
    case 'percent':
      return [42, 73, 88][at % 3] ?? 42;
    case 'bytes':
      return (at + 1) * 1.5 * gigabyte;
    case 'rate':
      return (at + 1) * 1024 ** 2;
    case 'duration':
      return (at + 1) * 5_400;
    case 'temperature':
      return 21 + at;
    case 'date':
    case 'time':
      return now - at * 3_600_000;
    case 'hour':
      return Math.floor(now / 3_600_000) * 3_600_000 + at * 3_600_000;
    case 'series':
      return [4, 6, 5, 8, 11, 9, 12, 10, 7, 9, 13, 12];
    case 'flag':
      return at % 2 === 0;
    case 'level':
      return ['success', 'warning', 'error'][at % 3] ?? 'success';
    default:
      return `Example ${at + 1}`;
  }
};

const day = [9, 8, 8, 7, 8, 10, 16, 22, 24, 19, 14, 10, 8, 7, 7, 9, 14, 24, 31, 33, 28, 21, 15, 12];
/** A list with times is a day of them, so that a chart has its usual shape. */
function sampleRows(fields: Record<string, ValueType>, most: number, now: number): WidgetRow[] {
  const types = Object.values(fields);
  const timed = types.includes('time') || types.includes('hour');
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  return Array.from({ length: Math.min(most, timed ? day.length : 3) }, (_, at) =>
    Object.fromEntries(
      Object.entries(fields).map(([field, type]) => [
        field,
        timed
          ? type === 'time' || type === 'hour'
            ? midnight + at * 3_600_000
            : ['number', 'temperature', 'percent'].includes(type)
              ? (day[at] ?? 0)
              : example(type, at, now)
          : example(type, at, now),
      ]),
    ),
  );
}

/** Made-up values of the right kind, so a widget can be looked at before anybody has approved its address. */
export function sampleScope(manifest: Pick<WidgetManifest, 'data' | 'source'>, size: WidgetSize, now: number, theme = 'orbis'): TemplateScope {
  const types = widgetTypes(manifest);
  const lists = Object.fromEntries(
    Object.entries(types.lists).map(([name, fields]) => [
      name,
      rows[name]?.(now) ?? sampleRows(fields, manifest.source?.lists[name.slice(ownPrefix.length)]?.limit ?? 3, now),
    ]),
  );
  const values: Record<string, WidgetValue> = {
    ...known,
    ...pickedValues(manifest.source?.picks, lists, now),
    'widget.size': size,
    theme,
  };
  return {
    types,
    now,
    lists,
    values: Object.fromEntries(
      Object.entries(types.values).map(([name, type]) => [name, values[name] ?? lists[name]?.length ?? example(type, 0, now)]),
    ),
  };
}
