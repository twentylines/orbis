import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pages, parts, templateNames } from '@runtipi/common/schemas/theme/registry';
import { expect, it } from 'vitest';
import { pageAt } from './workspace/page-registry';

const source = path.resolve(import.meta.dirname, '../..');
const read = (file: string) => readFileSync(path.join(source, file), 'utf8');

/** What puts something of its own on the screen: beside the page, in front of it, in place of it or painted by hand. */
const marks = [
  /createPortal\(/,
  /\.Portal\b/,
  /<dialog\b(?!\.)/,
  /showModal\(/,
  /<canvas\b/,
  /getContext\(/,
  /(?<!\[)\brole="(?:alert)?dialog"/,
  /<ErrorBoundary\b/,
  /<(?:DesktopWallpaper|WallpaperLayer|InterstellarBackdrop|RecoverySpace|ResetSky)\b/,
  /<(?:RecoveryScene|StartupSurface|FallbackSurface|ErrorPage|ThemeBox|SetupSpace)\b/,
];

type Surface =
  /** Parts written in this file that a theme styles, and the template it can replace the surface with. */
  | { parts: readonly string[]; template?: (typeof templateNames)[number] }
  /** Drawn by another surface, or lies inside of it. */
  | { inside: string }
  /** Never on the screen while a theme is kept, or nothing to see. */
  | { unseen: string };

const reads = { unseen: 'Reads colours or sizes off the screen and draws nothing.' };
const guard = { unseen: 'Catches what broke in a theme and shows the page of Orbis inside, which has parts.' };
const sentinel = { unseen: 'Sentinel. It works while themes are the problem, so it never has one.' };

const surfaces: Record<string, Surface> = {
  'components/error/error-page.tsx': { parts: ['desktop'], template: 'question' },
  'components/layouts/auth/layout.tsx': { parts: ['login', 'card', 'login.text'], template: 'login' },
  'modules/auth/components/lock-screen.tsx': { parts: ['login.title', 'login.text'], template: 'login' },
  'components/layouts/dashboard/base-dashboard-layout.tsx': { parts: ['desktop'] },
  'components/layouts/dashboard/layout.tsx': { parts: ['desktop'], template: 'shell' },
  'components/layouts/dashboard/route-content.tsx': { inside: 'desktop/route-loading.tsx' },
  'components/layouts/dashboard/session.tsx': { inside: 'components/recovery-progress/recovery-scene.tsx' },
  'components/notifications/orbis-toaster.tsx': { parts: ['notification', 'notification.actions', 'notification.close'] },
  'components/providers/providers.tsx': { inside: 'components/error/error-page.tsx' },
  'components/recovery-progress/operation-boundary.tsx': { inside: 'components/recovery-progress/recovery-scene.tsx' },
  'components/recovery-progress/recovery-scene.tsx': { parts: ['shutdown.text', 'shutdown.icon'], template: 'question' },
  'components/recovery-progress/use-wake-space.ts': reads,
  'components/recovery-progress/wake-button.tsx': {
    unseen: 'The space of Orbis while it wakes. A theme gets the button in its own colours without it.',
  },
  'components/recovery-progress/wake-space.ts': { inside: 'components/recovery-progress/wake-button.tsx' },
  'components/routes/authenticated-route.tsx': { inside: 'components/error/error-page.tsx' },
  'components/startup/carried-home.ts': { unseen: 'The Home of the page before, after a restore. It is left out while a theme is on.' },
  'components/startup/reset-sky.tsx': { unseen: 'The sky of Orbis while it is reset. The start screen of a theme stands there.' },
  'components/startup/session-wallpaper-ink.ts': reads,
  'components/startup/globe-landing.ts': { unseen: 'The wallpaper as it is seen in that ball. The start screen of a theme stands there.' },
  'components/startup/globe.ts': { unseen: 'The ball Orbis loads in. The start screen of a theme stands there.' },
  'components/startup/startup-boundary.tsx': { inside: 'components/startup/startup-surface.tsx' },
  'components/startup/startup-surface.tsx': { parts: ['startup', 'startup.title', 'shutdown', 'shutdown.title'], template: 'startup' },
  'components/setup/setup-bridge.tsx': { unseen: 'The first setup keeps its own look until Home opens.' },
  'components/setup/setup-dots.ts': { unseen: 'The first setup keeps its own look until Home opens.' },
  'components/setup/setup-ending.ts': { unseen: 'The first setup keeps its own look until Home opens.' },
  'components/setup/setup-menu.tsx': { unseen: 'The first setup keeps its own look until Home opens.' },
  'components/ui/ColourPicker/ColourPicker.tsx': { parts: ['popover', 'popover.title', 'popover.body'] },
  'components/ui/ContextMenu/ContextMenu.tsx': { parts: ['menu', 'menu.item'] },
  'components/server-mark/own-picture.ts': reads,
  'components/ui/Dialog/ActionConfirmationChoices.tsx': { inside: 'components/ui/Dialog/Dialog.tsx' },
  'components/ui/Dialog/NamedChoices.tsx': { inside: 'components/ui/Dialog/Dialog.tsx' },
  'components/ui/Dialog/Dialog.tsx': { parts: ['dialog', 'dialog.close', 'dialog.backdrop', 'question', 'power', 'shutdown'], template: 'question' },
  'components/ui/DropdownMenu/DropdownMenu.tsx': { parts: ['menu', 'menu.item', 'menu.separator'] },
  'desktop/bar-dots.ts': { inside: 'desktop/bar-clock.tsx' },
  'desktop/bar-clock.tsx': { unseen: 'The dots of Orbis, in the colours of the bar around them. A theme can put them into its own.' },
  'desktop/app-window-layer.tsx': { inside: 'desktop/app-window.tsx' },
  'desktop/app-window.tsx': { parts: ['window', 'window.title', 'window.body', 'notice', 'popover'], template: 'window' },
  'desktop/ask-bar-layer.tsx': { inside: 'components/layouts/dashboard/layout.tsx' },
  'desktop/command-search-dialog.tsx': { parts: ['popover', 'search.field', 'section', 'list', 'list.item'], template: 'start' },
  'desktop/desktop-task-link.tsx': { parts: ['popover', 'tray.item'] },
  'desktop/dock-tools.tsx': { inside: 'components/layouts/dashboard/layout.tsx' },
  'desktop/route-header-status.tsx': { inside: 'components/layouts/dashboard/layout.tsx' },
  'desktop/route-header-toolbar.tsx': { inside: 'components/layouts/dashboard/layout.tsx' },
  'desktop/wallpaper-layer.tsx': { parts: ['wallpaper'] },
  'desktop/wallpaper.tsx': { parts: ['wallpaper'] },
  'modules/app/components/dialogs/update-settings-dialog/app-settings-editor.tsx': { inside: 'components/ui/Dialog/Dialog.tsx' },
  'modules/app/pages/app-preview-layout.tsx': { parts: ['notice', 'notice.text', 'page.detail'] },
  'modules/ask/ask-call.tsx': { parts: ['notification.title', 'notification.actions', 'chat.note'] },
  'modules/ask/ask-picker.tsx': { parts: ['popover'] },
  'modules/ask/ask-ring.tsx': { unseen: 'The light around the field in the bar of Orbis.' },
  'modules/ask/ask-view.tsx': { parts: ['chat.note'] },
  'modules/ask/ask-whole.tsx': { inside: 'modules/themes/templates/page-arrangement.tsx' },
  'modules/ask/use-ask-files.ts': { unseen: 'Redraws a picture for the upload.' },
  'modules/auth/components/passkey-sign-in.tsx': { inside: 'components/layouts/auth/layout.tsx' },
  'modules/dashboard/components/host-device-history.tsx': { unseen: 'The value of a chart at the pointer, in the colours of the theme.' },
  'modules/dashboard/home/editor/home-editor.tsx': { parts: ['button', 'notice', 'gallery.title'] },
  'modules/dashboard/pages/home-applications-heading.tsx': reads,
  'modules/host-transfer/receiver-request-wizard.tsx': { inside: 'components/recovery-progress/recovery-scene.tsx' },
  'modules/memory-lane/home-picture.tsx': { unseen: 'The last Home on the card of the default look. A theme keeps its rows and its bar.' },
  'modules/memory-lane/home-stage.tsx': { unseen: 'Draws the past Homes of the default look. A theme shows its own picture of a moment.' },
  'modules/memory-lane/lane-panels.tsx': { parts: ['lane.panel', 'lane.panel.title', 'lane.panel.body', 'lane.panel.actions'] },
  'modules/memory-lane/lane-scene.tsx': { parts: ['lane', 'lane.title', 'lane.text', 'lane.moment', 'lane.timeline'] },
  'modules/memory-lane/restore-popup.tsx': { parts: ['lane.panel', 'lane.panel.title', 'lane.panel.body', 'lane.panel.actions'] },
  'modules/memory-lane/lane-sky.ts': { unseen: 'The sky of Orbis. A theme has its wallpaper there.' },
  'modules/memory-lane/now-shot.tsx': { inside: 'modules/memory-lane/lane-scene.tsx' },
  'modules/memory-lane/time-journey.tsx': { unseen: 'The flight back in time of Orbis. A theme shows the progress in the restore popup.' },
  'modules/memory-lane/time-space.ts': { unseen: 'The galaxy of that flight.' },
  'modules/memory-lane/memory-lane.tsx': { inside: 'modules/memory-lane/lane-scene.tsx' },
  'modules/settings/containers/sentinel-console.tsx': sentinel,
  'modules/settings/containers/sentinel-controls.tsx': sentinel,
  'modules/settings/containers/sentinel-shutdown.tsx': {
    parts: ['shutdown', 'shutdown.icon', 'shutdown.title', 'shutdown.text'],
    template: 'shutdown',
  },
  'modules/settings/containers/sentinel-standby.tsx': { inside: 'components/recovery-progress/recovery-scene.tsx' },
  'modules/settings/pages/settings-save.tsx': { parts: ['form.actions', 'notice'] },
  'modules/setup-restore/setup-restore.tsx': { inside: 'components/recovery-progress/recovery-scene.tsx' },
  'modules/system-backups/system-backups-settings.tsx': { inside: 'components/recovery-progress/recovery-scene.tsx' },
  'modules/system-reset/reset-blackout.tsx': { parts: ['shutdown'] },
  'modules/themes/loader/paint.ts': reads,
  'modules/themes/loader/plain-question.ts': { unseen: 'Asks before something risky in a theme from outside the store, which must not restyle it.' },
  'modules/themes/loader/theme-page.tsx': guard,
  'modules/themes/session/session-cover-host.tsx': guard,
  'modules/themes/session/session-screen.tsx': { parts: ['skip', 'notice'], template: 'shutdown' },
  'modules/themes/shell/address-field.tsx': { parts: ['window.address.field', 'menu', 'menu.item'] },
  'modules/themes/shell/clock-calendar.tsx': { parts: ['popover', 'calendar'] },
  'modules/themes/shell/desktop-widgets.tsx': { parts: ['desktop.widgets', 'desktop.widget'] },
  'modules/themes/shell/menu-lines.tsx': { parts: ['menu', 'menu.item'], template: 'menu.app' },
  'modules/themes/shell/question.tsx': { inside: 'components/ui/Dialog/Dialog.tsx' },
  'modules/themes/shell/right-click.tsx': { inside: 'modules/themes/shell/menu-lines.tsx' },
  'modules/themes/shell/power-question.tsx': { parts: ['power', 'power.choice'], template: 'power' },
  'modules/themes/shell/theme-bar.tsx': { parts: ['topbar', 'taskbar'], template: 'topbar' },
  'modules/themes/shell/start-folder.tsx': { parts: ['start.folder', 'start.flyout'] },
  'modules/themes/templates/page-arrangement.tsx': { parts: ['section', 'section.title', 'category'] },
  'modules/themes/templates/page-parts.tsx': { parts: ['table', 'tab.list', 'tab.panel'] },
  'modules/themes/progress/progress-windows.tsx': { parts: ['window'], template: 'progress' },
  'modules/themes/theme-box.tsx': { parts: ['question', 'question.title', 'question.text', 'question.actions'], template: 'question' },
  'modules/themes/theme-frame.tsx': { inside: 'components/layouts/auth/layout.tsx' },
  'modules/themes/workspace/page-window.tsx': { parts: ['window', 'window.title', 'page'], template: 'window' },
  'modules/themes/workspace/themed-dashboard.tsx': { parts: ['desktop', 'taskbar', 'tray'], template: 'shell' },
  'modules/updates/pages/core-install-choices.tsx': { parts: ['notice', 'notice.title', 'button'] },
  'modules/widgets/widget-preview.tsx': { inside: 'modules/widgets/widget-view.tsx' },
  'modules/widgets/widget-view.tsx': { parts: ['widget', 'widget.body'] },
  'root.tsx': { inside: 'components/error/error-page.tsx' },
  'routes/not-found.tsx': { inside: 'components/error/error-page.tsx' },
};

const found = readdirSync(source, { recursive: true, encoding: 'utf8' })
  .filter((file) => /\.tsx?$/.test(file) && !/\.(test|fixture)\.tsx?$/.test(file) && marks.some((mark) => mark.test(read(file))))
  .sort();

it('says for everything Orbis draws by itself how a theme changes it', () => {
  expect(found.filter((file) => !(file in surfaces))).toEqual([]);
  expect(Object.keys(surfaces).filter((file) => !found.includes(file))).toEqual([]);
});

it.each(Object.entries(surfaces))('%s has what the list says', (file, surface) => {
  if ('unseen' in surface) return;
  if ('inside' in surface) return expect(Object.keys({ ...surfaces, 'desktop/route-loading.tsx': 0 })).toContain(surface.inside);
  const text = read(file);
  for (const part of surface.parts) {
    expect(Object.keys(parts)).toContain(part);
    expect(text).toMatch(new RegExp(`part(?:=|: ?)\\{?[^\\n]*["'\` ]${part.replaceAll('.', '\\.')}["'\` ]`));
  }
  if (surface.template) expect(templateNames).toContain(surface.template);
});

it('gives the words of every notification to the theme', () => {
  for (const file of ['notice-text', 'notice-reason'])
    expect(read(`components/notifications/${file}.tsx`).match(/part(?:=|: )['"]notification\.text['"]/g)).toHaveLength(1);
});

it('every address is a page a theme has a template for, or one of the surfaces above', () => {
  const routes = [...read('routes.ts').matchAll(/(prefix|route)\('([^']+)'/g)].map(([, kind, address = '']) => ({ kind, address }));
  const outside = ['login', 'register', 'reset-password', '*'];
  let base = '';
  const unknown = routes.filter(({ kind, address }) => {
    if (kind === 'prefix') base = `/${address}`;
    if (kind === 'prefix' || outside.includes(address)) return false;
    return !pageAt(`/${address}`) && !pageAt(`${base}/${address}`);
  });
  expect(unknown).toEqual([]);
  expect(pages.length).toBeGreaterThan(0);
});

it('gives every form of the sign-in page to the theme', () => {
  const forms = readdirSync(path.join(source, 'modules/auth'), { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.tsx') && !file.endsWith('.test.tsx'))
    .flatMap((file) => [...read(`modules/auth/${file}`).matchAll(/<(?:form|h2)\b[^>]*/g)].map(([tag]) => `${file}: ${tag}`));
  expect(forms.length).toBeGreaterThan(5);
  expect(forms.filter((form) => !form.includes('part="login.'))).toEqual([]);
});
