import type { WidgetManifest } from './theme/manifest.js';
import type { Message } from './theme/messages.js';
import type { DataName, ListName, WidgetSize } from './theme/registry.js';
import type { TemplateNode } from './theme/template.js';
import type { WidgetSource } from './theme/widget-source.js';
import type { TemplateTypes } from './template-view.js';

export const widgetPlaces = ['home', 'bar', 'desktop', 'start'] as const;
export type WidgetPlace = (typeof widgetPlaces)[number];
export const placeSizes: Record<WidgetPlace, readonly WidgetSize[]> = {
  home: ['small', 'medium', 'large'],
  bar: ['bar'],
  desktop: ['small', 'medium', 'large'],
  start: ['small', 'medium'],
};
/** Where the interface draws widgets today. The other places are only stored. */
export const drawnPlaces: readonly WidgetPlace[] = ['home'];

type Source = {
  label: string;
  /** Seconds between two readings while somebody looks. */
  every: number;
  /** Only operators may see it. */
  operator?: true;
  /** The names of the contract that come out of one reading. */
  names: readonly (DataName | ListName)[];
};

/** Where the values and lists of the contract come from. One reading serves everybody who looks at any of its names. */
export const widgetSources = {
  system: {
    label: 'System load',
    every: 5,
    names: [
      'server.name',
      'cpu.percent',
      'memory.percent',
      'memory.used',
      'memory.total',
      'network.download',
      'network.upload',
      'battery.percent',
      'battery.charging',
      'uptime.seconds',
    ],
  },
  history: {
    label: 'The last half hour',
    every: 30,
    names: ['cpu.history', 'memory.history', 'download.history', 'upload.history'],
  },
  disks: { label: 'Disks', every: 60, names: ['storage.percent', 'storage.used', 'storage.free', 'storage.total', 'disks'] },
  apps: { label: 'Apps', every: 15, names: ['apps.installed', 'apps.running', 'apps.attention', 'apps.failing', 'apps', 'attention'] },
  updates: { label: 'Updates', every: 300, names: ['updates.available', 'updates.orbis', 'updates.system', 'updates'] },
  tasks: { label: 'Tasks', every: 5, names: ['tasks.running', 'tasks.failed', 'tasks', 'working'] },
  /** Read by the browser itself: only there the time zone and the format of the viewer are known. */
  viewer: { label: 'Clock and account', every: 1, names: ['clock.time', 'clock.date', 'user.name'] },
  'ai-usage': { label: 'AI usage', every: 300, operator: true, names: ['ai.today', 'ai.week', 'ai.left', 'ai.resets', 'ai.days', 'ai-tools'] },
} as const satisfies Record<string, Source>;
export type WidgetSourceName = keyof typeof widgetSources;
export const isWidgetSource = (name: string): name is WidgetSourceName => Object.hasOwn(widgetSources, name);
export const sourceInfo = (name: WidgetSourceName): Source => widgetSources[name];

/** The sources behind the names a widget asks for. */
export const sourcesFor = (names: Iterable<string>) => {
  const wanted = new Set(names);
  return (Object.keys(widgetSources) as WidgetSourceName[]).filter((source) => sourceInfo(source).names.some((name) => wanted.has(name)));
};

export type WidgetValue = string | number | boolean | number[];
export type WidgetRow = Record<string, WidgetValue>;
/** What a source answers. Values that are not known are left out, never guessed. */
export type WidgetReading = {
  /** ready: current. stale: the last good values, with the reason. failed: nothing to show. unavailable: this server does not have it. */
  state: 'ready' | 'stale' | 'failed' | 'unavailable';
  at: number | null;
  every: number;
  reason?: string;
  values: Record<string, WidgetValue>;
  lists: Record<string, WidgetRow[]>;
};

export type WidgetPlacement = { key: string; widget: string; size: WidgetSize };
/** `order` is for Home, where widgets and the cards of Orbis share one sequence. */
export type WidgetPlaceContent = { widgets: WidgetPlacement[]; order?: string[] };
/** `revisions` name the state of each place, so that one window does not undo what another one did. */
export type WidgetPlaces = { places: Partial<Record<WidgetPlace, WidgetPlaceContent>>; revisions: Record<WidgetPlace, string> };
export const maximumPlacements = 40;

/** A widget ready to be drawn. `assets` are the pictures and fonts it uses, by their path in the folder. */
export type WidgetContent = { manifest: WidgetManifest; nodes: TemplateNode[]; css: string; types: TemplateTypes; assets: string[] };
/** `digest` names one exact state of the files. `manifest` is missing when widget.json cannot be read. */
export type WidgetVersion = {
  digest: string;
  ok: boolean;
  manifest: WidgetManifest | null;
  /** What an operator has to do before it shows anything again. */
  problem?: string;
};
export type WidgetEntry = {
  id: string;
  /** Comes with Orbis. */
  builtin?: true;
  /** Its file cannot be read. It can only be removed. */
  damaged?: true;
  active?: WidgetVersion;
  draft?: WidgetVersion & { from: string; at: number };
};
/** A widget in use. `approval` names one approval of it, so that readings and the template that shows them belong together. */
export type ApprovedWidget = WidgetContent & { digest: string; approval: string };
/** An installed app that a widget can ask. `place` names this installation and the way to it. Without one, `problem` says what to do first. */
export type WidgetApp = { app: string; name: string } & ({ place: string; port: number; problem?: never } | { problem: string; place?: never });
export type WidgetCheck = { ok: boolean; messages: Message[] };
/** Everything a person has to see before a draft may run. The values and lists of `source` are only those the widget uses. */
export type WidgetReview = WidgetCheck & {
  digest: string;
  from: string;
  content: WidgetContent | null;
  source?: WidgetSource & {
    /** False when the same address was approved before and nothing about it changed. */
    changed: boolean;
    secretKept: boolean;
    /** Installed apps with the name the widget asks for. The one that was approved before comes first. */
    apps?: WidgetApp[];
  };
};
