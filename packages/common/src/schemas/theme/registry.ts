/**
 * The public contract of themes and widgets. Everything an author may name is listed here and nowhere else:
 * the checker, the reference, the JSON schema, editor hints and the contract tests are all made from this file.
 * A name keeps its meaning for good. To rename one, change it here and add a line to `renamed`.
 */
export const contractVersion = 1;

export type ValueType = 'text' | 'number' | 'percent' | 'bytes' | 'rate' | 'duration' | 'temperature' | 'date' | 'time' | 'flag' | 'image' | 'level';
export type StateName = keyof typeof states;
type Part = {
  about: string;
  /** States beside the ordinary :hover, :active, :focus, :focus-visible and :disabled. */
  states?: readonly StateName[];
  /** Hiding it would take a function away. */
  essential?: true;
  /** Browser pieces that are not elements. Everything else is found by its part attribute. */
  selector?: string;
  /** Orbis gives it its behaviour in a template. Without it the part is for theme.css only. */
  template?: { in: readonly TemplateName[]; within?: ListName; once?: true; control?: true; attributes?: readonly ('action' | 'target' | 'value')[] };
};
export type TemplateName = (typeof templateNames)[number];
export type ModuleKind = 'collection' | 'widget' | 'action' | 'data';
export const widgetSizes = ['bar', 'small', 'medium', 'large'] as const;
export type WidgetSize = (typeof widgetSizes)[number];

export const templateNames = [
  'shell',
  'start',
  'page.home',
  'page.apps',
  'page.store',
  'page.monitor',
  'page.updates',
  'page.settings',
  'page.tasks',
  'widget',
] as const;

/** What each state means in the document. Controls differ, authors should not have to know. */
export const states = {
  active: ':is([data-active="true"])',
  checked: ':is([data-state="checked"],[aria-checked="true"],:checked)',
  selected: ':is([aria-selected="true"],[aria-current]:not([aria-current="false"]),[aria-pressed="true"],[data-state="active"])',
  open: ':is([data-state="open"],[aria-expanded="true"],[open])',
  highlighted: ':is([data-highlighted])',
  disabled: ':is(:disabled,[aria-disabled="true"],[data-disabled])',
  busy: ':is([aria-busy="true"])',
  invalid: ':is([aria-invalid="true"],:user-invalid)',
  minimised: ':is([data-minimised="true"])',
  maximised: ':is([data-maximised="true"])',
  dragging: ':is([data-dragging="true"])',
  primary: ':is(.btn-primary)',
  danger: ':is(.btn-danger,[data-destructive])',
  success: ':is([data-level="success"])',
  warning: ':is([data-level="warning"])',
  error: ':is([data-level="error"])',
} as const;

const shell = ['shell'] as const;
const bars = ['shell', 'start'] as const;
const anywhere = templateNames;

export const parts = {
  desktop: { about: 'The whole workspace behind and around everything else.' },
  wallpaper: { about: 'The background picture and its tint.' },
  'desktop.icon': { about: 'One icon on the desktop.', states: ['selected'], template: { in: shell, within: 'pages', control: true } },
  taskbar: { about: 'The bar that holds navigation.', template: { in: shell } },
  'taskbar.start': {
    about: 'Opens the start menu or launcher.',
    states: ['open'],
    essential: true,
    template: { in: shell, once: true, control: true },
  },
  'taskbar.task': {
    about: 'One open window in the bar. Click focuses, a second click minimises.',
    states: ['active', 'minimised'],
    template: { in: shell, within: 'windows', control: true },
  },
  tray: { about: 'Small status controls: updates, connection, tasks and power.', template: { in: shell, once: true } },
  'tray.clock': { about: 'The time in the bar.', template: { in: bars } },
  'start.menu': { about: 'The start menu.', essential: true },
  'start.item': {
    about: 'One entry of the start menu.',
    states: ['highlighted'],
    essential: true,
    template: { in: bars, within: 'pages', control: true },
  },
  window: { about: 'A window with its border and shadow.', states: ['active', 'maximised', 'dragging'], essential: true },
  'window.title': { about: 'The title bar. Drag it to move the window.', states: ['active'], essential: true },
  'window.icon': { about: 'The small icon in the title bar.' },
  'window.button.minimise': { about: 'Minimises the window.', states: ['active'] },
  'window.button.maximise': { about: 'Maximises the window or puts it back.', states: ['active', 'maximised'] },
  'window.button.close': { about: 'Closes the window.', states: ['active'], essential: true },
  'window.body': { about: 'The contents of a window.', essential: true },
  menu: { about: 'A drop-down or context menu.', essential: true },
  'menu.item': { about: 'One line of a menu.', states: ['highlighted', 'checked', 'disabled', 'danger'], essential: true },
  button: {
    about: 'Every ordinary button.',
    states: ['primary', 'danger', 'busy', 'disabled', 'open', 'selected'],
    essential: true,
    template: { in: anywhere, control: true, attributes: ['action', 'target'] },
  },
  field: { about: 'A text field.', states: ['invalid', 'disabled'], essential: true },
  select: { about: 'A box that opens a list of choices.', states: ['open', 'disabled'], essential: true },
  checkbox: { about: 'A tick box.', states: ['checked', 'disabled'], essential: true },
  switch: { about: 'An on or off switch.', states: ['checked', 'disabled'], essential: true },
  'switch.thumb': { about: 'The moving part of a switch.', states: ['checked'] },
  slider: { about: 'A slider.', states: ['disabled'], essential: true },
  tab: { about: 'One tab.', states: ['selected', 'disabled'], essential: true },
  table: { about: 'A table.' },
  row: { about: 'One row of a table or list.', states: ['selected'] },
  card: { about: 'A framed group of related things.', states: ['selected'], template: { in: anywhere } },
  list: { about: 'A list of entries.', template: { in: anywhere } },
  progress: { about: 'A bar that fills up.', states: ['busy'], template: { in: anywhere, attributes: ['value'] } },
  'progress.bar': { about: 'The filled piece of a progress bar.' },
  scrollbar: { about: 'Scroll bars.', selector: '*::-webkit-scrollbar' },
  'scrollbar.track': { about: 'The groove of a scroll bar.', selector: '*::-webkit-scrollbar-track' },
  'scrollbar.thumb': { about: 'The piece of a scroll bar you drag.', selector: '*::-webkit-scrollbar-thumb' },
  'scrollbar.button': { about: 'The arrows at the ends of a scroll bar.', selector: '*::-webkit-scrollbar-button' },
  tooltip: { about: 'A small explanation beside a control.' },
  notification: { about: 'A message that appears by itself.', states: ['success', 'warning', 'error'], essential: true },
  dialog: { about: 'A question or form in front of the page.', essential: true },
  'dialog.title': { about: 'The heading of a dialog.' },
  page: { about: 'The contents of an Orbis page.', essential: true },
  'page.header': { about: 'The heading of a page with its tools.' },
  category: { about: 'One category of a page as a card, line or icon.', states: ['selected', 'disabled'], essential: true },
  section: { about: 'A titled part of a page.' },
  login: { about: 'The sign-in page.' },
  'login.form': { about: 'The sign-in form.', essential: true },
  startup: { about: 'The picture while Orbis starts.' },
  shutdown: { about: 'The picture while the server shuts down.' },
} as const satisfies Record<string, Part>;
export type PartName = keyof typeof parts;
export const partInfo = (name: string): Part | undefined => (Object.hasOwn(parts, name) ? parts[name as PartName] : undefined);

export const presentation = {
  pages: { about: 'Pages fill the screen or open as windows, several at once.', values: ['page', 'window'] },
  categories: { about: 'How the categories of a page are shown and opened.', values: ['cards', 'list', 'icons', 'windows'], perPage: true },
  navigation: { about: 'The main navigation. A shell template may add more.', values: ['dock', 'taskbar', 'menubar', 'sidebar'] },
  launcher: { about: 'How apps and pages are found.', values: ['overlay', 'start-menu'] },
  dialogs: { about: 'Questions and forms slide in or look like a window.', values: ['sheet', 'window'] },
  notifications: { about: 'Where messages appear.', values: ['toast', 'balloon'] },
} as const;
export type PresentationName = keyof typeof presentation;

export const pages = ['home', 'apps', 'store', 'monitor', 'updates', 'settings', 'tasks'] as const;
export type PageName = (typeof pages)[number];

type Module = { kind: ModuleKind; page?: PageName; label: string; about: string };
const settings = (label: string, about: string) => ({ kind: 'collection', page: 'settings', label, about }) as const;
const home = (label: string, about: string) => ({ kind: 'collection', page: 'home', label, about }) as const;
const monitor = (label: string, about: string) => ({ kind: 'collection', page: 'monitor', label, about }) as const;

/** The pieces pages are made of. Each page lists the same names with what they render. */
export const modules = {
  'home.applications': home('Applications', 'Installed apps with search and pins.'),
  'home.status': home('System status', 'Processor, memory, storage and network now.'),
  'home.operations': home('Recent operations', 'The latest installs, updates and backups.'),
  'home.attention': home('Needs attention', 'Stopped apps, updates and health warnings.'),
  'settings.general': settings('General', 'Server and network.'),
  'settings.customise': settings('Customisation', 'Colours and workspace.'),
  'settings.store': settings('Store', 'Sources and app updates.'),
  'settings.updates': settings('Updates', 'Releases and schedules.'),
  'settings.backups': settings('Backup & recovery', 'Archives and transfers.'),
  'settings.time-machine': settings('Time Machine', 'Saved restore points.'),
  'settings.security': settings('Security', 'Account and sign-in.'),
  'settings.https': settings('HTTPS', 'Private secure access.'),
  'settings.cluster': settings('Cluster', 'Paired servers and sync.'),
  'settings.integrations': settings('Integrations', 'Tailscale, Docker and AI apps.'),
  'settings.logs': settings('Logs', 'Server diagnostics.'),
  'settings.about': settings('About', 'Software and hardware.'),
  'monitor.overview': monitor('Overview', 'The most important readings.'),
  'monitor.usage': monitor('Usage', 'Containers and processes.'),
  'monitor.performance': monitor('Performance', 'Charts over time.'),
  'monitor.devices': monitor('Devices', 'Disks and network interfaces.'),
  'monitor.drives': monitor('Drive health', 'SMART readings and self-tests.'),
  'monitor.sensors': monitor('Sensors', 'Temperatures, fans and graphics.'),
} as const satisfies Record<string, Module>;
export type ModuleName = keyof typeof modules;

/** Values for {braces}, if and progress. A theme gets the ones marked for its template, a widget asks for them in widget.json. */
export const data = {
  'server.name': { type: 'text', about: 'The name of this server.' },
  'user.name': { type: 'text', about: 'The signed-in account.' },
  'clock.time': { type: 'time', about: 'The time, in the format of the viewer.' },
  'clock.date': { type: 'date', about: 'The date, in the format of the viewer.' },
  'cpu.percent': { type: 'percent', about: 'Processor use.' },
  'memory.percent': { type: 'percent', about: 'Memory use.' },
  'memory.used': { type: 'bytes', about: 'Memory in use.' },
  'memory.total': { type: 'bytes', about: 'Memory installed.' },
  'storage.percent': { type: 'percent', about: 'Use of the main disk.' },
  'storage.used': { type: 'bytes', about: 'Space used on the main disk.' },
  'storage.total': { type: 'bytes', about: 'Size of the main disk.' },
  'network.download': { type: 'rate', about: 'Incoming traffic now.' },
  'network.upload': { type: 'rate', about: 'Outgoing traffic now.' },
  'battery.percent': { type: 'percent', about: 'Battery level. Absent without a battery.' },
  'battery.charging': { type: 'flag', about: 'The battery is charging.' },
  'uptime.seconds': { type: 'duration', about: 'Time since the server started.' },
  'apps.running': { type: 'number', about: 'Apps running now.' },
  'apps.installed': { type: 'number', about: 'Installed apps.' },
  'updates.available': { type: 'number', about: 'Apps and Orbis with an update.' },
  'tasks.running': { type: 'number', about: 'Operations in progress.' },
} as const satisfies Record<string, { type: ValueType; about: string }>;
export type DataName = keyof typeof data;

/** Lists for <repeat>. Inside one, its fields are used by their short name: {title}. */
export const lists = {
  windows: { about: 'Open windows, in the order they were opened.', limit: 40, fields: { title: 'text', icon: 'image' } },
  pages: { about: 'The Orbis pages.', limit: 12, fields: { title: 'text', icon: 'image' } },
  apps: { about: 'Installed apps that can be opened.', limit: 60, fields: { title: 'text', icon: 'image', status: 'text' } },
} as const satisfies Record<string, { about: string; limit: number; fields: Record<string, ValueType> }>;
export type ListName = keyof typeof lists;

/** Everything a click may do. Orbis asks for confirmation wherever a person would be asked too. */
export const actions = {
  'open-page': { target: 'page or module', about: 'Opens a page, or one of its categories.' },
  'open-app': { target: 'app', about: 'Opens an installed app.' },
  'start-app': { target: 'app', about: 'Starts an installed app.' },
  'stop-app': { target: 'app', about: 'Stops an installed app after a question.' },
  search: { target: null, about: 'Opens the search.' },
  'log-out': { target: null, about: 'Ends the session.' },
  'switch-mode': { target: null, about: 'Changes between light and dark.' },
  'show-desktop': { target: null, about: 'Minimises every window, or brings them back.' },
} as const satisfies Record<string, { target: string | null; about: string }>;
export type ActionName = keyof typeof actions;

export const slots = {
  windows: { in: ['shell'], required: true, about: 'The space where windows open and pages are shown.' },
  tray: { in: ['shell'], required: false, about: 'Status controls Orbis adds by itself.' },
  apps: { in: ['start'], required: false, about: 'The searchable list of apps.' },
  more: {
    in: ['page.home', 'page.apps', 'page.store', 'page.monitor', 'page.updates', 'page.settings', 'page.tasks'],
    required: false,
    about: 'Everything of the page the template does not place. Orbis adds it at the end when it is missing.',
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
  focus: { type: 'colour', about: 'The ring around the control that has the keyboard.' },
  radius: { type: 'length', minimum: 0, maximum: 32, about: 'Rounded corners, in pixels.' },
  'font-size': { type: 'length', minimum: 11, maximum: 20, about: 'Size of ordinary text, in pixels.' },
  font: { type: 'font', about: 'A font family: system-ui, serif, monospace or a .woff2 file in assets.' },
  glass: { type: 'flag', about: 'false removes blur and transparency.' },
} as const satisfies Record<string, { type: 'colour' | 'length' | 'font' | 'flag'; about: string; minimum?: number; maximum?: number }>;
export type TokenName = keyof typeof tokens;

export const sounds = {
  'session.login': 'After the Sign in button.',
  'session.logout': 'When the session ends.',
  'window.open': 'A window opens.',
  'window.close': 'A window closes.',
  'window.minimise': 'A window is minimised.',
  'window.maximise': 'A window is maximised.',
  'notification.info': 'An ordinary message.',
  'notification.success': 'Something worked.',
  'notification.warning': 'Something needs attention.',
  'notification.error': 'Something failed.',
  'dialog.open': 'A question appears.',
  'dialog.close': 'A question goes away.',
  navigation: 'Another page is shown.',
  control: 'A button is pressed.',
} as const;
export type SoundName = keyof typeof sounds;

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
  'log-out',
  'search',
];

export const limits = {
  files: 256,
  folderBytes: 32 * 1024 * 1024,
  fileBytes: 8 * 1024 * 1024,
  textBytes: 256 * 1024,
  imageSide: 8192,
  templateNodes: 600,
  repeatNodes: 40,
  templateDepth: 16,
  cssRules: 4000,
  selectorsPerRule: 40,
  blur: 40,
  animationSeconds: 10,
  zIndex: 10,
} as const;

export const assetTypes = {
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
    if (++compared > 300) break;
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
