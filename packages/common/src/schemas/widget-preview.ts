import type { TemplateScope, TemplateTypes } from './template-view.js';
import { widgetNames } from './theme/check.js';
import type { WidgetManifest } from './theme/manifest.js';
import type { ValueType, WidgetSize } from './theme/registry.js';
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
  'memory.percent': 41,
  'memory.used': 6.5 * gigabyte,
  'memory.total': 16 * gigabyte,
  'storage.percent': 64,
  'storage.used': 640 * gigabyte,
  'storage.free': 360 * gigabyte,
  'storage.total': 1000 * gigabyte,
  'network.download': 4.2 * 1024 ** 2,
  'network.upload': 380 * 1024,
  'battery.percent': 82,
  'battery.charging': true,
  'uptime.seconds': 788_400,
  'apps.running': 7,
  'apps.installed': 9,
  'apps.attention': 2,
  'apps.failing': 0,
  'updates.available': 3,
  'updates.orbis': true,
  'updates.system': 0,
  'tasks.running': 1,
  'tasks.failed': 1,
  'ai.today': 1_840_000,
  'ai.week': 9_600_000,
  'ai.left': 58,
  'ai.resets': 8_100,
};
const rows: Record<string, (now: number) => WidgetRow[]> = {
  apps: () => [
    { title: 'Jellyfin', status: 'running' },
    { title: 'Nextcloud', status: 'running' },
    { title: 'Immich', status: 'stopped' },
  ],
  attention: () => [
    { title: 'Immich', reason: 'Stopped' },
    { title: 'Nextcloud', reason: 'Update available' },
  ],
  updates: () => [
    { title: 'Orbis', version: 'Orbis Preview' },
    { title: 'Nextcloud', version: '32.0.1' },
  ],
  tasks: (now) => [
    { title: 'Update Nextcloud', status: 'In progress', level: 'warning', time: now - 60_000 },
    { title: 'Install Jellyfin', status: 'Completed', level: 'success', time: now - 3_600_000 },
    { title: 'Back up Immich', status: 'Failed', level: 'error', time: now - 7_200_000 },
  ],
  disks: () => [
    { title: 'System', percent: 64, used: 640 * gigabyte, free: 360 * gigabyte, total: 1000 * gigabyte },
    { title: '/mnt/media', percent: 87, used: 3480 * gigabyte, free: 520 * gigabyte, total: 4000 * gigabyte },
  ],
  'ai-tools': (): WidgetRow[] => [
    { title: 'Claude Code', today: 1_200_000, week: 6_400_000, sessionLeft: 58, sessionResets: 8_100, weekLeft: 71, weekResets: 259_200 },
    { title: 'Codex', today: 640_000, week: 3_200_000, note: 'Its limit is not known.' },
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
    case 'flag':
      return at % 2 === 0;
    case 'level':
      return ['success', 'warning', 'error'][at % 3] ?? 'success';
    default:
      return `Example ${at + 1}`;
  }
};

/** Made-up values of the right kind, so a widget can be looked at before anybody has approved its address. */
export function sampleScope(manifest: Pick<WidgetManifest, 'data' | 'source'>, size: WidgetSize, now: number): TemplateScope {
  const types = widgetTypes(manifest);
  return {
    types,
    values: Object.fromEntries(
      Object.entries(types.values).map(([name, type]) => [name, name === 'widget.size' ? size : (known[name] ?? example(type, 0, now))]),
    ),
    lists: Object.fromEntries(
      Object.entries(types.lists).map(([name, fields]) => [
        name,
        rows[name]?.(now) ??
          [0, 1, 2]
            .slice(0, manifest.source?.lists[name.replace(/^own\./, '')]?.limit)
            .map((at) => Object.fromEntries(Object.entries(fields).map(([field, type]) => [field, example(type, at, now)]))),
      ]),
    ),
  };
}
