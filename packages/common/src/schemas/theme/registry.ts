/**
 * The public contract of themes and widgets. Everything an author may name is listed here and in basics.ts, and nowhere else: the checker, the reference, the JSON schema, editor hints and the contract tests are all made from this file.
 * A name keeps its meaning for good. To rename one, change it here and add a line to `renamed`.
 */
// biome-ignore lint/performance/noBarrelFile lint/performance/noReExportAll: the contract stays one entry, also for what stands in basics.ts
export * from './basics.js';

export const contractVersion = 1;
/**
 * The Daymoon Engine: main.minor. A new name raises the minor number, and everything made before works as it did.
 * A name that is removed or means something else raises `contractVersion`, the main number.
 */
export const engineVersion = `${contractVersion}.4`;

export type Engine = { main: number; minor: number };
export function readEngine(written: string | number): Engine | null {
  const [, main, minor] = /^([1-9]\d{0,3})(?:\.(0|[1-9]\d{0,3}))?$/.exec(String(written)) ?? [];
  return main ? { main: Number(main), minor: Number(minor ?? 0) } : null;
}
export const engineHere = readEngine(engineVersion) as Engine;
export const isNewer = (left: Engine, right: Engine = engineHere) => left.main > right.main || (left.main === right.main && left.minor > right.minor);

/** The first engine that reads "uses" in theme.json. The ones before it take every name in it for a mistake, so a store must not offer them such a theme. */
export const usesEngine = '1.3';

export type ValueType =
  | 'text'
  | 'number'
  | 'percent'
  | 'bytes'
  | 'rate'
  | 'duration'
  | 'temperature'
  | 'date'
  | 'time'
  | 'hour'
  | 'flag'
  | 'image'
  | 'level'
  | 'series';
export type StateName = keyof typeof states;
type Part = {
  about: string;
  /** States beside the ordinary :hover, :active, :focus, :focus-visible and :disabled. */
  states?: readonly StateName[];
  /** What it is made of: `icon` in `start.item` is the part `start.item.icon`. */
  pieces?: readonly PieceName[];
  /** Hiding it would take a function away. */
  essential?: true;
  /** What browsers or libraries draw themselves. Each gets a rule of its own, because one unknown name drops the whole rule. */
  selectors?: readonly string[];
  /** Orbis gives it its behaviour in a template. Without it the part is for theme.css only. */
  template?: {
    in: readonly TemplateName[];
    within?: ListName;
    once?: true;
    control?: true;
    attributes?: readonly PartAttribute[];
    /** It only works with this part inside it, or with an action of its own. */
    opens?: 'menu' | 'start.flyout';
  };
  /** What kind="..." can say. Each is a state too. The first one counts when nothing is written, unless the part also exists without a kind. */
  kinds?: readonly StateName[];
  plain?: true;
  /** What a widget is made of. */
  block?: true;
};
/** `action` and `target` belong to controls, the rest to the blocks of widgets. */
export type PartAttribute = 'action' | 'target' | 'for' | 'by' | 'folds' | (typeof blockAttributes)[number];
export type ModuleKind = 'collection' | 'widget' | 'action' | 'data';

export const pages = ['home', 'apps', 'store', 'monitor', 'updates', 'settings', 'tasks', 'assistant', 'search', 'bin'] as const;
export type PageName = (typeof pages)[number];

type Module = { kind: ModuleKind; page?: PageName | 'app'; label: string; about: string };
const app = (label: string, about: string) => ({ kind: 'collection', page: 'app', label, about }) as const;
const apps = (label: string, about: string) => ({ kind: 'collection', page: 'apps', label, about }) as const;
const settings = (label: string, about: string) => ({ kind: 'collection', page: 'settings', label, about }) as const;
const home = (label: string, about: string) => ({ kind: 'collection', page: 'home', label, about }) as const;
const monitor = (label: string, about: string) => ({ kind: 'collection', page: 'monitor', label, about }) as const;
const store = (label: string, about = 'Apps of this kind, with search.') => ({ kind: 'collection', page: 'store', label, about }) as const;
const updates = (label: string, about: string) => ({ kind: 'collection', page: 'updates', label, about }) as const;
const tasks = (label: string, about: string) => ({ kind: 'collection', page: 'tasks', label, about }) as const;

const assistant = (label: string, about: string) => ({ kind: 'collection', page: 'assistant', label, about }) as const;

const search = (label: string, about: string) => ({ kind: 'collection', page: 'search', label, about }) as const;

const bin = (label: string, about: string) => ({ kind: 'collection', page: 'bin', label, about }) as const;

/** The pieces pages are made of. Each page lists the same names with what they render. */
export const modules = {
  'home.applications': home('Applications', 'Installed apps with search and pins.'),
  'home.status': home('System status', 'Processor, memory, storage and network now.'),
  'home.operations': home('Recent operations', 'The latest installs, updates and backups.'),
  'home.attention': home('Needs attention', 'Stopped apps, updates and health warnings.'),
  'home.widgets': home('Widgets', 'The widgets somebody added to Home.'),
  'apps.library': apps('Apps and links', 'Installed apps and external links as Orbis lists them, with everything to do for several at once.'),
  'apps.docker': apps('Other Docker apps', 'What runs in Docker without Orbis.'),
  'apps.paired': apps('Apps on paired servers', 'Only there with a paired server.'),
  'app.notices': app(
    'Notices',
    'What this app needs to be told now: a restart, an unfinished update, one in progress. Orbis puts it on top when it is left out.',
  ),
  'app.actions': app('Actions', 'The buttons of Orbis for this app, also those a theme has no action for.'),
  'app.about': app('Description', 'What the app is, or the notes of a custom one.'),
  'app.details': app('Details', 'Source, port, categories and architectures.'),
  'app.resources': app('Resources', 'What its containers use.'),
  'app.operations': app('Operations', 'What was done with it.'),
  'app.backups': app('Backups', 'Its backups, to restore or delete.'),
  'app.logs': app('Logs', 'What its containers write.'),
  'app.files': app('Files', 'Its own configuration files.'),
  'settings.general': settings('General', 'Server and network.'),
  'settings.customise': settings('Customisation', 'Colours and workspace.'),
  'settings.store': settings('Store', 'Sources and app updates.'),
  'settings.updates': settings('Updates', 'Releases and schedules.'),
  'settings.backups': settings('Memory Lane', 'Moments, backups and transfers.'),
  'settings.time-machine': settings('Time Machine', 'Saved restore points.'),
  'settings.security': settings('Security', 'Account and sign-in.'),
  'settings.https': settings('Network', 'Addresses, HTTPS and ports.'),
  'settings.cluster': settings('Cluster', 'Paired servers and sync.'),
  'settings.integrations': settings('Integrations', 'Tailscale, Docker and AI apps.'),
  'settings.logs': settings('Logs', 'Server diagnostics.'),
  'settings.about': settings('About', 'Software and hardware.'),
  'store.apps': store('Apps', 'All apps, with search, category and source.'),
  'store.themes': store('Themes', 'Themes to install.'),
  'store.network': store('Network'),
  'store.media': store('Media'),
  'store.development': store('Development'),
  'store.automation': store('Automation'),
  'store.social': store('Social'),
  'store.utilities': store('Utilities'),
  'store.photography': store('Photography'),
  'store.security': store('Security'),
  'store.featured': store('Featured'),
  'store.books': store('Books'),
  'store.data': store('Data'),
  'store.music': store('Music'),
  'store.finance': store('Finance'),
  'store.gaming': store('Gaming'),
  'store.ai': store('AI'),
  'monitor.overview': monitor('Overview', 'The most important readings.'),
  'monitor.usage': monitor('Usage', 'Containers and processes.'),
  'monitor.performance': monitor('Performance', 'Charts over time.'),
  'monitor.devices': monitor('Devices', 'Disks and network interfaces.'),
  'monitor.drives': monitor('Drive health', 'SMART readings and self-tests.'),
  'monitor.sensors': monitor('Sensors', 'Temperatures, fans and graphics.'),
  'updates.orbis': updates('Orbis', 'The version of Orbis and its update.'),
  'updates.release': updates('Release notes', 'What is new in Orbis.'),
  'updates.system': updates('Operating system', 'Updates of the server itself.'),
  'updates.apps': updates('Applications', 'Updates of installed apps.'),
  'updates.sentinel': updates('Sentinel', 'The version of Sentinel and its update.'),
  'tasks.running': tasks('Running', 'What is happening now.'),
  'tasks.attention': tasks('Needs attention', 'Operations that failed or wait for somebody.'),
  'tasks.recent': tasks('Recent activity', 'What finished lately.'),
  'tasks.history': tasks('History', 'All operations, with search.'),
  'assistant.conversation': assistant(
    'Conversation',
    'What was asked and answered. When something is to be changed, Orbis asks for permission in it.',
  ),
  'assistant.question': assistant('Question', 'The line to type in, with the button that sends it or stops the answer.'),
  'assistant.model': assistant('Model', 'A list of the AI models this server can use.'),
  'assistant.effort': assistant('Effort', 'A list of how long the model may think. Only there when the model has a choice.'),
  'assistant.history': assistant('Earlier questions', 'The conversations of this account, to go on with or delete.'),
  'search.question': search('Words', 'The line to type in. Enter takes the marked result.'),
  'search.results': search(
    'Results',
    'Apps, pages, settings, commands and calculations that fit, as list.item with icon, label and detail. One click does it.',
  ),
  'bin.icons': bin('Removed icons', 'The icons somebody took off the desktop, each with a button that puts it back.'),
} as const satisfies Record<string, Module>;
export type ModuleName = keyof typeof modules;

/** The pages with every category that can open as a window of its own, and the page of one app. */
type CategoryName = Exclude<
  ModuleName,
  `home.${string}` | `apps.${string}` | `app.${string}` | `assistant.${string}` | `search.${string}` | `bin.${string}`
>;
export const categoryNames = (Object.keys(modules) as ModuleName[]).filter(
  (name): name is CategoryName => !/^(?:home|apps?|assistant|search|bin)\./.test(name),
);
export type PageTemplate = `page.${PageName | CategoryName | 'app'}`;
export const pageTemplates: readonly PageTemplate[] = [...pages, 'app' as const, ...categoryNames].map((name) => `page.${name}` as const);

const otherTemplates = [
  'shell',
  'topbar',
  'dock',
  'start',
  'window',
  'login',
  'startup',
  'shutdown',
  'question',
  'power',
  'progress',
  'menu.app',
  'menu.desktop',
  'menu.taskbar',
  'menu.window',
  'menu.icon',
  'menu.widget',
  'widget',
] as const;
export type TemplateName = (typeof otherTemplates)[number] | PageTemplate;
export const templateNames: readonly TemplateName[] = [...otherTemplates, ...pageTemplates];
/** The files of templates in words, with the many pages as one. */
export const filesOf = (names: readonly TemplateName[]) =>
  [
    ...names.filter((name) => !name.startsWith('page.')).map((name) => `${name}.html`),
    ...(names.length && pageTemplates.every((name) => names.includes(name))
      ? ['page.<name>.html']
      : names.filter((name) => name.startsWith('page.')).map((name) => `${name}.html`)),
  ].join(', ');

export const blockAttributes = [
  'value',
  'icon',
  'label',
  'detail',
  'unit',
  'tint',
  'tone',
  'success',
  'warning',
  'error',
  'off',
  'checked',
  'full',
  'items',
  'marked',
  'first',
  'middle',
  'last',
  'step',
] as const;

/** Checked already, but Orbis draws its own there. Each one leaves this list with the code that shows it. */
export const templatesToCome: readonly TemplateName[] = [];

/** Templates that only show after signing in, with everything Orbis knows. */
const signedIn = templateNames.filter((name) => !['login', 'startup', 'shutdown', 'question'].includes(name));
const themeOnly = signedIn.filter((name) => name !== 'widget');
export const menuTemplates = [
  'menu.app',
  'menu.desktop',
  'menu.taskbar',
  'menu.window',
  'menu.icon',
  'menu.widget',
] as const satisfies readonly TemplateName[];

export const pieces = {
  icon: 'Its picture.',
  label: 'Its name.',
  title: 'Its heading.',
  text: 'Its text.',
  detail: 'The smaller text beside or below its name.',
  value: 'The value of a named fact.',
  count: 'The number on it.',
  shortcut: 'The keys that do the same.',
  tick: 'The tick behind the choice of a select. Hide it to draw your own with [checked].',
  picture: 'Its large picture.',
  name: 'The name of a fact or person.',
  body: 'What it holds below its heading.',
  actions: 'The buttons that belong to it.',
  bar: 'The filled piece.',
  thumb: 'The piece that moves.',
  number: 'The number itself.',
  unit: 'The unit behind the number.',
  track: 'What gets filled. Plain and empty, with var(--value).',
  drawing: 'What Orbis draws itself. A theme that draws its own hides it.',
  mark: 'The small sign that says it needs somebody.',
  line: 'A straight line from reading to reading, for a theme that wants it instead of the soft one.',
  curve: 'The soft line.',
  area: 'The face below the soft line.',
  labels: 'The labels below it.',
  plot: 'The box around the bars or the line, without the labels.',
  more: 'How many more there are.',
  hour: 'The hand or number for the hour, with var(--hour) in degrees.',
  minute: 'The same for the minute.',
  second: 'The same for the second.',
  time: 'The time in digits.',
  date: 'The day.',
  note: 'Why it shows something old.',
  fold: 'Folds the widget to its header and back.',
  field: 'A line to type in.',
  grip: 'A bar to move it with, above what it holds. Empty and hidden until a theme shows it.',
} as const;
export type PieceName = keyof typeof pieces;

/** What each state means in the document. Controls differ, authors should not have to know. */
export const states = {
  active: ':is([data-active="true"])',
  checked: ':is([data-state="checked"],[aria-checked="true"],:checked)',
  mixed: ':is([data-state="indeterminate"],[aria-checked="mixed"],:indeterminate)',
  selected: ':is([aria-selected="true"],[aria-current]:not([aria-current="false"]),[aria-pressed="true"],[data-state="active"])',
  open: ':is([data-state="open"],[aria-expanded="true"],[open])',
  highlighted: ':is([data-highlighted])',
  disabled: ':is(:disabled,[aria-disabled="true"],[data-disabled])',
  readonly: ':is([readonly],[aria-readonly="true"])',
  busy: ':is([aria-busy="true"],[data-status="busy"])',
  invalid: ':is([aria-invalid="true"],[data-invalid="true"],:user-invalid)',
  minimised: ':is([data-minimised="true"])',
  maximised: ':is([data-maximised="true"])',
  moving: ':is([data-moving="true"])',
  opening: ':is([data-flight="opening"])',
  closing: ':is([data-flight="closing"])',
  flash: ':is([data-flash="true"])',
  group: ':is([data-group="true"])',
  starting: ':is([data-starting="true"])',
  dragging: ':is([data-dragging="true"])',
  running: ':is([data-status="running"])',
  stopped: ':is([data-status="stopped"])',
  paused: ':is([data-status="paused"])',
  failed: ':is([data-status="failed"])',
  primary: ':is(.btn-primary,[data-yes])',
  danger: ':is(.btn-danger,[data-destructive])',
  success: ':is([data-level="success"])',
  warning: ':is([data-level="warning"])',
  error: ':is([data-level="error"])',
  today: ':is([data-today="true"])',
  outside: ':is([data-outside="true"])',
  small: ':is([data-size="small"])',
  medium: ':is([data-size="medium"])',
  large: ':is([data-size="large"])',
  stale: ':is([data-stale="true"])',
  folded: ':is([data-folded="true"])',
  caption: ':is([data-kind="caption"])',
  brand: ':is([data-source="brand"])',
  app: ':is([data-source="app"])',
  marked: ':is([data-marked="true"])',
  unknown: ':is([data-unknown="true"])',
  apart: ':is([data-kind="apart"])',
  ring: ':is([data-kind="ring"])',
  arc: ':is([data-kind="arc"])',
  bar: ':is([data-kind="bar"])',
  fill: ':is([data-kind="fill"])',
  line: ':is([data-kind="line"])',
  bars: ':is([data-kind="bars"])',
  row: ':is([data-kind="row"])',
  grid: ':is([data-kind="grid"])',
  stack: ':is([data-kind="stack"])',
  round: ':is([data-kind="round"])',
  wordless: ':is(.btn-icon, [data-wordless])',
  dial: ':is([data-kind="dial"])',
  digits: ':is([data-kind="digits"])',
  used: ':is([data-kind="used"])',
  free: ':is([data-kind="free"])',
  tasks: ':is([data-tray="tasks"])',
  connection: ':is([data-tray="connection"])',
  servers: ':is([data-tray="servers"])',
  apps: ':is([data-tray="apps"])',
  leave: ':is([data-tray="leave"])',
  link: ':is([data-source="link"])',
  new: ':is([data-new="true"])',
  update: ':is([data-update="true"])',
  default: ':is([data-kind="default"])',
  'add-link': ':is([data-dialog="add-link"])',
  'add-widget': ':is([data-dialog="add-widget"])',
  install: ':is([data-dialog="install"])',
  uninstall: ':is([data-dialog="uninstall"])',
  up: ':is([aria-sort="ascending"],[data-sort="up"])',
  down: ':is([aria-sort="descending"],[data-sort="down"])',
  number: ':is([data-number="true"])',
  side: ':is([data-side="true"])',
  submenu: ':is([data-submenu])',
} as const;

const shell = ['shell'] as const;
const start = ['start'] as const;
const ending = ['power'] as const;
const bars = ['shell', 'start'] as const;
const alone = ['topbar', 'dock'] as const;
const everyBar = [...bars, ...alone] as const;
const frame = ['window'] as const;
const menus = menuTemplates;
const anywhere = templateNames;
const inPages = pageTemplates;
const inWindows = [...frame, ...pageTemplates] as const;
const inUpdates = pageTemplates.filter((name) => name.startsWith('page.updates'));
const onDesktop = ['shell', 'menu.desktop'] as const;
const withMenus = [...menus, ...inWindows] as const;
const item = ['icon', 'label', 'detail'] as const;
const status = ['running', 'stopped', 'busy', 'paused', 'failed'] as const;
const levels = ['success', 'warning', 'error'] as const;
const tones = ['tone', ...levels] as const;
const inWidget = ['widget'] as const;

const named = {
  session: { about: 'All of Orbis, for the font and the colour of text.', essential: true },
  desktop: {
    about: 'The whole workspace behind and around everything else. [starting] while a program opens, for a cursor that waits.',
    states: ['starting'],
  },
  wallpaper: { about: 'The background picture and its tint.' },
  'desktop.icons': {
    about: 'The area that holds the icons of the desktop. On a phone with widgets it is only as high as its icons, and the widgets follow below.',
    template: { in: shell },
  },
  'desktop.icon': {
    about:
      'One icon on the desktop. With one that opens the page bin, icons can be moved, new apps get one, and an icon dropped there or deleted goes into the Recycle Bin. Several can be [selected] and moved at once.',
    states: ['selected', 'dragging', 'app', 'link', ...status],
    pieces: ['icon', 'label'],
    template: { in: shell, control: true, attributes: ['action', 'target'] },
  },
  'desktop.selection': {
    about:
      'The box somebody draws over the empty desktop to choose several icons, below every window. Without rules it is drawn in the accent colour.',
  },
  'desktop.widgets': { about: 'The area that holds the widgets of the desktop, where <slot name="widgets"/> stands.' },
  'desktop.widget': {
    about:
      'One widget on the desktop, around the part widget. Its width and height are what the theme gives [small], [medium] and [large]. It is dragged anywhere, and [dragging] while it moves.',
    states: ['small', 'medium', 'large', 'dragging'],
    pieces: ['grip'],
    essential: true,
  },

  topbar: {
    about:
      'The bar at the top of the Orbis pages, also the one of topbar.html. Its position and size can be changed freely: position: fixed is allowed here.',
  },
  'topbar.item': { about: 'One control in the bar Orbis draws there.', states: ['open'] },
  'topbar.search': { about: 'The field that grows into the search and Ask Orbis.', states: ['open'] },
  taskbar: {
    about:
      'The bar that holds navigation: the one of a shell, the menu below the Orbis pages, or that of dock.html, where position: fixed is allowed.',
    template: { in: shell },
  },
  'taskbar.item': { about: 'One page in the menu below the Orbis pages. [selected] is the open one.', states: ['selected', 'busy'] },
  'taskbar.start': {
    about: 'Opens the start menu or launcher.',
    states: ['open'],
    pieces: ['icon', 'label'],
    essential: true,
    template: { in: shell, once: true, control: true },
  },
  'taskbar.tasks': { about: 'The open windows in the bar.', template: { in: shell } },
  'taskbar.task': {
    about:
      'One open window in the bar. Click focuses, a second click minimises. [flash] while something waits in a window behind others. [group] stands for {count} windows and opens a list of them.',
    states: ['active', 'minimised', 'busy', 'flash', 'group', 'open'],
    pieces: ['icon', 'label', 'count'],
    template: { in: shell, within: 'windows', control: true },
  },
  'taskbar.switcher': {
    about: 'Opens the list of open windows, where there is no room for all of them.',
    states: ['open'],
    pieces: ['icon', 'label', 'count'],
    template: { in: shell, once: true, control: true },
  },
  tray: { about: 'Small status controls: updates, connection, tasks and power.', template: { in: shell, once: true } },
  'tray.item': {
    about:
      'One status control. [tasks] [connection] [servers] [apps] [leave] say which one. Its icon is "tasks", "connection", "servers" or "log-out" of "icons".',
    states: ['open', 'busy', ...levels, 'tasks', 'connection', 'servers', 'apps', 'leave'],
    pieces: ['icon', 'label', 'count'],
  },
  'tray.clock': { about: 'The time in the bar.', states: ['open'], template: { in: everyBar } },
  popover: { about: 'A small panel that opens beside a control.', pieces: ['title', 'body'], essential: true },
  calendar: { about: 'The calendar behind the clock.' },
  'calendar.weekday': { about: 'The name of a weekday above its days.' },
  'calendar.day': { about: 'One day of the calendar. outside belongs to the month before or after.', states: ['today', 'outside'] },

  'start.menu': { about: 'The start menu.', essential: true },
  'start.header': { about: 'The top of the start menu.', template: { in: start } },
  'start.column': { about: 'One column of the start menu.', template: { in: start } },
  'start.separator': { about: 'A line between entries of the start menu.', template: { in: start } },
  'start.footer': { about: 'The bottom of the start menu.', template: { in: start } },
  'start.item': {
    about: 'One entry of the start menu.',
    states: ['highlighted', 'warning', 'new', 'update', ...status],
    pieces: item,
    essential: true,
    template: { in: bars, control: true, attributes: ['action', 'target'] },
  },
  'start.folder': {
    about: 'An entry of the start menu that opens a start.flyout to its side.',
    states: ['open', 'highlighted'],
    pieces: ['icon', 'label'],
    essential: true,
    template: { in: start, control: true, opens: 'start.flyout' },
  },
  'start.flyout': {
    about: 'What a start.folder opens. It can hold folders too. A long one goes on in a second column.',
    essential: true,
    template: { in: start },
  },
  'start.all': {
    about: 'Opens the list of all apps.',
    states: ['open'],
    pieces: ['icon', 'label'],
    template: { in: start, once: true, control: true },
  },
  'search.field': {
    about: 'A line to type in. It finds pages, apps, settings and actions, Enter opens the first. In a page for="catalogue" searches that list.',
    essential: true,
    template: { in: [...bars, ...inPages], control: true, attributes: ['for'] },
  },
  account: { about: 'The signed-in account.', pieces: ['picture', 'name', 'detail'], template: { in: everyBar } },

  window: { about: 'A window with its border and shadow.', states: ['active', 'maximised', 'moving'], essential: true },
  'window.ghost': {
    about:
      'What flies while a window comes or goes, with "motion" in theme.json. It holds a copy of the title bar, or nothing. Its animation-timing-function applies.',
    states: ['opening', 'closing'],
  },
  'window.title': { about: 'The title bar. Drag it to move the window.', states: ['active'], essential: true, template: { in: frame, once: true } },
  'window.icon': { about: 'The small icon in the title bar.', template: { in: frame } },
  'window.label': { about: 'The name in the title bar.', template: { in: frame } },
  'window.controls': { about: 'The group of window buttons.', template: { in: frame, once: true } },
  'window.tool': {
    about:
      'A button of an app window beside those three: help, settings, layout, new tab. It is a button too. When it gets tight these shrink first.',
    states: ['open', 'disabled'],
  },
  'window.button.minimise': { about: 'Minimises the window.', states: ['active', 'disabled'] },
  'window.button.maximise': { about: 'Maximises the window or puts it back.', states: ['active', 'maximised', 'disabled'] },
  'window.button.close': { about: 'Closes the window.', states: ['active', 'disabled'], essential: true },
  'window.menubar': {
    about: 'The menus of the page in this window. Orbis fills them. A page can bring its own, which stands where window.html has this bar.',
    template: { in: inWindows, once: true },
  },
  'window.toolbar': {
    about: 'Back, forward and the tools of the page. Orbis fills it. A page can bring its own, which stands where window.html has this bar.',
    template: { in: inWindows, once: true },
  },
  'window.address': {
    about: 'Where the page is. Empty Orbis fills it. With window.address.field inside it somebody can type or choose another place.',
    pieces: ['icon', 'label', 'field'],
    template: { in: frame, once: true },
  },
  'window.address.open': { about: 'The button at the end of window.address.field that shows every place.', states: ['open'] },
  'window.status': {
    about: 'The bar with facts about the page. Orbis fills it. A page can bring its own, which stands where window.html has this bar.',
    template: { in: inWindows, once: true },
  },
  'window.resize': { about: 'The corner that changes the size of the window.' },
  'window.body': { about: 'The contents of a window.', essential: true },
  'menubar.item': {
    about: 'One menu in the menu bar. Its words, and a menu inside it.',
    states: ['open', 'highlighted', 'disabled'],
    template: { in: inWindows, control: true, opens: 'menu' },
  },
  'toolbar.button': {
    about: 'One tool of a page, with an action or a menu inside it. [disabled] while it cannot be done.',
    states: ['selected', 'open', 'disabled'],
    pieces: ['icon', 'label'],
    template: { in: inWindows, control: true, attributes: ['action', 'target'], opens: 'menu' },
  },
  'toolbar.separator': { about: 'A line between tools.', template: { in: inWindows } },
  'status.cell': { about: 'One fact in the status bar.', template: { in: inWindows } },

  menu: { about: 'A drop-down or context menu. Inside a menu.item it is a submenu.', essential: true, template: { in: withMenus } },
  'menu.item': {
    about:
      'One line of a menu, with an action or a menu inside it. [submenu] holds a menu. off greys it, checked ticks it, [default] is the bold one a double click does.',
    states: ['highlighted', 'checked', 'disabled', 'danger', 'open', 'default', 'submenu'],
    kinds: ['default'],
    plain: true,
    pieces: ['icon', 'label', 'shortcut', 'tick'],
    essential: true,
    template: { in: withMenus, control: true, attributes: ['action', 'target', 'off', 'checked'], opens: 'menu' },
  },
  'menu.separator': { about: 'A line between the entries of a menu.', template: { in: withMenus } },
  tooltip: {
    about: 'The values at the pointer in a chart, and the help behind a question mark. Nothing else has one.',
    selectors: [':is([part~="tooltip"],.react-tooltip)'],
  },
  notification: {
    about: 'A message that appears by itself.',
    states: levels,
    pieces: ['icon', 'title', 'text', 'actions'],
    essential: true,
  },
  'notification.close': { about: 'Closes the message.', essential: true },
  question: {
    about: 'Something Orbis asks before it goes on. The theme decides its form, Orbis draws the answers.',
    states: ['danger', 'busy', 'uninstall'],
    pieces: ['icon', 'title', 'text', 'detail', 'actions'],
    essential: true,
  },
  dialog: {
    about:
      'A form in front of the page: title with its close button, text, body and actions, in this order. [add-link], [add-widget] and [install] say which one it is.',
    states: [...levels, 'add-link', 'add-widget', 'install'],
    pieces: ['icon', 'title', 'text', 'body', 'actions'],
    essential: true,
  },
  'dialog.close': { about: 'Closes the dialog.', essential: true },
  gallery: {
    about:
      'The panel beside Home while it is edited: everything that can be added, with a search field. The dialog [add-widget] has its title and items too.',
    pieces: ['title'],
    essential: true,
  },
  'gallery.item': {
    about: 'One tile, widget or app in it, with its name. The label is the name below a widget in [add-widget].',
    pieces: ['label'],
    essential: true,
  },
  'dialog.backdrop': { about: 'The shade between a dialog and what is behind it.' },

  button: {
    about:
      'Every ordinary button. kind="primary" is the main one. Round ones only show an icon and have their words in label. In a bar the one of the open page is [selected]. [wordless] are those of Orbis with an icon alone.',
    states: ['primary', 'danger', 'busy', 'disabled', 'open', 'selected', 'round', 'wordless'],
    kinds: ['round', 'primary'],
    plain: true,
    pieces: ['icon', 'label'],
    essential: true,
    template: { in: [...signedIn, 'startup', 'shutdown'], control: true, attributes: ['action', 'target', 'icon', 'label'] },
  },
  link: { about: 'A link in text.', essential: true },
  'link.drop': { about: 'The address that rises out of a link to another site. Hide it with display: none.' },
  field: { about: 'A text field.', states: ['invalid', 'disabled', 'readonly'], essential: true },
  'field.box': { about: 'The box around a password field and the button that shows the password. Set its border to 0 when the field has its own.' },
  select: {
    pieces: ['icon'],
    about:
      'A box that opens a list of choices. Its icon is the arrow. for="catalogue" by="category" or by="sort" changes what that list shows, by="server" the server.',
    states: ['open', 'invalid', 'disabled'],
    essential: true,
    template: { in: inPages, control: true, attributes: ['for', 'by'] },
  },
  checkbox: {
    about: 'A tick box. In a page it takes the action set-view or toggle-part and its words inside.',
    states: ['checked', 'mixed', 'invalid', 'disabled'],
    essential: true,
    template: { in: inPages, control: true, attributes: ['action', 'target'] },
  },
  radio: { about: 'One of several choices.', states: ['checked', 'invalid', 'disabled'], essential: true },
  switch: { about: 'An on or off switch.', states: ['checked', 'disabled'], pieces: ['thumb'], essential: true },
  slider: { about: 'A slider.', states: ['disabled'], essential: true },
  'slider.track': {
    about: 'The groove of a slider.',
    selectors: ['[part~="slider"]::-webkit-slider-runnable-track', '[part~="slider"]::-moz-range-track'],
  },
  'slider.thumb': { about: 'The knob of a slider.', selectors: ['[part~="slider"]::-webkit-slider-thumb', '[part~="slider"]::-moz-range-thumb'] },
  form: { about: 'A group of settings.' },
  'form.row': { about: 'One setting with its name, control and help.', states: ['invalid', 'disabled'] },
  'form.label': { about: 'The name of a setting.' },
  'form.hint': { about: 'The help below a setting.' },
  'form.help': { about: 'The question mark behind a name. What it says opens as a tooltip.' },
  'form.problem': { about: 'What is wrong with a setting.', essential: true },
  'form.actions': { about: 'Save, cancel and apply.', essential: true },

  choices: { about: 'A row of buttons of which one is on, such as Stable and Preview. Each is a button, the one that is on is [selected].' },
  'choices.mark': { about: 'What slides behind the chosen button or tab. Hide it to paint [selected] yourself.' },
  tab: { about: 'One tab.', states: ['selected', 'disabled'], pieces: ['icon', 'label'], essential: true },
  'tab.list': { about: 'The row of tabs. [side] is a column beside the panel.', states: ['side'], essential: true },
  'tab.panel': { about: 'What the chosen tab shows.', essential: true },
  table: { about: 'A table.' },
  'table.head': { about: 'The line with the names of the columns.' },
  'table.sort': { about: 'The name of a column that sorts the table.', states: ['selected', 'up', 'down', 'number'] },
  'table.cell': { about: 'One cell of a table. [number] stands at the right.', states: ['number'], pieces: ['icon', 'label'] },
  row: { about: 'One row of a table.', states: ['selected', 'warning', ...status] },
  list: { about: 'A list of entries.', template: { in: anywhere } },
  'list.item': {
    about: 'One entry of a list. In a <repeat selects> one click chooses it and two do its action.',
    states: ['selected', 'disabled', 'warning', ...status],
    pieces: item,
    template: { in: inPages, attributes: ['action', 'target'] },
  },
  chat: { about: 'A conversation with the assistant.' },
  'chat.question': { about: 'What the person asked.' },
  'chat.answer': { about: 'One answer.' },
  'chat.source': { about: 'Something that was looked at for the answer. [open] shows what was read there.', states: ['open', 'busy', 'disabled'] },
  'chat.reading': { about: 'What was read there.' },
  'chat.note': { about: 'A remark below an answer: stopped, or what went wrong.' },
  'chat.permission': {
    about: 'Orbis asks before anything is changed. Its words, facts and the two buttons are those of Orbis.',
    pieces: ['title', 'actions'],
    essential: true,
  },
  'chat.permission.facts': { about: 'What exactly would change, with access and effects.', essential: true },
  empty: { about: 'Shown when there is nothing to list.', template: { in: inPages } },
  'group.box': { about: 'A frame around things that belong together, with its title on the line.', pieces: ['title'], template: { in: inPages } },
  facts: { about: 'Names with their values, such as version and author.', pieces: ['name', 'value'] },
  status: {
    about: 'A short state, such as Running.',
    states: [...status, ...levels],
    pieces: ['icon', 'label'],
    template: { in: anywhere, attributes: ['tone'] },
  },
  loading: {
    about: 'What stands in place of a page or section until it is there. It only appears when that takes a while.',
    pieces: ['drawing', 'text'],
  },
  notice: { about: 'A remark inside a page.', states: levels, pieces: ['icon', 'title', 'text'] },
  progress: {
    about: 'A bar that fills up.',
    states: ['busy', 'paused', 'failed'],
    pieces: ['bar'],
    template: { in: anywhere, attributes: ['value'] },
  },
  meter: { about: 'A bar that shows how much is used.', states: ['warning', 'error'], pieces: ['bar', 'label'] },
  graph: { about: 'A chart over time.' },
  'graph.legend': { about: 'The names of the lines in a chart.' },
  code: { about: 'Text to copy, such as a command.' },
  log: { about: 'The output of an app or an operation.' },
  'log.line': { about: 'One line of output.' },
  divider: { about: 'A line between two things.', template: { in: anywhere } },
  scrollbar: { about: 'Scroll bars.', selectors: ['*::-webkit-scrollbar'] },
  'scrollbar.track': { about: 'The groove of a scroll bar.', selectors: ['*::-webkit-scrollbar-track'] },
  'scrollbar.thumb': { about: 'The piece of a scroll bar you drag.', selectors: ['*::-webkit-scrollbar-thumb'] },
  'scrollbar.button': { about: 'The arrows at the ends of a scroll bar.', selectors: ['*::-webkit-scrollbar-button'] },

  page: { about: 'The contents of an Orbis page.', essential: true },
  'page.header': { about: 'The heading of a page with its tools.', pieces: item },
  'page.actions': { about: 'The tools of a page.', template: { in: inPages } },
  'page.main': { about: 'The main column of a page.', essential: true, template: { in: inPages } },
  'page.side': {
    about: 'The column beside it with related tasks and places. toggle-part shows and hides it.',
    template: { in: inPages, once: true },
  },
  'page.detail': { about: 'The pane that shows the chosen entry beside a list.', essential: true },
  'side.group': {
    about: 'One box in the side column. With folds="name" its title folds it, and the browser remembers it.',
    states: ['open', 'folded'],
    pieces: ['title', 'body'],
    template: { in: inPages, attributes: ['folds'] },
  },
  'side.link': {
    about: 'One task or place in the side column.',
    states: ['disabled'],
    pieces: ['icon', 'label'],
    template: { in: inPages, control: true, attributes: ['action', 'target'] },
  },
  category: {
    about:
      'One category of a page as a card, line or icon, and the small counts at the top of the task panel. Style large type under one page or an own class.',
    states: ['selected', 'disabled'],
    pieces: item,
    essential: true,
  },
  app: { about: 'One app as a card, line or icon.', states: ['selected', 'warning', ...status], pieces: item, essential: true },
  section: { about: 'A titled part of a page.', pieces: ['icon', 'title'] },
  card: { about: 'A framed group of related things.', states: ['selected'], pieces: ['icon', 'title'], template: { in: anywhere } },

  widget: {
    about:
      'One widget as a tile. var(--tint) is its colour. Orbis hides widget.fold. A theme that shows it hides widget.body in [part="widget"][folded] too.',
    states: ['small', 'medium', 'large', 'stale', 'folded', ...levels],
    pieces: ['icon', 'title', 'detail', 'fold', 'body', 'note'],
  },
  'widget.header': {
    about: 'The heading of a widget. [caption] is one the widget did not write: only a theme with title bars shows it.',
    states: ['caption'],
    template: { in: inWidget, attributes: ['icon', 'detail', 'tint'] },
  },
  'widget.foot': { about: 'What stands at the bottom of a widget.', template: { in: inWidget } },
  group: {
    about: 'Blocks beside each other. [apart] puts the last one at the other edge.',
    states: ['apart'],
    kinds: ['apart'],
    plain: true,
    template: { in: anywhere },
  },
  columns: { about: 'Equal columns.', template: { in: anywhere } },
  column: { about: 'One of them, with a var(--tint) of its own.', template: { in: anywhere, attributes: ['tint'] } },
  name: { about: 'The name of what is shown.', template: { in: anywhere } },
  line: { about: 'One line of smaller text.', template: { in: anywhere } },
  fact: {
    about: 'A name with its value. Inside a gauge it is for the legend a theme may draw.',
    states: ['used', 'free'],
    kinds: ['used', 'free'],
    plain: true,
    pieces: ['label', 'value'],
    block: true,
    template: { in: anywhere, attributes: ['label'] },
  },
  icon: {
    about: 'An icon of Orbis, the logo of an app [app] or the mark of a provider [brand]. A mark and an icon of Orbis have the colour of text.',
    states: ['brand', 'app', ...levels, 'stopped'],
    pieces: ['mark'],
    block: true,
    template: { in: anywhere, attributes: ['icon', 'label', 'tint', 'tone', 'off'] },
  },
  value: {
    about: 'One large value.',
    states: levels,
    pieces: ['number', 'unit', 'detail'],
    block: true,
    template: { in: anywhere, attributes: ['value', 'unit', 'detail', ...tones] },
  },
  gauge: {
    about: 'How much of something. var(--value) goes from 0 to 100. A gauge inside a gauge is a second ring.',
    states: ['ring', 'arc', 'bar', 'fill', 'unknown', ...levels],
    kinds: ['ring', 'arc', 'bar', 'fill'],
    pieces: ['track', 'bar', 'drawing', 'icon', 'value'],
    block: true,
    template: { in: anywhere, attributes: ['value', 'full', 'icon', 'label', 'tint', ...tones] },
  },
  chart: {
    about:
      'Several numbers as a line or bars. var(--from) is where zero lies, from 0 to 100. A live line with step="2" moves 2 px to the left with every reading.',
    states: ['line', 'bars'],
    kinds: ['line', 'bars'],
    pieces: ['plot', 'line', 'curve', 'area', 'labels', 'label'],
    block: true,
    template: { in: anywhere, attributes: ['value', 'full', 'items', 'label', 'marked', 'first', 'middle', 'last', 'step', 'tint', ...tones] },
  },
  'chart.bar': {
    about: 'One bar. var(--value) is its height and var(--from) where it starts, both from 0 to 100.',
    states: ['marked', ...levels],
  },
  icons: {
    about: 'Several icons together.',
    states: ['row', 'grid', 'stack'],
    kinds: ['row', 'grid', 'stack'],
    pieces: ['more'],
    block: true,
    template: { in: anywhere, attributes: ['label'] },
  },
  clock: {
    about: 'The time where the viewer is.',
    states: ['dial', 'digits'],
    kinds: ['dial', 'digits'],
    pieces: ['drawing', 'hour', 'minute', 'second', 'time', 'date'],
    block: true,
    template: { in: anywhere },
  },

  login: { about: 'The sign-in page, also for the first account.', pieces: ['picture', 'title', 'text'] },
  'login.form': { about: 'The sign-in form.', states: ['busy'], essential: true },
  lane: { about: 'Memory Lane over the whole screen. Without a wallpaper it has the background colour.', pieces: ['title', 'text'] },
  'lane.moment': { about: 'One past desktop, with what was saved.', pieces: ['body'] },
  'lane.timeline': { about: 'The line of moments at its side.' },
  'lane.panel': { about: 'What opens over it: what a moment holds, its files and putting it back.', pieces: ['title', 'text', 'body', 'actions'] },
  power: { about: 'The box that asks to log out, restart or turn off.', essential: true },
  'power.title': { about: pieces.title, template: { in: ending } },
  'power.text': { about: pieces.text, template: { in: ending } },
  'power.choice': {
    about: 'One of its answers. In <repeat items="choices"> it does what its entry says.',
    states: ['highlighted', 'disabled'],
    pieces: item,
    essential: true,
    template: { in: ending, control: true, attributes: ['action'] },
  },
  startup: { about: 'What covers Orbis from signing in until it is ready.', pieces: ['icon', 'title', 'text'] },
  shutdown: { about: 'What covers Orbis when the session, the server or an update ends it.', pieces: ['icon', 'title', 'text'] },
  'power.wake': {
    about: 'Starts Orbis again. It is only there while Orbis is suspended, and Orbis gives it its name.',
    states: ['busy'],
    essential: true,
    template: { in: ['shutdown'], once: true, control: true },
  },
  skip: {
    about: 'Leads from a startup or shutdown screen to Sentinel. Orbis draws it when something failed or nothing happens any more.',
    essential: true,
  },
} as const satisfies Record<string, Part>;

type Named = typeof named;
type PieceOf<Name extends keyof Named> = Name extends string
  ? Named[Name] extends { pieces: readonly (infer Piece extends string)[] }
    ? `${Name}.${Piece}`
    : never
  : never;
export type PartName = keyof Named | PieceOf<keyof Named>;

/** Every part with its pieces. A piece of an essential part can be hidden: its name still reads it out. */
export const parts = Object.fromEntries(
  Object.entries<Part>(named).flatMap(([name, info]) => [
    [name, info],
    ...(info.pieces ?? []).map((piece): [string, Part] => [
      `${name}.${piece}`,
      {
        about: pieces[piece],
        ...(info.template && !info.block && { template: { in: info.template.in } }),
        ...(piece === 'icon' && ['widget', 'gauge'].includes(name) && { states: ['brand', 'app'] as const }),
        ...(piece === 'icon' && name === 'notification' && { states: ['app'] as const }),
      },
    ]),
  ]),
) as Record<PartName, Part>;
export const partInfo = (name: string): Part | undefined => (Object.hasOwn(parts, name) ? parts[name as PartName] : undefined);

export const presentation = {
  base: {
    about:
      'orbis keeps the whole current look of Orbis with its glass, bars and animations, and the theme only changes what it names. own starts plain. Choose orbis to change some pieces, such as the bars.',
    values: ['own', 'orbis'],
  },
  pages: {
    about:
      'Pages fill the space or open as windows, several at once. With page and a shell.html each page fills <slot name="windows"/>, one at a time.',
    values: ['page', 'window'],
  },
  categories: { about: 'How the categories of a page are shown and opened.', values: ['cards', 'list', 'icons', 'windows'], perPage: true },
  navigation: { about: 'The main navigation. A shell template may add more.', values: ['dock', 'taskbar', 'menubar', 'sidebar'] },
  launcher: { about: 'How apps and pages are found.', values: ['overlay', 'start-menu'] },
  dialogs: { about: 'Forms slide in or look like a window.', values: ['sheet', 'window'] },
  questions: {
    about:
      'How Orbis asks. dialog is in the middle, sheet at the lower edge, bar a line in the window that asks. balloon and inline open beside the button, and in the middle when there is none.',
    values: ['dialog', 'sheet', 'bar', 'balloon', 'inline'],
  },
  notifications: { about: 'Where messages appear: toast as today, balloon at the tray.', values: ['toast', 'balloon'] },
  home: { about: 'Home is a page, a window, or the desktop itself with icons.', values: ['page', 'window', 'desktop'] },
  tasks: {
    about:
      'Buttons of the taskbar: one for each window, or those of one page together once they no longer fit. For that taskbar.task needs a min-width.',
    values: ['single', 'grouped'],
  },
  windows: { about: 'Windows lie freely, or one fills the space at a time. Phones start with one.', values: ['free', 'single'] },
  saving: { about: 'Settings are saved as today, or with OK, Cancel and Apply in every window.', values: ['at-once', 'ok-cancel-apply'] },
  open: { about: 'Icons on the desktop open with one or two clicks. Touch always needs one.', values: ['click', 'double-click'] },
  switches: { about: 'How on and off is drawn.', values: ['switch', 'checkbox'] },
} as const;
export type PresentationName = keyof typeof presentation;
/** Accepted since the first engine, and drawn by nothing: templates and parts do it. */
export const idlePresentation: readonly PresentationName[] = ['navigation', 'launcher', 'dialogs', 'home', 'windows', 'saving', 'switches'];

const sequences = ['startup', 'shutdown'] as const;
const ask = ['question'] as const;
const ofApp = ['menu.app', 'page.app'] as const;
const onApp = ['page.app'] as const;
const ofWindow = ['menu.window'] as const;
const ofIcon = ['menu.icon'] as const;
const ofWidget = ['menu.widget'] as const;
const ofTask = ['progress'] as const;
export const taskStateNames = ['running', 'cancelling', 'done', 'cancelled', 'failed'] as const;

type Value = { type: ValueType; about: string; in?: readonly TemplateName[]; values?: readonly string[] };
/** Values for {braces}, if and progress. A theme gets the ones marked for its template, a widget asks for them in widget.json. */
export const data = {
  'server.name': { type: 'text', in: templateNames, about: 'The name of this server.' },
  'server.address': { type: 'text', in: themeOnly, about: 'The address this server is opened with.' },
  'server.version': { type: 'text', in: themeOnly, about: 'The version of Orbis.' },
  'user.name': { type: 'text', in: templateNames.filter((name) => name !== 'login'), about: 'The signed-in account.' },
  'clock.time': { type: 'time', in: templateNames, about: 'The time, in the format of the viewer.' },
  'clock.date': { type: 'date', in: templateNames, about: 'The date, in the format of the viewer.' },
  'page.title': { type: 'text', in: alone, about: 'The name of the open page.' },
  'page.icon': { type: 'image', in: alone, about: 'Its icon.' },
  'window.title': { type: 'text', in: ['window', 'menu.window'], about: 'The name of the page or app in the window.' },
  'window.icon': { type: 'image', in: frame, about: 'Its icon.' },
  'window.minimised': { type: 'flag', in: ofWindow, about: 'The window is minimised.' },
  'window.maximised': { type: 'flag', in: ofWindow, about: 'The window fills the space.' },
  'app.title': { type: 'text', in: ofApp, about: 'The name of the app this is about.' },
  'app.icon': { type: 'image', in: ofApp, about: 'Its logo.' },
  'app.status': { type: 'text', in: ofApp, about: 'What it is doing, such as running or stopped.' },
  'app.state': { type: 'text', in: ofApp, about: 'The same in words, "Not installed" for an app of the store.' },
  'app.category': { type: 'text', in: ofApp, about: 'Its first category.' },
  'app.version': { type: 'text', in: ofApp, about: 'The version that is installed.' },
  'app.running': { type: 'flag', in: ofApp, about: 'It runs.' },
  'app.stopped': { type: 'flag', in: ofApp, about: 'It is stopped.' },
  'app.update': { type: 'flag', in: ofApp, about: 'It has an update.' },
  'app.busy': { type: 'flag', in: ofApp, about: 'Orbis is installing, updating, backing up or changing it now.' },
  'app.step': { type: 'text', in: ofApp, about: 'What Orbis is doing with it now, for example "Downloading images". Absent otherwise.' },
  'app.percent': { type: 'percent', in: ofApp, about: 'How far that is. Absent while it is not known.' },
  'app.pinned': { type: 'flag', in: ofApp, about: 'The account has pinned it.' },
  'app.desktop': { type: 'flag', in: ['menu.app'], about: 'Its icon stands on the desktop.' },
  'app.here': { type: 'flag', in: ['menu.app'], about: 'The menu belongs to its icon on the desktop.' },
  'icon.title': { type: 'text', in: ofIcon, about: 'The name of the icon this is about.' },
  'icon.count': {
    type: 'number',
    in: ofIcon,
    about:
      'How many icons this is about. With more than one, open-icon and delete-icon or restore-icon work on all of them, and what does not fit all is left out.',
  },
  'icon.fixed': { type: 'flag', in: ofIcon, about: 'It opens a page of Orbis, so it always stays on the desktop. With several, one of them does.' },
  'icon.bin': { type: 'flag', in: ofIcon, about: 'It is the Recycle Bin.' },
  'icon.removed': { type: 'flag', in: ofIcon, about: 'It lies in the Recycle Bin.' },
  'widget.title': { type: 'text', in: ofWidget, about: 'The name of the widget this is about.' },
  'widget.sizes': { type: 'number', in: ofWidget, about: 'How many sizes it has.' },
  'bin.full': { type: 'flag', in: themeOnly, about: 'Icons lie in the Recycle Bin.' },
  'bin.selected': { type: 'number', in: ['page.bin'], about: 'How many of them somebody has chosen. restore-icon puts all of these back.' },
  'bin.count': { type: 'number', in: themeOnly, about: 'How many icons lie in the Recycle Bin.' },
  'app.openable': { type: 'flag', in: ofApp, about: 'It runs and has a page to open.' },
  'app.detail': { type: 'text', in: onApp, about: 'What it is, in one line.' },
  'app.latest': { type: 'text', in: onApp, about: 'The version it can be updated to. Absent when it is current.' },
  'app.author': { type: 'text', in: onApp, about: 'Who made it.' },
  'app.source': { type: 'text', in: onApp, about: 'The store it comes from.' },
  'app.address': { type: 'text', in: onApp, about: 'Where it opens. Absent while it does not run.' },
  'app.installed': { type: 'flag', in: onApp, about: 'It is installed. Without it this page shows an app of the store.' },
  'window.address': { type: 'text', in: frame, about: 'Where the page is, for example Settings › Security.' },
  'question.title': { type: 'text', in: ask, about: 'What is asked.' },
  'question.text': { type: 'text', in: ask, about: 'The explanation. Can be absent.' },
  'question.from': { type: 'text', in: ask, about: 'The window that asks, for example Settings. Can be absent.' },
  'question.danger': { type: 'flag', in: ask, about: 'Data or access can be lost.' },
  'question.sign': { type: 'text', in: ask, values: ['question', 'warning', 'info'], about: 'Which sign belongs to it.' },
  'question.icon': { type: 'image', in: ask, about: 'The picture of that sign, message.question, message.warning or message.info in "icons".' },
  'power.target': {
    type: 'text',
    in: themeOnly,
    values: ['orbis', 'server'],
    about: 'What restart and turn-off act on. An operator chooses it in Settings, Orbis is the default.',
  },
  'power.title': {
    type: 'text',
    in: themeOnly,
    about: 'A true title: Turn off Orbis, Turn off this server, or Log out for an account that may do no more.',
  },
  'power.text': { type: 'text', in: themeOnly, about: 'Whether the apps keep running, in one sentence.' },
  'choice.detail': { type: 'text', in: ['power'], about: 'What the choice in <slot name="choice"/> does.' },
  'task.title': { type: 'text', in: ofTask, about: 'What is being done, for example "Installing Jellyfin". The window has the same name.' },
  'task.name': { type: 'text', in: ofTask, about: 'The name of the app.' },
  'task.icon': { type: 'image', in: ofTask, about: 'Its logo.' },
  'task.action': {
    type: 'text',
    in: ofTask,
    values: ['install', 'update', 'uninstall', 'backup', 'restore'],
    about: 'Which operation it is.',
  },
  'task.state': { type: 'text', in: ofTask, values: taskStateNames, about: 'How it stands. The window stays after the last three.' },
  'task.busy': { type: 'flag', in: ofTask, about: 'It goes on. Without it, it is over, whichever way.' },
  'task.step': { type: 'text', in: ofTask, about: 'What is happening now, for example "Downloading images". Absent once it is over.' },
  'task.percent': { type: 'percent', in: ofTask, about: 'Real progress. Absent while it is not known, and progress is [busy] then.' },
  'task.text': { type: 'text', in: ofTask, about: 'How it ended: one short sentence, or the reason of a failure, which can be long. Absent before.' },
  'task.openable': { type: 'flag', in: ofTask, about: 'It worked, and the app can be opened now.' },
  'login.first': { type: 'flag', in: ['login'], about: 'Nobody has an account yet, and the form makes the first one.' },
  'session.reason': {
    type: 'text',
    in: sequences,
    values: ['logon', 'logout', 'suspend', 'off', 'restart', 'reconnect', 'update', 'update-undone'],
    about: 'Why Orbis starts or ends. reconnect: Orbis does not answer, and the page waits for it. A theme without a place for it shows restart.',
  },
  'session.after-restart': { type: 'flag', in: sequences, about: 'Orbis was started since this browser last saw it.' },
  'session.over': { type: 'flag', in: ['shutdown'], about: 'It has happened: Orbis is suspended or off. The screen stays until Orbis is back.' },
  'session.waking': { type: 'flag', in: ['shutdown'], about: 'Orbis is suspended and starts again now. Absent before and after that did not work.' },
  'session.target': { type: 'text', in: ['shutdown'], values: ['orbis', 'server'], about: 'What is suspended, turned off or restarted.' },
  'session.step': { type: 'text', in: sequences, about: 'What is happening now, in words.' },
  'session.progress': { type: 'percent', in: sequences, about: 'Real progress. Absent while it is not known.' },
  'session.problem': { type: 'text', in: sequences, about: 'Why an update was undone, or why it takes longer.' },
  'session.failed': { type: 'flag', in: sequences, about: 'Orbis has stopped trying. Without it Orbis still waits, also beside a problem.' },
  'sounds.on': { type: 'flag', in: themeOnly, about: 'Sounds are on in this browser. toggle-sounds changes it.' },
  'updates.checking': { type: 'flag', in: inUpdates, about: 'Orbis is looking for updates now.' },
  'assistant.ready': {
    type: 'flag',
    in: themeOnly,
    about: 'The assistant can be used: an AI tool is connected and allowed. Without it open-assistant leads to where one is connected.',
  },
  'assistant.title': { type: 'text', in: ['page.assistant'], about: 'The first question of this conversation. Absent before it.' },
  'assistant.working': { type: 'flag', in: ['page.assistant'], about: 'An answer is being written, or Orbis is doing something for it.' },
  'assistant.model': { type: 'text', in: ['page.assistant'], about: 'The model that answers.' },
  'assistant.company': { type: 'text', in: ['page.assistant'], about: 'The company the questions and what is looked up go to.' },
  'search.text': { type: 'text', in: ['page.search'], about: 'What was typed. Absent while the line is empty.' },
  'search.count': { type: 'number', in: ['page.search'], about: 'How many results there are.' },
  'page.view': { type: 'text', in: inPages, about: 'The view chosen with set-view, kept in this browser. "default" until somebody chooses.' },
  'cpu.live': { type: 'series', in: inPages, about: 'Processor use in percent, one number per second, up to the last 4 minutes.' },
  'memory.live': { type: 'series', in: inPages, about: 'Memory use in percent, the same way.' },
  'download.live': { type: 'series', in: inPages, about: 'Incoming traffic in bytes per second, the same way.' },
  'upload.live': { type: 'series', in: inPages, about: 'Outgoing traffic in bytes per second, the same way.' },
  'cpu.model': { type: 'text', in: inPages, about: 'The name of the processor.' },
  'cpu.speed': { type: 'text', in: inPages, about: 'Its clock now, for example 3.40 GHz.' },
  'cpu.cores': { type: 'number', in: inPages, about: 'Logical processors.' },
  'memory.free': { type: 'bytes', in: inPages, about: 'Memory that programs can still get.' },
  'swap.used': { type: 'bytes', in: inPages, about: 'Swap in use. Absent without swap.' },
  'swap.total': { type: 'bytes', in: inPages, about: 'Size of the swap. Absent without swap.' },
  'processes.count': { type: 'number', in: inPages, about: 'Processes on the server.' },
  'containers.count': { type: 'number', in: inPages, about: 'Containers that run.' },
  'cpu.percent': { type: 'percent', about: 'Processor use.' },
  'cpu.history': { type: 'series', about: 'Processor use of the last half hour in percent, one number per minute.' },
  'memory.percent': { type: 'percent', about: 'Memory use.' },
  'memory.history': { type: 'series', about: 'Memory use of the last half hour in percent, one number per minute.' },
  'memory.used': { type: 'bytes', about: 'Memory in use.' },
  'memory.total': { type: 'bytes', about: 'Memory installed.' },
  'storage.percent': { type: 'percent', about: 'Use of the main disk.' },
  'storage.used': { type: 'bytes', about: 'Space used on the main disk.' },
  'storage.free': { type: 'bytes', about: 'Space left on the main disk.' },
  'storage.total': { type: 'bytes', about: 'Size of the main disk.' },
  'network.download': { type: 'rate', about: 'Incoming traffic now.' },
  'network.upload': { type: 'rate', about: 'Outgoing traffic now.' },
  'download.history': { type: 'series', about: 'Incoming traffic of the last half hour in bytes per second, one number per minute.' },
  'upload.history': { type: 'series', about: 'Outgoing traffic of the last half hour in bytes per second, one number per minute.' },
  'battery.percent': { type: 'percent', about: 'Battery level. Absent without a battery.' },
  'battery.charging': { type: 'flag', about: 'The battery is charging.' },
  'uptime.seconds': { type: 'duration', about: 'Time since the server started.' },
  'apps.running': { type: 'number', about: 'Apps running now.' },
  'apps.installed': { type: 'number', about: 'Installed apps.' },
  'apps.attention': { type: 'number', about: 'Apps that are stopped, not healthy or have an update.' },
  'apps.failing': { type: 'number', about: 'Apps that were started but do not run, or are not healthy. Absent when Docker does not answer.' },
  'updates.available': { type: 'number', about: 'Apps and Orbis with an update.' },
  'updates.orbis': { type: 'flag', about: 'Orbis itself has an update.' },
  'updates.system': { type: 'number', about: 'System packages with an update. Absent when it is not known.' },
  'tasks.running': { type: 'number', about: 'Operations in progress.' },
  'tasks.failed': { type: 'number', about: 'Operations of the last day that failed.' },
  'ai.today': {
    type: 'number',
    about: 'Tokens Claude Code and Codex used on this server today. What they read again from their cache is not counted.',
  },
  'ai.week': { type: 'number', about: 'Tokens they used in the last 7 days, counted the same way.' },
  'ai.left': { type: 'percent', about: 'What is left of the limit that runs out first. Absent when no limit is known.' },
  'ai.resets': { type: 'duration', about: 'Time until that limit starts again.' },
  'ai.days': { type: 'series', about: 'Tokens of each of the last 7 days, today last.' },
} as const satisfies Record<string, Value>;
export type DataName = keyof typeof data;
/** Without `in` a value belongs to everything that shows after signing in. */
export const valueInfo = (name: string): Value | undefined => (Object.hasOwn(data, name) ? data[name as DataName] : undefined);
export const belongsTo = (entry: object, template: TemplateName) =>
  ('in' in entry ? (entry.in as readonly TemplateName[]) : signedIn).includes(template);
/** What a widget may ask for. */
export const widgetData = (Object.keys(data) as DataName[]).filter((name) => belongsTo(data[name], 'widget'));

const appFields = {
  title: 'text',
  icon: 'image',
  status: 'text',
  state: 'text',
  detail: 'text',
  category: 'text',
  version: 'text',
  new: 'flag',
  update: 'flag',
  pinned: 'flag',
  running: 'flag',
  busy: 'flag',
  step: 'text',
  percent: 'percent',
} as const;
/** Lists for <repeat>. Inside one, its fields are used by their short name: {title}. */
export const lists = {
  windows: {
    about: 'Open windows, in the order they were opened. count is only there for several in one button, which "tasks": "grouped" allows.',
    limit: 40,
    fields: { title: 'text', icon: 'image', count: 'number' },
  },
  choices: {
    about: 'What this account can choose: log out, suspend Orbis, restart and turn off the server.',
    in: ['power'],
    limit: 8,
    fields: { title: 'text', icon: 'image', detail: 'text' },
  },
  pages: { about: 'The Orbis pages.', limit: 12, fields: { title: 'text', icon: 'image', detail: 'text' } },
  apps: {
    about: 'Installed apps that can be opened.',
    limit: 60,
    fields: { ...appFields, level: 'level', off: 'flag' },
  },
  results: {
    about: 'What search.field finds. The last one asks Orbis what was typed.',
    limit: 40,
    fields: { title: 'text', icon: 'image', detail: 'text' },
  },
  pinned: {
    about:
      'Apps the account has pinned. As icons of the desktop they come with every app installed since this look was first used, and without the ones in the Recycle Bin.',
    limit: 200,
    fields: appFields,
  },
  bin: {
    about: 'The icons in the Recycle Bin, the latest first.',
    in: inPages,
    limit: 500,
    fields: { title: 'text', icon: 'image', detail: 'text', category: 'text', deleted: 'date' },
  },
  frequent: { about: 'Apps opened in this browser, the latest first.', limit: 20, fields: appFields },
  categories: {
    about: 'Categories that have an installed app. In a page the categories of that page, to open with open-page.',
    limit: 40,
    fields: { title: 'text', icon: 'image', count: 'number', detail: 'text' },
  },
  links: { about: 'External links.', limit: 60, fields: { title: 'text', icon: 'image', detail: 'text' } },
  attention: { about: 'Apps that need attention, and why.', limit: 20, fields: { title: 'text', icon: 'image', reason: 'text' } },
  updates: { about: 'What can be updated.', limit: 30, fields: { title: 'text', icon: 'image', version: 'text' } },
  tasks: {
    about: 'The latest operations, newest first.',
    limit: 20,
    fields: { title: 'text', icon: 'image', status: 'text', level: 'level', time: 'time' },
  },
  working: {
    about: 'What Orbis is doing now: {title} is "Update", {name} is what it is about. {percent} is only there while Orbis knows it.',
    limit: 10,
    fields: { title: 'text', name: 'text', icon: 'image', step: 'text', percent: 'percent' },
  },
  cores: {
    about: 'Logical processors.',
    in: inPages,
    limit: 256,
    fields: { title: 'text', percent: 'percent', live: 'series' },
  },
  processes: {
    about: 'The processes that use the most. {cpu} is the share of the whole processor.',
    in: inPages,
    limit: 60,
    fields: { title: 'text', pid: 'number', cpu: 'percent', memory: 'bytes' },
  },
  containers: {
    about: 'Containers. {app} is the app one belongs to.',
    in: inPages,
    limit: 200,
    fields: { title: 'text', app: 'text', icon: 'image', cpu: 'percent', memory: 'bytes', status: 'text', state: 'text' },
  },
  running: {
    about: 'Apps that are started, with what their containers use together.',
    in: inPages,
    limit: 200,
    fields: { ...appFields, cpu: 'percent', memory: 'bytes' },
  },
  network: {
    about: 'Network adapters. {percent} is how much of its speed is used.',
    in: inPages,
    limit: 32,
    fields: { title: 'text', percent: 'percent', speed: 'text', received: 'rate', sent: 'rate', state: 'text', live: 'series' },
  },
  sensors: { about: 'Temperatures.', in: inPages, limit: 64, fields: { title: 'text', temperature: 'temperature', detail: 'text' } },
  catalogue: {
    about:
      'Every app of the stores this server uses. {state} is "Installed" for the ones that are here, {busy}, {step} and {percent} say how an installation goes on.',
    in: inPages,
    limit: 2000,
    fields: {
      title: 'text',
      icon: 'image',
      detail: 'text',
      category: 'text',
      source: 'text',
      state: 'text',
      installed: 'flag',
      added: 'date',
      busy: 'flag',
      step: 'text',
      percent: 'percent',
    },
  },
  servers: {
    about: 'This server and the paired ones.',
    in: inPages,
    limit: 40,
    fields: { title: 'text', address: 'text', state: 'text', here: 'flag' },
  },
  disks: {
    about: 'Disks of the server, the main one first.',
    limit: 16,
    fields: { title: 'text', percent: 'percent', used: 'bytes', free: 'bytes', total: 'bytes' },
  },
  'ai-tools': {
    about: 'Claude Code and Codex. A limit that is not known is absent.',
    limit: 8,
    fields: {
      title: 'text',
      icon: 'image',
      today: 'number',
      week: 'number',
      sessionLeft: 'percent',
      sessionResets: 'duration',
      weekLeft: 'percent',
      weekResets: 'duration',
      days: 'series',
      note: 'text',
    },
  },
} as const satisfies Record<string, { about: string; in?: readonly TemplateName[]; limit: number; fields: Record<string, ValueType> }>;
export type ListName = keyof typeof lists;

/** Lists only a theme can show. A widget can stand where there are no windows and no search. */
export const shellLists: readonly ListName[] = [
  'choices',
  'windows',
  'pages',
  'results',
  'pinned',
  'frequent',
  'categories',
  'links',
  'cores',
  'processes',
  'containers',
  'running',
  'network',
  'sensors',
  'catalogue',
  'servers',
  'bin',
];
/** Lists whose entries are apps. An action for an app needs no target inside them. */
export const appLists: readonly string[] = ['apps', 'pinned', 'frequent', 'running'];
/** What an action needs, and the lists whose entries are just that. */
export const targetLists: Record<string, readonly string[]> = {
  app: [...appLists, 'catalogue'],
  link: ['links'],
  server: ['servers'],
  task: ['tasks'],
  icon: ['bin'],
  'page or module': ['pages', 'categories'],
};

/** Everything a click may do. Orbis asks for confirmation wherever a person would be asked too. */
export const actions = {
  'open-page': { target: 'page or module', about: 'Opens a page, or one of its categories.' },
  'open-app': { target: 'app', about: 'Opens an installed app the way the account chose.' },
  'open-app-tab': { target: 'app', about: 'Opens it in a new tab of the browser.' },
  'open-app-beside': { target: 'app', about: 'Opens it in one half of the screen, beside another app.' },
  'open-app-full': { target: 'app', about: 'Opens it in a window that fills the space.' },
  'reload-app': { target: 'app', about: 'Loads an open app again.' },
  'copy-app-address': { target: 'app', about: 'Copies the address of an app.' },
  'app-details': { target: 'app', about: 'Shows everything about an app.' },
  'app-settings': { target: 'app', about: 'Opens the settings of an app.' },
  'app-logs': { target: 'app', about: 'Shows the logs of an app.' },
  'app-backups': { target: 'app', about: 'Shows the backups of an app.' },
  'start-app': { target: 'app', about: 'Starts an installed app.' },
  'stop-app': { target: 'app', about: 'Stops an installed app after a question.' },
  'restart-app': { target: 'app', about: 'Restarts an app after a question.' },
  'update-app': { target: 'app', about: 'Updates an app after showing what changes.' },
  'uninstall-app': { target: 'app', about: 'Removes an app after a question.' },
  'pin-app': { target: 'app', about: 'Pins an app.' },
  'unpin-app': { target: 'app', about: 'Takes the pin away.' },
  'install-app': { target: 'app', about: 'Asks for the options of an app of the store and installs it.' },
  'add-app': { target: null, about: 'Adds an app that is in no store.' },
  'add-link': { target: null, about: 'Adds an external link.' },
  'open-link': { target: 'link', about: 'Opens an external link in a new tab. Only inside <repeat items="links">.' },
  search: { target: null, about: 'Opens the search: the window of page.search.html, or without that file a panel over everything.' },
  'open-assistant': {
    target: null,
    about: 'Opens the assistant, which says how to connect an AI tool while there is none. The control is not there for an account that may not ask.',
  },
  'new-conversation': { target: null, in: ['page.assistant'], about: 'Starts again with an empty conversation. [disabled] while it is empty.' },
  'stop-answer': { target: null, in: ['page.assistant'], about: 'Stops the answer. [disabled] while none is written.' },
  'log-out': { target: null, about: 'Ends the session.' },
  'switch-mode': { target: null, about: 'Changes between light and dark.' },
  power: { target: null, about: 'Asks whether to log out, restart or turn off, in the box of power.html if there is one.' },
  'suspend-orbis': { target: null, about: 'Pauses Orbis to free memory, after a question in Sentinel. Apps keep running.' },
  'restart-server': { target: null, about: 'Restarts the server, after a question in Sentinel.' },
  'turn-off-server': { target: null, about: 'Turns the server off, after a question in Sentinel.' },
  'restart-orbis': { target: null, about: 'Restarts Orbis alone, after a question in Sentinel. The server and its apps stay on.' },
  'turn-off-orbis': { target: null, about: 'Turns Orbis alone off, after a question in Sentinel. The server and its apps stay on.' },
  restart: { target: null, in: ending, about: 'Restarts what power.target names. Prefer it here to restart-orbis and restart-server.' },
  'turn-off': { target: null, in: ending, about: 'Turns off what power.target names. Prefer it here to turn-off-orbis and turn-off-server.' },
  'confirm-choice': { target: null, in: ['power'], about: 'Does what <slot name="choice"/> shows.' },
  cancel: { target: null, in: ['power'], about: 'Closes this box.' },
  'orbis-look': {
    target: null,
    about:
      'Goes back to the look of Orbis. Always reachable, also when no template places it. With it in menu.desktop.html, pressing Esc three times no longer offers the way back.',
  },
  'open-sentinel': { target: null, about: 'Opens Sentinel. Always reachable, also when no template places it.' },
  'show-desktop': { target: null, about: 'Minimises every window, or brings them back.' },
  'cascade-windows': { target: null, about: 'Lays the open windows on top of each other, each a little further down.' },
  'tile-windows-down': { target: null, about: 'Puts the open windows below each other.' },
  'tile-windows-across': { target: null, about: 'Puts the open windows beside each other.' },
  'minimise-window': { target: null, about: 'Minimises this window.' },
  'maximise-window': { target: null, about: 'Lets this window fill the space.' },
  'restore-window': { target: null, about: 'Gives this window its size back, or brings it back.' },
  'close-window': { target: null, about: 'Closes this window.' },
  refresh: { target: null, about: 'Reads everything on this page again. On the desktop, everywhere.' },
  go: { target: null, in: frame, about: 'Opens what stands in window.address.field. [disabled] until something is typed there.' },
  'go-back': { target: null, in: inWindows, about: 'Shows what this window showed before.' },
  'go-forward': { target: null, in: inWindows, about: 'Goes forward again.' },
  'go-up': { target: null, in: inWindows, about: 'Opens the page above: from a category its page, from a page Home.' },
  'set-view': {
    target: 'view',
    in: inPages,
    about: 'Shows this page another way. The target is a name of your own, <if data="page.view" is="..."> draws it. "default" goes back.',
  },
  'toggle-part': { target: 'part', in: inPages, about: 'Shows or hides a part of this page: page.side.' },
  'check-updates': { target: null, in: inUpdates, about: 'Looks for updates of everything now. [disabled] while it looks.' },
  'update-all-apps': { target: null, about: 'Updates every app that has an update, after a question.' },
  'task-details': {
    target: 'task',
    about: 'Shows an operation with everything it wrote. Only inside <repeat items="tasks">, and in progress.html for the operation of its window.',
  },
  'cancel-task': {
    target: null,
    in: ofTask,
    about: 'Cancels the operation. [disabled] while it cannot stop, and not there when it never can.',
  },
  'sort-icons': {
    target: 'order',
    in: onDesktop,
    about: 'Orders the desktop icons of apps: name, type, or default for the order they were pinned in.',
  },
  'add-widget': {
    target: null,
    in: onDesktop,
    about: 'Shows every widget that can stand on the desktop, to add one. Not there without <slot name="widgets"/> in shell.html.',
  },
  'size-widget': {
    target: 'size',
    in: ofWidget,
    about: 'Gives this widget another size: small, medium or large. Ticked for the one it has, and not there for one it does not have.',
  },
  'refresh-widget': { target: null, in: ofWidget, about: 'Reads this widget again. Not there when it reads nothing from the server.' },
  'remove-widget': { target: null, in: ofWidget, about: 'Takes this widget off the desktop. Home and the widget itself stay.' },
  'open-icon': { target: null, in: ofIcon, about: 'Opens what this icon stands for.' },
  'show-icon': { target: 'icon', in: ['menu.app'], about: 'Puts the icon of this app on the desktop. In menu.app it can stand for pin-app.' },
  'delete-icon': {
    target: 'icon',
    in: ['menu.app', 'menu.icon'],
    about: 'Moves this icon from the desktop to the Recycle Bin after a question. The app stays installed. In menu.app it can stand for unpin-app.',
  },
  'restore-icon': { target: 'icon', in: ['menu.icon', 'page.bin'], about: 'Puts an icon back where it was on the desktop.' },
  'restore-all-icons': { target: null, in: ['page.bin'], about: 'Puts every icon back. [disabled] while the Recycle Bin is empty.' },
  'empty-bin': {
    target: null,
    in: ['menu.icon', 'page.bin'],
    about: 'Forgets the icons in the Recycle Bin after a question. No app is uninstalled. [disabled] while it is empty.',
  },
  'toggle-sounds': { target: null, about: 'Turns the sounds on or off for this browser.' },
  'open-server': { target: 'server', about: 'Opens a paired server. Only inside <repeat items="servers">.' },
} as const satisfies Record<string, { target: string | null; in?: readonly TemplateName[]; about: string }>;
export type ActionName = keyof typeof actions;
/** What the box of power.html is there for. */
export const endings = ['log-out', 'suspend-orbis', 'restart', 'turn-off'] as const satisfies readonly ActionName[];
export type Ending = (typeof endings)[number];
/** Orbis itself is not there while these templates show, so nothing else would work. */
export const sessionActions: readonly ActionName[] = ['open-sentinel'];

export const slots = {
  windows: { in: ['shell'], required: true, about: 'The space where windows open and pages are shown.' },
  tray: { in: ['shell', ...alone], required: false, about: 'Status controls Orbis adds by itself.' },
  search: { in: ['topbar'], required: false, about: 'The search field of Orbis, which grows into the results and Ask Orbis where it stands.' },
  dots: {
    in: alone,
    required: false,
    about: 'The dotted display of Orbis: the time, now and then the weather, and how far a task is. It fills the element around it.',
  },
  widgets: {
    in: ['shell'],
    required: false,
    about:
      'Gives the desktop widgets that can be moved, each in a desktop.widget. They stand under every window and never on an icon. Put it before desktop.icons. Without it the desktop has none.',
  },
  apps: { in: ['start'], required: false, about: 'The searchable list of apps.' },
  programs: { in: ['start'], required: false, about: 'A start.folder for every category of installed apps. It can stand inside a start.flyout.' },
  questions: { in: ['window'], required: false, about: 'Where a question in a bar stands. Without it that is above the page.' },
  messages: {
    in: ['shell'],
    required: false,
    about: 'Where messages appear, when the theme wants a place of its own for them: the element around it, which needs a width and a height.',
  },
  choice: { in: ['power'], required: false, about: 'A select with everything in the list choices, for a box with OK.' },
  answers: { in: ['question'], required: true, about: 'The answers, and the field for the name where one has to be typed. Orbis draws them.' },
  page: { in: ['window'], required: true, about: 'The page or app of the window.' },
  form: { in: ['login'], required: true, about: 'The sign-in form. Orbis draws it with all its steps.' },
  more: {
    in: inPages,
    required: false,
    about: 'Everything of the page the template does not place, inside a menu one line for each. Orbis adds it at the end when it is missing.',
  },
} as const satisfies Record<string, { in: readonly TemplateName[]; required: boolean; about: string }>;
export type SlotName = keyof typeof slots;

/** The few values that colour everything, also the pieces a theme never mentions. */
export const tokens = {
  accent: { type: 'colour', about: 'Links, selection and the main button.' },
  ink: { type: 'colour', about: 'Text.' },
  muted: { type: 'colour', about: 'Less important text.' },
  surface: { type: 'colour', about: 'Pages, cards, menus and dialogs.' },
  chrome: { type: 'colour', about: 'Bars.' },
  background: { type: 'colour', about: 'Behind everything, when there is no wallpaper.' },
  line: { type: 'colour', about: 'Borders and dividers.' },
  danger: { type: 'colour', about: 'Errors and destructive buttons.' },
  warning: { type: 'colour', about: 'Things that need attention.' },
  success: { type: 'colour', about: 'Running, finished and healthy.' },
  focus: { type: 'colour', about: 'The ring around the control that has the keyboard.' },
  'graph-1': { type: 'colour', about: 'The first line of a chart.' },
  'graph-2': { type: 'colour', about: 'The second line of a chart.' },
  'graph-3': { type: 'colour', about: 'The third line of a chart.' },
  'graph-4': { type: 'colour', about: 'The fourth line of a chart.' },
  radius: { type: 'length', minimum: 0, maximum: 32, about: 'Rounded corners, in pixels.' },
  'font-size': { type: 'length', minimum: 11, maximum: 20, about: 'Size of ordinary text, in pixels.' },
  font: { type: 'font', about: 'A font family: system-ui, serif, monospace or a .woff2 file in assets.' },
  glass: { type: 'flag', about: 'false removes blur and transparency.' },
} as const satisfies Record<string, { type: 'colour' | 'length' | 'font' | 'flag'; about: string; minimum?: number; maximum?: number }>;
export type TokenName = keyof typeof tokens;

/** Set by Orbis for the screen it is on. A theme uses them as var(--hairline) and cannot change them. */
export const shellValues = {
  hairline: 'The thinnest sharp line on this screen, for borders.',
  'text-scale': 'The text size a person chose, 1 is normal. Multiply sizes in pixels: calc(13px * var(--text-scale)).',
  'safe-top': 'Space the notch or status bar of a phone takes at the top. 0 elsewhere.',
  'safe-right': 'The same on the right.',
  'safe-bottom': 'The same at the bottom.',
  'safe-left': 'The same on the left.',
  value: 'How much, from 0 to 100, on gauge and chart.bar with everything inside them. width: calc(var(--value) * 1%).',
  step: 'How many readings a live chart has had, one more each second. A grid moves with it: background-position-x: calc(var(--step) * -2px).',
  from: 'Where a chart.bar starts, and where zero lies in a chart, from 0 to 100. 0 unless some numbers are negative.',
  tint: 'The colour of a widget, column, gauge, chart or icon: chosen by the widget, or that of a provider.',
  'notice-tail':
    'How far the tasks icon in the tray is from the right edge of the space for windows, for the tail of a balloon. Not there when that icon does not show.',
  hour: 'The angle of the hour hand on clock, from 0 to 360. transform: rotate(calc(var(--hour) * 1deg)).',
  minute: 'The same for the minute hand.',
  second: 'The same for the second hand.',
} as const;

/** What <part name="icon"> and icon="..." can show, beside the logo of an app or the mark of a provider. A theme replaces one as "widget.power". */
export const widgetIcons = [
  'processor',
  'memory',
  'disk',
  'network',
  'apps',
  'updates',
  'tasks',
  'clock',
  'ai',
  'power',
  'sun',
  'moon',
  'cloud',
  'rain',
  'snow',
  'wind',
  'temperature',
  'water',
  'fire',
  'leaf',
  'battery',
  'plug',
  'car',
  'train',
  'bike',
  'plane',
  'home',
  'location',
  'calendar',
  'bell',
  'mail',
  'chat',
  'phone',
  'people',
  'heart',
  'star',
  'play',
  'music',
  'film',
  'book',
  'picture',
  'game',
  'download',
  'upload',
  'speed',
  'wifi',
  'world',
  'server',
  'container',
  'backup',
  'code',
  'money',
  'cart',
  'chart',
  'shield',
  'lock',
  'bin',
  'recycle',
  'tools',
  'alert',
  'check',
  'next',
] as const;
export type WidgetIcon = (typeof widgetIcons)[number];
export const widgetTints = ['blue', 'teal', 'green', 'yellow', 'orange', 'red', 'pink', 'purple', 'grey'] as const;
export type WidgetTint = (typeof widgetTints)[number];

/** Icons a folder may replace: the pages, their modules and the window and bar controls. */
export const iconNames: readonly string[] = [
  ...pages.map((page) => `page.${page}`),
  ...Object.keys(modules),
  'start',
  'app',
  'window.minimise',
  'window.maximise',
  'window.restore',
  'window.close',
  'window.back',
  'window.forward',
  'window.refresh',
  'log-out',
  'suspend',
  'restart',
  'power',
  'search',
  'settings',
  'updates',
  'tasks',
  'connection',
  'servers',
  'folder',
  'battery',
  'message.info',
  'message.question',
  'message.success',
  'message.warning',
  'message.error',
  ...widgetIcons.map((name) => `widget.${name}`),
];

/** The most the own contents of Orbis may use while the theme is on. theme.css is not bound by it. */
export const ownLimits = {
  corner: { minimum: 0, maximum: 40, about: 'Round corners.' },
  control: { minimum: 16, maximum: 64, about: 'Height of buttons, fields and rows. Phones and touch screens keep 44 px.' },
  gap: { minimum: 0, maximum: 40, about: 'Gaps, padding and margins.' },
  text: { minimum: 10, maximum: 24, about: 'Size of text.' },
  heading: { minimum: 10, maximum: 40, about: 'Size of headings.' },
  shadow: { about: 'false takes the soft shadows away.' },
  letters: { about: 'false writes with normal letter spacing, only in weight 400 or 700, and nothing smaller than "text".' },
} as const;
type LimitFlag = 'shadow' | 'letters';
export type OwnLimits = { [Name in Exclude<keyof typeof ownLimits, LimitFlag>]?: number } & { [Name in LimitFlag]?: boolean };

/** How the windows of a theme come and go. "orbis" leaves every movement to Orbis. With the others nothing of Orbis moves, only what the style sheet of the theme moves. */
export const windowFlights = {
  orbis: 'The movements of Orbis, also in menus and dialogs.',
  titlebar: 'Its title bar flies between the window and its button in the taskbar, or from what opened it. The window itself comes and goes at once.',
  frame: 'The same with an empty box, the part window.ghost.',
  none: 'Windows come and go at once.',
} as const;
export type WindowFlight = keyof typeof windowFlights;
export const flightTime = { minimum: 40, maximum: 1000, usual: 240 } as const;

export const windowBars = ['menubar', 'toolbar', 'address', 'status'] as const;
export type WindowBar = (typeof windowBars)[number];
/** Smallest and largest size a theme can ask for. The screen and the contents have the last word. */
export const windowSides = { width: [240, 1600], height: [160, 1200] } as const;

export const assetTypes = {
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  woff2: 'font/woff2',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
} as const;

type RenamedKind = 'part' | 'module' | 'data' | 'list' | 'action' | 'slot' | 'token' | 'sound' | 'icon' | 'state';
/** Names that changed. `api` is the first contract version that uses the new one. */
export const renamed: { api: number; kind: RenamedKind; from: string; to: string }[] = [];

export function currentName(kind: RenamedKind, name: string, api: number, table = renamed): string {
  return table
    .filter((entry) => entry.kind === kind && entry.api > api)
    .sort((a, b) => a.api - b.api)
    .reduce((value, { from, to }) => (value === from ? to : value), name);
}

/** The closest known name, for "did you mean". */
export function suggest(name: string, known: Iterable<string>): string | undefined {
  let best: string | undefined;
  let distance = Math.max(2, Math.floor(name.length / 3)) + 1;
  let compared = 0;
  if (name.length > 60) return undefined;
  for (const candidate of known) {
    if (++compared > 600) break;
    if (Math.abs(candidate.length - name.length) >= distance) continue;
    let row = Array.from({ length: candidate.length + 1 }, (_, index) => index);
    for (let i = 1; i <= name.length; i++) {
      const next = [i];
      for (let j = 1; j <= candidate.length; j++)
        next[j] = Math.min((row[j] ?? 0) + 1, (next[j - 1] ?? 0) + 1, (row[j - 1] ?? 0) + (name[i - 1] === candidate[j - 1] ? 0 : 1));
      row = next;
    }
    const steps = row[candidate.length] ?? distance;
    if (steps < distance) {
      distance = steps;
      best = candidate;
    }
  }
  return best;
}
