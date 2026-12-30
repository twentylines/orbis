import { readJson, type JsonNode } from './json.js';
import { parseVersion } from './version.js';
import { assetPath, createReport, untilTooMany, type Message, type Place, type Report } from './messages.js';
import {
  categoryNames,
  currentName,
  engineHere,
  iconNames,
  isNewer,
  limits,
  lists as knownLists,
  modules,
  ownLimits,
  pages,
  presentation as choices,
  readEngine,
  usesEngine,
  shellLists,
  sounds as knownSounds,
  suggest,
  tokens as knownTokens,
  widgetData,
  widgetIcons,
  widgetSizes,
  widgetTints,
  flightTime,
  windowBars,
  windowFlights,
  type WindowFlight,
  windowSides,
  type DataName,
  type Engine,
  type ListName,
  type OwnLimits,
  type PageName,
  type PresentationName,
  type SoundName,
  type TokenName,
  type WidgetIcon,
  type WidgetSize,
  type WidgetTint,
  type WindowBar,
} from './registry.js';
import { isThemeName } from './template.js';
import type { Uses } from './uses.js';
import { type AttentionRule, readAttention, widgetNames } from './widget-names.js';
import { readWidgetSource, type WidgetSource } from './widget-source.js';

export type FolderKind = 'theme' | 'widget';
export type Tokens = Partial<Record<TokenName, string | number | boolean>>;
export type Presentation = {
  [Name in PresentationName]?: Name extends 'categories'
    ? (typeof choices)[Name]['values'][number] | Partial<Record<PageName, (typeof choices)[Name]['values'][number]>>
    : (typeof choices)[Name]['values'][number];
};
export type View = { on?: 'desktop' | 'phone'; mode?: 'light' | 'dark' };
export type Change = { version: string; date: string; notes: string };
export type Description = {
  /** The main number of the engine it was made for. */
  api: number;
  engine: string;
  id: string;
  name: string;
  version: string;
  author?: { name: string; url?: string };
  licence?: string;
  description?: string;
  website?: string;
  /** Where its files are developed. */
  repository?: string;
  icon?: string;
  category?: string;
  keywords?: string[];
  screenshots: string[];
  /** What a screenshot shows, by its path. Only those that say so. */
  views?: Record<string, View>;
  changes: Change[];
};
export type ThemeManifest = Description & {
  /** Names of newer engines by the engine that has them. Where one is not there, what names it is left out. */
  uses?: Record<string, string[]>;
  tokens: Tokens;
  dark: Tokens;
  presentation: Presentation;
  phone: Presentation;
  tablet: Presentation;
  sounds: Partial<Record<SoundName, string>>;
  icons: Record<string, Icon>;
  wallpaper?: string;
  limits: OwnLimits;
  /** By page, by category such as "settings.customise", and "app" for one app. */
  windows: Record<string, WindowLook>;
  /** Left out where Orbis moves everything itself. */
  motion?: Motion;
  /** Colour variants a person can choose. Each changes only what it names. */
  schemes: Scheme[];
};
export type Motion = { window: Exclude<WindowFlight, 'orbis'>; ms: number };
export type WindowLook = {
  title?: string;
  width?: number;
  height?: number;
  /** Nobody can change its size. */
  fixed?: boolean;
  /** Which bars of window.html stay. */
  bars?: WindowBar[];
};
export type Icon = { small: string; large: string };
export type Scheme = { id: string; name: string; tokens: Tokens; dark: Tokens; wallpaper?: string };
export type WidgetManifest = Omit<Description, 'icon'> & {
  sizes: WidgetSize[];
  /** Stands in the heading and in the library. */
  icon?: WidgetIcon;
  tint?: WidgetTint;
  data: (DataName | ListName)[];
  source?: WidgetSource;
  attention?: AttentionRule[];
};

const describing = [
  '$schema',
  'api',
  'id',
  'name',
  'version',
  'author',
  'licence',
  'description',
  'website',
  'repository',
  'icon',
  'category',
  'keywords',
  'screenshots',
  'changes',
];
const fieldsOf: Record<FolderKind, readonly string[]> = {
  theme: [
    ...describing,
    'uses',
    'tokens',
    'dark',
    'presentation',
    'phone',
    'tablet',
    'sounds',
    'icons',
    'wallpaper',
    'limits',
    'windows',
    'motion',
    'schemes',
  ],
  widget: [...describing, 'sizes', 'tint', 'data', 'source', 'attention'],
};
const askable = [...widgetData, ...(Object.keys(knownLists) as ListName[]).filter((name) => !shellLists.includes(name))];
export const placeOfStart: Place = { line: 1, column: 1 };

export const isId = (id: string) => id.length <= 60 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id);
export const folderFile = (kind: FolderKind) => `${kind}.json`;

const minimumEngine = (own: Engine, uses: boolean) => {
  const reading = uses && readEngine(usesEngine);
  return reading && isNewer(reading, own) ? reading : own;
};

/** The oldest engine a store may offer a theme to. */
export function engineNeeded({ engine, uses }: Pick<ThemeManifest, 'engine' | 'uses'>) {
  const own = readEngine(engine);
  if (!own) return engine;
  const needed = minimumEngine(own, Boolean(uses));
  return isNewer(needed, own) ? usesEngine : engine;
}

type CheckedManifest<Manifest> = {
  messages: Message[];
  manifest: Manifest | null;
  newer?: true;
  uses: Uses;
  /** Files named beside something this engine leaves out. */
  spare: string[];
};
export function checkManifest(source: string, kind: 'theme', here?: Engine): CheckedManifest<ThemeManifest>;
export function checkManifest(source: string, kind: 'widget', here?: Engine): CheckedManifest<WidgetManifest>;
export function checkManifest(source: string, kind: FolderKind, here = engineHere): CheckedManifest<ThemeManifest | WidgetManifest> {
  const messages: Message[] = [];
  const report = createReport(folderFile(kind), messages);
  return untilTooMany(
    () => readManifest(source, kind, messages, report, here),
    () => ({ messages, manifest: null, uses: new Map(), spare: [] }),
  );
}

function readManifest(
  source: string,
  kind: FolderKind,
  messages: Message[],
  report: Report,
  here: Engine,
): CheckedManifest<ThemeManifest | WidgetManifest> {
  const nothing = { messages, manifest: null, uses: new Map(), spare: [] };
  const root = readJson(source, report);
  if (!root) return nothing;
  if (root.type !== 'object') {
    report(root, 'This file has to hold one object.', 'Start with { and end with }.');
    return nothing;
  }
  const entries = root.entries;
  const node = (name: string) => entries.get(name)?.node;
  const text = (name: string, longest: number, required = false): string | undefined => {
    const entry = node(name);
    if (!entry) {
      if (required) report(root, `"${name}" is missing.`, `Add "${name}": "...".`);
      return undefined;
    }
    return readText(entry, name, longest, report);
  };

  const apiNode = node('api');
  const current = here.minor ? `"${here.main}.${here.minor}"` : `${here.main}`;
  const written = apiNode?.type === 'string' || (apiNode?.type === 'number' && Number.isInteger(apiNode.value)) ? apiNode.value : '';
  const engine = readEngine(written);
  const needed = engine && minimumEngine(engine, kind === 'theme' && Boolean(node('uses')));
  if (!apiNode) report(root, '"api" is missing.', `Add "api": ${current}. It is the Daymoon Engine the folder was made for.`);
  else if (!engine) report(apiNode, '"api" is the number of the Daymoon Engine.', `Write ${current}, or a version such as "1.2" in quotes.`);
  else if (needed && isNewer(needed, here)) {
    report(
      apiNode,
      `This was made for Daymoon Engine ${needed.main}.${needed.minor}. This Orbis has ${here.main}.${here.minor}.`,
      'Update Orbis first.',
    );
    return { ...nothing, newer: true };
  }
  const { main: api, minor } = engine ?? here;
  const { written: usesWritten, uses } = readUses(kind === 'theme' ? node('uses') : undefined, engine ?? here, here, report);
  const spare: string[] = [];
  const away: Away = (name, item) => {
    if (uses.get(name) !== false) return false;
    if (item) spare.push(...filesIn(item));
    return true;
  };
  for (const [name, { key, node: value }] of entries)
    if (!fieldsOf[kind].includes(name) && !away(name, value)) {
      const near = suggest(name, fieldsOf[kind]);
      report(
        key,
        `"${name}" is not known.`,
        near ? `Did you mean "${near}"?` : `Remove it. It can hold ${fieldsOf[kind].slice(1).join(', ')}.`,
        'warning',
      );
    }

  const id = text('id', 60, true);
  if (id && !isId(id))
    report(node('id') ?? root, `"${id}" cannot be used as id.`, 'Use small letters, digits and single hyphens, for example "blue-hills".');
  else if (id && ([...pages, 'default', 'orbis'] as string[]).includes(id))
    report(node('id') ?? root, `"${id}" is a name Orbis uses itself.`, 'Choose another id.');
  const version = text('version', 60, true);
  if (version && !parseVersion(version))
    report(node('version') ?? root, `"${version}" is not a version.`, 'Write three numbers, for example "1.0.0".');
  const address = (name: string) => {
    const value = text(name, 300);
    if (value && !isWebAddress(value)) report(node(name) ?? root, 'This is not a web address.', 'Start it with https://.');
    return value;
  };
  const icon = node('icon');
  const keywords = [...new Set(readList(node('keywords'), 'keywords', 20, report).flatMap((item) => readText(item, 'keywords', 40, report) ?? []))];
  const screenshots = readList(node('screenshots'), 'screenshots', 8, report).flatMap((item) => readScreenshot(item, report) ?? []);
  const views = Object.fromEntries(screenshots.flatMap(({ file, view }) => (Object.keys(view).length ? [[file, view]] : [])));

  const description: Omit<Description, 'icon'> = {
    api,
    engine: `${api}.${minor}`,
    id: id ?? '',
    name: text('name', 60, true) ?? '',
    version: version ?? '',
    ...optional('author', readAuthor(node('author'), report)),
    ...optional('licence', text('licence', 60)),
    ...optional('description', text('description', 500)),
    ...optional('website', address('website')),
    ...optional('repository', address('repository')),
    ...optional('category', text('category', 40)),
    ...(keywords.length && { keywords }),
    screenshots: screenshots.map(({ file }) => file),
    ...(Object.keys(views).length && { views }),
    changes: readList(node('changes'), 'changes', 200, report).flatMap((item) => readChange(item, report) ?? []),
  };
  let manifest: ThemeManifest | WidgetManifest;
  if (kind === 'theme') {
    manifest = {
      ...description,
      ...(usesWritten && { uses: usesWritten }),
      // A theme brings a picture, a widget names an icon of Orbis.
      ...optional('icon', icon && readAsset(icon, ['svg', 'png', 'webp'], report)),
      tokens: readTokens(node('tokens'), api, report, away),
      dark: readTokens(node('dark'), api, report, away),
      presentation: readPresentation(node('presentation'), report, away),
      phone: readPresentation(node('phone'), report, away),
      tablet: readPresentation(node('tablet'), report, away),
      sounds: Object.fromEntries(
        readNames(node('sounds'), 'sound', Object.keys(knownSounds), api, report, away, (item) => readAsset(item, ['mp3', 'ogg', 'wav'], report)),
      ),
      icons: Object.fromEntries(readNames(node('icons'), 'icon', iconNames, api, report, away, (item) => readIcon(item, report))),
      ...optional('wallpaper', readPicture(node('wallpaper'), report)),
      limits: readOwnLimits(node('limits'), report, away),
      windows: readWindows(node('windows'), report, away),
      ...optional('motion', readMotion(node('motion'), report, away)),
      schemes: readSchemes(node('schemes'), api, report, away),
    };
    for (const [index, scheme] of manifest.schemes.entries()) {
      const place = readList(node('schemes'), 'schemes', limits.schemes, () => undefined)[index] ?? root;
      const { light, dark } = mergeTokens(manifest, scheme.id);
      checkContrast(light, place, 'light', report);
      checkContrast({ ...light, ...dark }, place, 'dark', report);
    }
    checkContrast(manifest.tokens, node('tokens') ?? root, 'light', report);
    checkContrast({ ...manifest.tokens, ...manifest.dark }, node('dark') ?? node('tokens') ?? root, 'dark', report);
  } else {
    const source = node('source');
    if (!node('sizes')) report(root, '"sizes" is missing.', 'Add "sizes": ["small"].');
    const widget: WidgetManifest = {
      ...description,
      sizes: readChoices(node('sizes'), 'sizes', widgetSizes, (name) => name, report),
      data: readChoices(node('data'), 'data', askable, (name) => currentName('list', currentName('data', name, api), api), report),
      ...optional('icon', readChoice(node('icon'), 'icon', widgetIcons, report)),
      ...optional('tint', readChoice(node('tint'), 'tint', widgetTints, report)),
      ...optional('source', source && readWidgetSource(source, report)),
    };
    // Without a source that can be read, every name of its values would look wrong too.
    const attention = source && !widget.source ? [] : readAttention(node('attention'), widgetNames(widget), api, report);
    manifest = { ...widget, ...(attention.length && { attention }) };
    if (node('sizes') && !manifest.sizes.length) report(node('sizes') ?? root, 'A widget needs at least one size.', `Use ${widgetSizes.join(', ')}.`);
  }
  const lost = messages.some(({ level }) => level === 'error') && !(manifest.id && manifest.name);
  return { messages, manifest: lost ? null : manifest, uses, spare };
}

/** Whether a name may be left out here. The files beside it stay part of the folder. */
type Away = (name: string, item?: JsonNode) => boolean;
const never: Away = () => false;

function filesIn(entry: JsonNode): string[] {
  if (entry.type === 'string') return [assetPath(entry.value) ?? []].flat();
  if (entry.type === 'array') return entry.items.flatMap(filesIn);
  return entry.type === 'object' ? [...entry.entries.values()].flatMap(({ node }) => filesIn(node)) : [];
}

function readUses(entry: JsonNode | undefined, own: Engine, here: Engine, report: Report): { written?: Record<string, string[]>; uses: Uses } {
  const uses = new Map<string, boolean>();
  if (!entry) return { uses };
  const engines = [...readObject(entry, 'uses', report)];
  if (engines.length > limits.usedEngines) report(entry, `"uses" has more than ${limits.usedEngines} entries.`, 'Remove some.');
  const written: [string, string[]][] = [];
  for (const [name, { key, node }] of engines.slice(0, limits.usedEngines)) {
    const engine = name.includes('.') ? readEngine(name) : null;
    if (engine?.main !== own.main) {
      report(key, `"${name}" is not a version of Daymoon Engine ${own.main}.`, `Write for example "${own.main}.${own.minor + 1}": ["name"].`);
      continue;
    }
    if (!isNewer(engine, own)) report(key, `"api" already asks for ${name}.`, 'Remove it here. These names are always there.', 'warning');
    const reached = !isNewer(engine, here);
    const found: string[] = [];
    for (const item of readList(node, name, limits.usedNames, report)) {
      const value = item.type === 'string' ? item.value : '';
      if (value.length > 60 || !/^[A-Za-z][A-Za-z0-9]*(?:[.-][A-Za-z0-9]+)*$/.test(value)) {
        report(item, 'This is not the name of anything in Orbis.', 'Write names as templates and theme.css use them, for example "window.title".');
        continue;
      }
      if (uses.has(value)) {
        report(item, `"${value}" is written twice.`, 'Name it once, under the engine that has it first.');
        continue;
      }
      const real = fieldsOf.theme.includes(value) || isThemeName(value, own.main);
      if (reached && !real && own.main === here.main)
        report(item, `Daymoon Engine ${name} has nothing called "${value}".`, 'See the reference for its names, or remove it.');
      uses.set(value, reached && (real || own.main === here.main));
      found.push(value);
    }
    if (!reached && found.length)
      report(
        key,
        `This Orbis has Daymoon Engine ${here.main}.${here.minor} and leaves out what is new in ${name}: ${found.slice(0, 5).join(', ')}${found.length > 5 ? ' and more' : ''}.`,
        'Nothing has to change. The rest of the theme works.',
        'warning',
      );
    written.push([name, found]);
  }
  return { written: Object.fromEntries(written), uses };
}

const optional = <Name extends string, Value>(name: Name, value: Value | undefined) =>
  (value === undefined ? {} : { [name]: value }) as { [Key in Name]?: Value };

export function isWebAddress(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

function readText(entry: JsonNode, name: string, longest: number, report: Report): string | undefined {
  if (entry.type !== 'string') {
    report(entry, `"${name}" is text.`, 'Put it in quotes.');
    return undefined;
  }
  const value = entry.value.trim();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: invisible and direction characters can make a name look like another one.
  if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/.test(value)) {
    report(entry, `"${name}" has invisible characters.`, 'Type it again.');
    return undefined;
  }
  if (!value || value.length > longest) {
    report(
      entry,
      value ? `"${name}" is longer than ${longest} characters.` : `"${name}" is empty.`,
      value ? 'Shorten it.' : 'Write something, or remove it.',
    );
    return undefined;
  }
  return value;
}

function readObject(entry: JsonNode | undefined, name: string, report: Report) {
  if (!entry) return new Map<string, { key: Place; node: JsonNode }>();
  if (entry.type === 'object') return entry.entries;
  report(entry, `"${name}" is a group of names and values.`, `Write "${name}": { ... }.`);
  return new Map<string, { key: Place; node: JsonNode }>();
}

function readList(entry: JsonNode | undefined, name: string, longest: number, report: Report): JsonNode[] {
  if (!entry) return [];
  if (entry.type !== 'array') {
    report(entry, `"${name}" is a list.`, `Write "${name}": [ ... ].`);
    return [];
  }
  if (entry.items.length > longest) report(entry, `"${name}" has more than ${longest} entries.`, 'Remove some.');
  return entry.items.slice(0, longest);
}

function readChoice<Name extends string>(entry: JsonNode | undefined, name: string, allowed: readonly Name[], report: Report): Name | undefined {
  if (!entry) return undefined;
  const value = entry.type === 'string' ? entry.value : '';
  const found = allowed.find((candidate) => candidate === value);
  const near = suggest(value, allowed);
  if (!found) report(entry, `"${value}" is not known in "${name}".`, near ? `Did you mean "${near}"?` : `It can be ${allowed.join(', ')}.`);
  return found;
}

function readChoices<Name extends string>(
  entry: JsonNode | undefined,
  name: string,
  allowed: readonly Name[],
  current: (name: string) => string,
  report: Report,
  away: Away = never,
) {
  const found = new Set<Name>();
  for (const item of readList(entry, name, 100, report)) {
    const value = item.type === 'string' ? current(item.value) : '';
    const match = allowed.find((candidate) => candidate === value);
    if (match) found.add(match);
    else if (!away(value)) {
      const near = suggest(value, allowed);
      report(
        item,
        `"${item.type === 'string' ? item.value : 'This'}" is not known in "${name}".`,
        near ? `Did you mean "${near}"?` : `Use ${allowed.join(', ')}.`,
      );
    }
  }
  return [...found];
}

function readAuthor(entry: JsonNode | undefined, report: Report) {
  if (!entry) return undefined;
  if (entry.type === 'string') {
    const name = readText(entry, 'author', 80, report);
    return name ? { name } : undefined;
  }
  const fields = readObject(entry, 'author', report);
  const nameNode = fields.get('name')?.node;
  const urlNode = fields.get('url')?.node;
  if (!nameNode) report(entry, 'The author has no name.', 'Write "author": "Your name".');
  const name = nameNode && readText(nameNode, 'name', 80, report);
  const url = urlNode && readText(urlNode, 'url', 300, report);
  if (url && !isWebAddress(url)) report(urlNode ?? entry, 'This is not a web address.', 'Start it with https://.');
  return name ? { name, ...(url && isWebAddress(url) ? { url } : {}) } : undefined;
}

function readChange(entry: JsonNode, report: Report): Change | undefined {
  const fields = readObject(entry, 'changes', report);
  const read = (name: string, longest: number) => {
    const found = fields.get(name)?.node;
    if (!found) report(entry, `This change has no "${name}".`, 'Write { "version": "1.0.1", "date": "2026-12-25", "notes": "..." }.');
    return found && readText(found, name, longest, report);
  };
  const version = read('version', 60);
  const date = read('date', 10);
  const notes = read('notes', 2000);
  if (version && !parseVersion(version)) report(entry, `"${version}" is not a version.`, 'Write three numbers, for example "1.0.1".');
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) report(entry, `"${date}" is not a date.`, 'Write year-month-day, for example "2026-12-25".');
  return version && date && notes ? { version, date, notes } : undefined;
}

const viewOf = { on: ['desktop', 'phone'], mode: ['light', 'dark'] } as const;
function readScreenshot(entry: JsonNode, report: Report): { file: string; view: View } | undefined {
  const types = ['png', 'jpg', 'jpeg', 'webp'];
  const fields = entry.type === 'object' ? entry.entries : null;
  const file = fields ? fields.get('file')?.node : entry;
  if (!file) {
    report(entry, 'This screenshot has no "file".', 'Write { "file": "assets/phone.webp", "on": "phone", "mode": "dark" }.');
    return undefined;
  }
  const view: Record<string, string> = {};
  for (const [name, { key, node }] of fields ?? []) {
    if (name === 'file') continue;
    const allowed: readonly string[] | undefined = Object.hasOwn(viewOf, name) ? viewOf[name as keyof typeof viewOf] : undefined;
    if (!allowed) report(key, `"${name}" is not known in a screenshot.`, 'It can hold file, on and mode.', 'warning');
    else if (node.type === 'string' && allowed.includes(node.value)) view[name] = node.value;
    else report(node, `This is not known in "${name}".`, `Use ${allowed.join(' or ')}.`);
  }
  const path = readAsset(file, types, report);
  return path ? { file: path, view: view as View } : undefined;
}

function readAsset(entry: JsonNode, types: readonly string[], report: Report) {
  const path = entry.type === 'string' ? assetPath(entry.value) : null;
  if (path && types.includes(path.split('.').at(-1)?.toLowerCase() ?? '')) return path;
  report(entry, 'This is not a file in assets.', `Write "assets/name.${types[0]}". It can be ${types.join(', ')}.`);
  return undefined;
}

const pictures = ['webp', 'svg', 'png', 'jpg', 'jpeg'];
const readPicture = (entry: JsonNode | undefined, report: Report) => entry && readAsset(entry, pictures, report);

function readIcon(entry: JsonNode, report: Report): Icon | undefined {
  if (entry.type !== 'object') {
    const path = readAsset(entry, ['svg', 'png', 'webp'], report);
    return path ? { small: path, large: path } : undefined;
  }
  const small = entry.entries.get('small')?.node;
  const large = entry.entries.get('large')?.node;
  if (!small || !large) {
    report(entry, 'An icon in two sizes has "small" and "large".', 'Write { "small": "assets/a-16.png", "large": "assets/a-48.png" }.');
    return undefined;
  }
  const paths = [small, large].map((item) => readAsset(item, ['svg', 'png', 'webp'], report));
  return paths[0] && paths[1] ? { small: paths[0], large: paths[1] } : undefined;
}

function readFlag(entry: JsonNode, name: string, report: Report): boolean | undefined {
  if (entry.type === 'boolean') return entry.value;
  report(entry, `"${name}" is true or false.`, 'Write it without quotes.');
  return undefined;
}

function readPixels(entry: JsonNode, name: string, least: number, most: number, report: Report): number | undefined {
  if (entry.type === 'number' && entry.value >= least && entry.value <= most) return entry.value;
  report(entry, `"${name}" is a number of pixels from ${least} to ${most}.`, `Write for example ${Math.round((least + most) / 2)}.`);
  return undefined;
}

function readOwnLimits(entry: JsonNode | undefined, report: Report, away: Away): OwnLimits {
  const found: Record<string, number | boolean | undefined> = {};
  for (const [name, { key, node }] of readObject(entry, 'limits', report)) {
    const rule = Object.hasOwn(ownLimits, name) ? ownLimits[name as keyof typeof ownLimits] : undefined;
    if (rule) found[name] = 'minimum' in rule ? readPixels(node, name, rule.minimum, rule.maximum, report) : readFlag(node, name, report);
    else if (!away(name, node)) {
      const near = suggest(name, Object.keys(ownLimits));
      report(key, `There is no limit called "${name}".`, near ? `Did you mean "${near}"?` : `Use ${Object.keys(ownLimits).join(', ')}.`);
    }
  }
  return Object.fromEntries(Object.entries(found).filter(([, value]) => value !== undefined));
}

const windowNames: readonly string[] = [...pages, 'app', 'progress', ...categoryNames];
function readWindows(entry: JsonNode | undefined, report: Report, away: Away): Record<string, WindowLook> {
  const found: [string, WindowLook][] = [];
  for (const [name, { key, node }] of readObject(entry, 'windows', report)) {
    if (!windowNames.includes(name)) {
      if (away(name, node)) continue;
      const near = suggest(name, windowNames);
      report(
        key,
        `There is no page called "${name}".`,
        near ? `Did you mean "${near}"?` : `Use ${pages.join(', ')}, app, progress, or a category of a page.`,
      );
      continue;
    }
    const look: WindowLook = {};
    for (const [field, { key: place, node: value }] of readObject(node, name, report)) {
      if (field === 'title') Object.assign(look, optional('title', readText(value, field, 60, report)));
      else if (field === 'width' || field === 'height') {
        const [least, most] = name === 'progress' && field === 'height' ? [80, windowSides.height[1]] : windowSides[field];
        Object.assign(look, optional(field, readPixels(value, field, least, most, report)));
      } else if (field === 'fixed') Object.assign(look, optional('fixed', readFlag(value, field, report)));
      else if (field === 'bars') look.bars = readChoices(value, field, windowBars, (bar) => bar, report, away);
      else if (!away(field, value))
        report(place, `"${field}" is not known in a window.`, 'It can hold title, width, height, fixed and bars.', 'warning');
    }
    found.push([name, look]);
  }
  return Object.fromEntries(found);
}

function readMotion(entry: JsonNode | undefined, report: Report, away: Away): Motion | undefined {
  let flight: WindowFlight = 'orbis';
  let ms: number = flightTime.usual;
  for (const [name, { key, node }] of readObject(entry, 'motion', report)) {
    if (name === 'window') {
      if (node.type === 'string' && Object.hasOwn(windowFlights, node.value)) flight = node.value as WindowFlight;
      else if (node.type !== 'string' || !away(node.value))
        report(node, '"window" is not a movement Orbis knows.', `Use ${Object.keys(windowFlights).join(', ')}.`);
    } else if (name === 'ms') {
      if (node.type === 'number' && node.value >= flightTime.minimum && node.value <= flightTime.maximum) ms = node.value;
      else report(node, `"ms" is a number from ${flightTime.minimum} to ${flightTime.maximum}.`, `Write for example ${flightTime.usual}.`);
    } else if (!away(name, node)) report(key, `"${name}" is not known in motion.`, 'It can hold window and ms.', 'warning');
  }
  return flight === 'orbis' ? undefined : { window: flight, ms };
}

function readSchemes(entry: JsonNode | undefined, api: number, report: Report, away: Away): Scheme[] {
  const found: Scheme[] = [];
  for (const item of readList(entry, 'schemes', limits.schemes, report)) {
    const fields = readObject(item, 'schemes', report);
    if (item.type !== 'object') continue;
    for (const [name, { key, node }] of fields)
      if (!['id', 'name', 'tokens', 'dark', 'wallpaper'].includes(name) && !away(name, node))
        report(key, `"${name}" is not known in a scheme.`, 'It can hold id, name, tokens, dark and wallpaper.', 'warning');
    const read = (name: string) => {
      const written = fields.get(name)?.node;
      if (!written) report(item, `This scheme has no "${name}".`, 'Write { "id": "sage", "name": "Sage", "tokens": { ... } }.');
      return written && readText(written, name, 60, report);
    };
    const id = read('id');
    const name = read('name');
    if (id && (!isId(id) || found.some((scheme) => scheme.id === id))) {
      report(fields.get('id')?.node ?? item, `"${id}" cannot be used as id here.`, 'Use small letters, digits and hyphens, each id once.');
      continue;
    }
    const wallpaper = readPicture(fields.get('wallpaper')?.node, report);
    if (id && name)
      found.push({
        id,
        name,
        tokens: readTokens(fields.get('tokens')?.node, api, report, away),
        dark: readTokens(fields.get('dark')?.node, api, report, away),
        ...optional('wallpaper', wallpaper),
      });
  }
  return found;
}

function readNames<Value>(
  entry: JsonNode | undefined,
  kind: 'sound' | 'icon',
  allowed: readonly string[],
  api: number,
  report: Report,
  away: Away,
  read: (entry: JsonNode) => Value | undefined,
) {
  const found: [string, Value][] = [];
  for (const [written, { key, node }] of readObject(entry, `${kind}s`, report)) {
    const name = currentName(kind, written, api);
    if (!allowed.includes(name)) {
      if (away(written, node)) {
        read(node);
        continue;
      }
      const near = suggest(name, allowed);
      report(key, `There is no ${kind} called "${written}".`, near ? `Did you mean "${near}"?` : `Use ${allowed.join(', ')}.`);
      continue;
    }
    const value = read(node);
    if (value !== undefined) found.push([name, value]);
  }
  return found;
}

const colourPattern =
  /^(?:#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch)\(\s*[\d.%a-z+-]+(?:[\s,/]+[\d.%a-z+-]+){2,3}\s*\))$/i;

function readTokens(entry: JsonNode | undefined, api: number, report: Report, away: Away): Tokens {
  const result: Tokens = {};
  for (const [written, { key, node }] of readObject(entry, 'tokens', report)) {
    const name = currentName('token', written, api) as TokenName;
    if (!Object.hasOwn(knownTokens, name)) {
      if (away(written, node)) continue;
      const near = suggest(name, Object.keys(knownTokens));
      report(
        key,
        `There is no colour or size called "${written}".`,
        near ? `Did you mean "${near}"?` : `Use ${Object.keys(knownTokens).join(', ')}.`,
      );
      continue;
    }
    const rule = knownTokens[name];
    if (rule.type === 'flag') {
      if (node.type === 'boolean') result[name] = node.value;
      else report(node, `"${written}" is true or false.`, 'Write it without quotes.');
    } else if (rule.type === 'length') {
      const value =
        node.type === 'number' ? node.value : node.type === 'string' && /^\d+(?:\.\d+)?px$/.test(node.value) ? Number.parseFloat(node.value) : null;
      if (value !== null && value >= rule.minimum && value <= rule.maximum) result[name] = value;
      else report(node, `"${written}" is a number of pixels from ${rule.minimum} to ${rule.maximum}.`, `Write for example ${rule.minimum + 2}.`);
    } else if (rule.type === 'colour') {
      if (node.type === 'string' && colourPattern.test(node.value.trim())) result[name] = node.value.trim();
      else report(node, `"${written}" is not a colour.`, 'Write it as "#245edb" or "rgb(36 94 219)".');
    } else if (node.type === 'string' && (assetPath(node.value)?.endsWith('.woff2') || /^[A-Za-z][A-Za-z0-9 ,-]{0,200}$/.test(node.value)))
      result[name] = assetPath(node.value) ?? node.value;
    else report(node, `"${written}" is not a font.`, 'Write the names of fonts, for example "Tahoma, sans-serif", or a .woff2 file in assets.');
  }
  return result;
}

function readPresentation(entry: JsonNode | undefined, report: Report, away: Away): Presentation {
  const result: Record<string, unknown> = {};
  for (const [name, { key, node }] of readObject(entry, 'presentation', report)) {
    if (!Object.hasOwn(choices, name)) {
      if (away(name, node)) continue;
      const near = suggest(name, Object.keys(choices));
      report(key, `There is no choice called "${name}".`, near ? `Did you mean "${near}"?` : `Use ${Object.keys(choices).join(', ')}.`);
      continue;
    }
    const choice = choices[name as PresentationName];
    const allowed: readonly string[] = choice.values;
    const read = (item: JsonNode) => {
      if (item.type === 'string' && allowed.includes(item.value)) return item.value;
      if (item.type === 'string' && away(item.value)) return undefined;
      const near = item.type === 'string' ? suggest(item.value, allowed) : undefined;
      report(
        item,
        `"${name}" cannot be ${item.type === 'string' ? `"${item.value}"` : 'this'}.`,
        near ? `Did you mean "${near}"?` : `Use ${allowed.join(', ')}.`,
      );
      return undefined;
    };
    if (node.type === 'object' && 'perPage' in choice) {
      const perPage: Record<string, string> = {};
      for (const [page, { key: pageKey, node: value }] of node.entries) {
        if (!(pages as readonly string[]).includes(page)) {
          if (!away(page, value)) report(pageKey, `There is no page called "${page}".`, `Pages are ${pages.join(', ')}.`);
        } else if (Object.values(modules).some((module) => module.page === page)) {
          const chosen = read(value);
          if (chosen) perPage[page] = chosen;
        } else report(pageKey, `The page "${page}" has no categories.`, 'Remove it.');
      }
      result[name] = perPage;
    } else {
      const chosen = read(node);
      if (chosen) result[name] = chosen;
    }
  }
  return result as Presentation;
}

/** The dark values of a theme stand above the light ones of a scheme, so that a scheme without dark values stays readable. `dark` is laid over `light`. */
export function mergeTokens(
  { tokens, dark, schemes }: Pick<ThemeManifest, 'tokens' | 'dark' | 'schemes'>,
  scheme: string | null,
): Record<'light' | 'dark', Tokens> {
  const chosen = schemes.find(({ id }) => id === scheme);
  return { light: { ...tokens, ...chosen?.tokens }, dark: { ...dark, ...chosen?.dark } };
}

export function hexLuminance(value: unknown) {
  const digits = typeof value === 'string' ? /^#([\da-f]{3}|[\da-f]{6})$/i.exec(value)?.[1] : undefined;
  if (!digits) return null;
  const long = digits.length === 3 ? [...digits].map((digit) => digit + digit).join('') : digits;
  const [red = 0, green = 0, blue = 0] = [0, 2, 4].map((at) => {
    const part = Number.parseInt(long.slice(at, at + 2), 16) / 255;
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function checkContrast(tokens: Tokens, place: Place, mode: 'light' | 'dark', report: Report) {
  const surface = hexLuminance(tokens.surface);
  for (const [name, least] of [
    ['ink', 4.5],
    ['muted', 3],
  ] as const) {
    const text = hexLuminance(tokens[name]);
    if (surface === null || text === null) continue;
    const ratio = (Math.max(surface, text) + 0.05) / (Math.min(surface, text) + 0.05);
    if (ratio < least)
      report(
        place,
        `In ${mode} mode "${name}" is hard to read on "surface" (${ratio.toFixed(1)} to 1).`,
        `Choose colours that reach ${least} to 1.`,
        'warning',
      );
  }
}
