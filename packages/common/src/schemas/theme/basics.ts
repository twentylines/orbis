import type { ActionName } from './registry.js';

/** The part of the registry that every page of Orbis needs. It stands apart so that a page does not load the whole contract. */
export const widgetSizes = ['bar', 'small', 'medium', 'large'] as const;
export type WidgetSize = (typeof widgetSizes)[number];

/** What Orbis offers for an installed app. What a menu.app.html leaves out, Orbis adds at its end, so that no theme loses a function. */
export const appActions = [
  'open-app',
  'open-app-tab',
  'open-app-beside',
  'open-app-full',
  'reload-app',
  'copy-app-address',
  'app-details',
  'app-settings',
  'app-logs',
  'app-backups',
  'start-app',
  'stop-app',
  'restart-app',
  'update-app',
  'pin-app',
  'unpin-app',
  'uninstall-app',
] as const satisfies readonly ActionName[];
export type AppActionName = (typeof appActions)[number];

export const sounds = {
  'session.login': 'After the Sign in button.',
  'session.logout': 'When the session ends.',
  'session.startup': 'Orbis is ready after signing in.',
  'session.shutdown': 'The server restarts, turns off or is updated.',
  'session.wake': 'The button that wakes Orbis is pressed.',
  'window.open': 'A window opens.',
  'window.close': 'A window closes.',
  'window.minimise': 'A window is minimised.',
  'window.maximise': 'A window is maximised.',
  'window.restore': 'A window goes back to its size or comes back.',
  'notification.info': 'An ordinary message.',
  'notification.success': 'Something worked.',
  'notification.warning': 'Something needs attention.',
  'notification.error': 'Something failed.',
  'task.done': 'An installation, update or backup is finished.',
  'task.failed': 'An operation failed.',
  'dialog.open': 'A form or window of its own appears.',
  'dialog.question': 'A question appears.',
  'dialog.error': 'Something broke, and Orbis says so in its place.',
  'dialog.close': 'A question goes away.',
  navigation: 'Another page is shown.',
  control: 'A button is pressed.',
} as const;
export type SoundName = keyof typeof sounds;

/** Before the name of a provider's mark where the logo of an app could stand too. */
export const markPrefix = 'mark:';
/** Before the names a widget reads from its own source: {own.price}. */
export const ownPrefix = 'own.';

/** The orders of sort-icons. */
export const iconOrders = ['name', 'type', 'default'] as const;
export type IconOrder = (typeof iconOrders)[number];
/** The sizes of size-widget. */
export const deskSizes = ['small', 'medium', 'large'] as const satisfies readonly WidgetSize[];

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
  schemes: 12,
  listEntries: 60,
  /** "uses" of theme.json: engines, and names under each. */
  usedEngines: 20,
  usedNames: 100,
  /** All scenes of a startup or shutdown together. */
  sceneSeconds: 12,
  /** How long scenes may go on after Orbis is ready. An update or power action never waits for them. */
  sceneOvertime: 3,
} as const;
