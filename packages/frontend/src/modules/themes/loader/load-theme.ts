import { mergeTokens, type ThemeManifest } from '@runtipi/common/schemas/theme/manifest';
import { decidedBy } from '@runtipi/common/schemas/theme/decides';
import { menuTemplates, type TemplateName } from '@runtipi/common/schemas/theme/registry';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import type { PageArrangement } from '@/desktop/page-modules';
import type { Look, ThemeOfLook } from '../active-look';
import type { LookAddress, ThemeChoice } from '../theme-choice';
import type { FirstScreenSource } from '../first-screen/make-first-screen';
import { followLimits } from './own-limits';
import { paint, valueSheet } from './paint';
import { asData, cssOfSuspended, withPictures, type SavedLook } from './saved-look';
import { namesOf, usedCss } from './used-css';

export type ThemeFiles = {
  manifest: ThemeManifest;
  css: string;
  templates: Partial<Record<TemplateName, TemplateNode[]>>;
  /** Where each file of the folder is. */
  assets: Record<string, string>;
};
type Arrangement = {
  /** What it was made of. */
  text: string;
  pages: Partial<Record<string, PageArrangement>>;
  /** Where its pictures are, which changes with the files of the theme. */
  source: { asset: (path: string) => string | undefined };
};
/** What covers the screen while a session begins or ends. */
type SessionScreens = Pick<Arrangement, 'text' | 'source'> & Pick<ThemeOfLook, 'screens' | 'suspended' | 'login'>;
/** What stands around the windows, and around a question. */
type Chrome = Pick<Arrangement, 'text' | 'source'> &
  Pick<ThemeOfLook, 'shell' | 'topbar' | 'dock' | 'window' | 'questions' | 'message' | 'power' | 'progress'>;
export type LoadedTheme = {
  arrangement: Arrangement;
  chrome: Chrome;
  session: SessionScreens;
  look: Look;
  address: LookAddress;
  /** What was read from the address, which never answers anything else. */
  read: { files: ThemeFiles; blobs: Map<string, Blob> };
  choice: Pick<ThemeChoice, 'theme' | 'mode' | 'scheme'>;
  /** Changing between looks of the same shape takes nothing off the screen. */
  shape: string;
  /** Puts its styles into a document, after what is there. */
  dress: (document: Document) => HTMLStyleElement[];
  /** Keeps the own sizes of Orbis within the limits of the theme. */
  limit: (document: Document) => ReturnType<typeof followLimits> | undefined;
  show: () => void;
  hide: () => void;
  /** What its suspended screen needs, for a page that cannot ask the server. */
  keep: () => Promise<SavedLook>;
  dispose: () => void;
  /** Settles when every file is in this browser. */
  whole: Promise<unknown>;
  /** What the first screen of the next page is made of. */
  first: FirstScreenSource;
};

const sessionTemplates = ['startup', 'shutdown'] as const;
export const themeStyleMark = 'data-orbis-theme-style';

export const screenClass = (): 'phone' | 'tablet' | 'desktop' => {
  const fits = (width: number) => typeof matchMedia === 'function' && matchMedia(`(max-width: ${width}px)`).matches;
  return fits(760) ? 'phone' : fits(1099) ? 'tablet' : 'desktop';
};

const widgetIcons = ({ icons }: ThemeManifest) => Object.entries(icons ?? {}).filter(([name]) => name.startsWith('widget.'));
function filesUsed({ manifest, css, templates }: ThemeFiles, scheme: string | null) {
  const used = new Set<string>();
  for (const [, path] of css.matchAll(/orbis-asset:(assets\/[\w./-]+)/g)) if (path) used.add(path);
  for (const [, path] of JSON.stringify(templates).matchAll(/"(?:src|icon)":"(assets\/[\w./-]+)"/g)) if (path) used.add(path);
  for (const { small, large } of widgetIcons(manifest).map(([, icon]) => icon)) used.add(small).add(large);
  const chosen = manifest.schemes.find(({ id }) => id === scheme);
  const font = mergeTokens(manifest, scheme).light.font;
  if (templates.shell || templates.window || templates.topbar || templates.dock)
    for (const [name, icon] of Object.entries(manifest.icons))
      if (name.startsWith('page.')) for (const path of [icon.small, icon.large]) used.add(path);
  for (const path of [chosen?.wallpaper ?? manifest.wallpaper, font]) if (typeof path === 'string' && path.startsWith('assets/')) used.add(path);
  return [...used];
}

const signInParts = [
  'session',
  'startup',
  'startup.icon',
  'startup.title',
  'startup.text',
  'progress',
  'progress.bar',
  'login',
  'login.form',
  'login.picture',
  'login.title',
  'login.text',
  'form.label',
  'form.problem',
  'field',
  'button',
  'button.label',
  'button.icon',
  'link',
  'notice',
  'notice.icon',
  'notice.text',
];
/** A small piece of the theme, so that the first visit does not wait for icons and wallpapers nobody sees yet. */
function filesOfSignIn({ manifest, css, templates: { login, startup } }: ThemeFiles, scheme: string | null) {
  const [parts, classes] = [new Set(signInParts), new Set<string>()];
  namesOf([login, startup], parts, classes);
  const templates = { ...(login && { login }), ...(startup && { startup }) };
  const plain = { ...manifest, icons: {}, ...(login && { wallpaper: undefined, schemes: [] }) } as ThemeManifest;
  const used = filesUsed({ manifest: plain, css: usedCss(css, parts, classes), templates, assets: {} }, scheme);
  const { font } = mergeTokens(manifest, scheme).light;
  return new Set(typeof font === 'string' ? [...used, font] : used);
}

async function get(url: string, signal: AbortSignal, priority: RequestPriority = 'auto') {
  const response = await dashboardFetch(url, { credentials: 'same-origin', redirect: 'error', signal, priority });
  if (!response.ok)
    throw new Error(response.status === 404 || response.status === 401 ? 'Its files are not there any more.' : 'Its files could not be read.');
  return response;
}

/** Brings the whole theme into this tab before anything of it is shown, so that nothing the server does later can break an open page. */
export async function loadTheme(
  choice: ThemeChoice & { look: LookAddress },
  {
    signal,
    complete,
    before,
    onPageFailed,
    onBarFailed,
    elsewhere = false,
    forSignIn = false,
  }: {
    signal: AbortSignal;
    complete: boolean;
    before?: Pick<LoadedTheme, 'address' | 'read' | 'arrangement' | 'chrome' | 'session'> | undefined;
    onPageFailed: (page: string, error: unknown) => void;
    onBarFailed?: (bar: 'topbar' | 'dock', error: unknown) => void;
    /** It is only drawn in a document of its own. */
    elsewhere?: boolean;
    /** It only waits for what the sign-in page shows. The rest follows. */
    forSignIn?: boolean;
  },
): Promise<LoadedTheme> {
  const known = before?.address.url === choice.look.url ? before.read : undefined;
  // A copy, because a look that goes empties its own.
  const files = { ...(known?.files ?? ((await (await get(choice.look.url, signal)).json()) as ThemeFiles)) };
  const { manifest, templates } = files;
  const urls = new Map<string, string>();
  const blobs = new Map<string, Blob>();
  const dispose = () => {
    for (const url of urls.values()) URL.revokeObjectURL(url);
    urls.clear();
  };
  const read = async (path: string, wanted: AbortSignal, priority?: RequestPriority) => {
    const url = files.assets[path];
    if (!url) throw new Error('Its files are not there any more.');
    blobs.set(path, known?.blobs.get(path) ?? (await (await get(url, wanted, priority)).blob()));
  };
  const used = filesUsed(files, choice.scheme);
  const first = forSignIn ? filesOfSignIn(files, choice.scheme) : new Set(used);
  try {
    await Promise.all(
      [...first].map(async (path) => {
        try {
          await read(path, signal);
          urls.set(path, URL.createObjectURL(blobs.get(path) as Blob));
        } catch (error) {
          signal.throwIfAborted();
          if (complete) throw new Error(`"${path}" could not be read.`, { cause: error });
        }
      }),
    );
    signal.throwIfAborted();
  } catch (error) {
    dispose();
    throw error;
  }
  const asset = (path: string) => urls.get(path) ?? (first.has(path) ? undefined : files.assets[path]);
  const tokens = mergeTokens(manifest, choice.scheme);
  const glass = tokens.light.glass !== false;
  const chosen = manifest.schemes.find(({ id }) => id === choice.scheme);
  const picture = chosen?.wallpaper ?? manifest.wallpaper;
  const wallpaper = picture ? (asset(picture) ?? null) : tokens.light.background === undefined ? undefined : null;
  const on = screenClass();
  const presentation = { ...manifest.presentation, ...(on === 'desktop' ? {} : manifest[on]) };
  // A phone has no room for windows unless the theme says how.
  const fills = Boolean(templates.shell) && manifest.presentation.pages !== 'window' && presentation.pages !== 'window';
  const windows = fills || (on === 'phone' ? manifest.phone.pages : presentation.pages) === 'window';
  const keepsOrbis = manifest.presentation.base === 'orbis' && !windows;
  const arranged = Object.entries(templates).flatMap(([name, nodes]) => (name.startsWith('page.') && nodes ? [[name.slice(5), nodes] as const] : []));
  const text = JSON.stringify([arranged, arranged.length && manifest.icons]);
  let arrangement: Arrangement = { text, pages: {}, source: { asset } };
  // The same pages have to be the same components, or React would draw them anew and lose what somebody is typing.
  if (before?.arrangement.text === text) arrangement = before.arrangement;
  else if (arranged.length) {
    const { createThemePage } = await import('./theme-page');
    const { source, pages } = arrangement;
    for (const [page, nodes] of arranged)
      pages[page] = createThemePage(
        page,
        nodes,
        (path) => source.asset(path) ?? files.assets[path],
        manifest.icons,
        (error) => onPageFailed(page, error),
      );
  }
  const { shell, start, window: frame, question, power, progress, topbar, dock } = templates;
  const menus = Object.fromEntries(menuTemplates.flatMap((name) => (templates[name] ? [[name, templates[name]]] : [])));
  const asks = presentation.questions;
  const twice = presentation.open === 'double-click';
  const corner = presentation.notifications === 'balloon';
  const grouped = presentation.tasks === 'grouped';
  let chrome: Chrome = {
    text: JSON.stringify([
      windows && [fills, shell, start, frame, menus, manifest.icons, twice, corner, grouped],
      question,
      asks,
      (question || power) && manifest.icons,
      power,
      windows && progress,
      !windows && [topbar, dock, manifest.icons],
    ]),
    source: { asset },
  };
  if (before?.chrome.text === chrome.text) chrome = before.chrome;
  else {
    const { source } = chrome;
    // The icons of categories are many and small, so they only come when they are shown.
    const parts = { asset: (path: string) => source.asset(path) ?? files.assets[path], icons: manifest.icons };
    const [bars, frames, forms, box, operation, single] = await Promise.all([
      windows && shell && import('../shell/theme-shell'),
      windows && frame && import('../shell/window-frame'),
      (question || asks) && import('../shell/question'),
      power && import('../shell/power-box'),
      windows && progress && import('../progress/progress-view'),
      !windows && (topbar || dock) && import('../shell/theme-bar'),
    ]);
    if (forms) chrome.questions = forms.createQuestionForm({ shape: asks ?? 'dialog', nodes: question, ...parts });
    if (forms && question) chrome.message = forms.createMessage({ nodes: question, ...parts });
    if (power && box) chrome.power = box.createPowerBox({ ...parts, nodes: power });
    if (progress && operation) chrome.progress = operation.createProgressView({ ...parts, nodes: progress });
    if (shell && bars) chrome.shell = bars.createThemeShell({ ...parts, shell, start, twice, corner, grouped, menus });
    for (const [place, nodes] of Object.entries({ topbar, dock }) as ['topbar' | 'dock', TemplateNode[] | undefined][])
      if (nodes && single) chrome[place] = single.createThemeBar(place, nodes, { ...parts, failed: (error) => onBarFailed?.(place, error) });
    if (frame && frames) chrome.window = frames.createWindowFrame({ ...parts, nodes: frame });
  }
  const covering = sessionTemplates.flatMap((name) => (keepsOrbis && !templates[name] ? [] : [[name, templates[name] ?? null] as const]));
  let session: SessionScreens = { text: JSON.stringify([covering, templates.login]), source: { asset } };
  if (before?.session.text === session.text) session = before.session;
  else {
    const { source } = session;
    if (templates.login) session.login = (await import('../session/login-screen')).createLoginScreen(templates.login, (path) => source.asset(path));
    const [{ createSessionScreen }, { showSuspended }] = await Promise.all([import('../session/session-screen'), import('../session/suspended')]);
    session.screens = Object.fromEntries(covering.map(([name, nodes]) => [name, createSessionScreen(name, nodes, (path) => source.asset(path))]));
    if (!keepsOrbis || templates.shutdown) session.suspended = showSuspended;
  }
  const css = [valueSheet(tokens, asset, manifest.limits, Boolean(manifest.motion)), withPictures(files.css, asset)];
  const sounds = Object.fromEntries(
    Object.entries(manifest.sounds).flatMap(([event, path]) => (files.assets[path] ? [[event, files.assets[path]]] : [])),
  );
  const icons = Object.fromEntries(
    widgetIcons(manifest).flatMap(([name, icon]) => {
      const [small, large] = [asset(icon.small), asset(icon.large)];
      return small && large ? [[name, { small, large }]] : [];
    }),
  );
  const sheets: HTMLStyleElement[] = [];
  const limit = (target: Document) => (manifest.motion || Object.keys(manifest.limits ?? {}).length ? followLimits(target) : undefined);
  let limited = elsewhere ? undefined : limit(document);
  if (limited) {
    await limited.ready;
    if (signal.aborted) limited.stop();
    signal.throwIfAborted();
  }
  const following = new AbortController();
  const rest = used.filter((path) => !first.has(path));
  const whole = Promise.allSettled(rest.map((path) => read(path, following.signal, 'low')));
  const { theme, mode, scheme } = choice;
  const decided = decidedBy(manifest, { css: files.css, scheme, windows });
  const decides = new Set(decided.parts);
  const dress = (target: Document) => {
    target.documentElement.dataset.themeFrames = '';
    if (scheme) target.documentElement.dataset.themeScheme = scheme;
    else delete target.documentElement.dataset.themeScheme;
    return css.map((text) => {
      const sheet = target.createElement('style');
      sheet.setAttribute(themeStyleMark, manifest.id);
      sheet.textContent = text;
      target.head.append(sheet);
      return sheet;
    });
  };
  return {
    dress,
    limit,
    address: choice.look,
    read: { files, blobs },
    choice: { theme, mode, scheme },
    first: {
      mode: decided.mode ?? mode,
      scheme,
      tokens,
      css: files.css,
      startup: templates.startup ?? null,
      question: question ?? null,
      icons: manifest.icons,
      asset,
    },
    arrangement,
    chrome,
    session,
    shape: JSON.stringify([fills ? 'fills' : windows, windows && manifest.windows, presentation.categories ?? null, text, templates.login ?? null]),
    look: {
      id: manifest.id,
      windows,
      ...(fills && { fills }),
      categories: presentation.categories ?? 'cards',
      theme: {
        name: manifest.name,
        isReviewed: choice.look.isReviewed === true,
        identity: `${choice.look.url} ${scheme ?? ''}`,
        mode,
        decides,
        only: decided.mode,
        ...(keepsOrbis && { keepsOrbis }),
        scheme,
        paint: (root) => paint(root, { id: manifest.id, glass, wallpaper, keepsOrbis }),
        appearance: (personal) => ({
          ...personal,
          ...(decides.has('palette') && { themeColour: null, accent: null, oledDark: false, materialMode: 'default' as const }),
          ...(glass ? {} : { transparency: 'solid' as const }),
        }),
        ...(wallpaper === undefined ? {} : { wallpaper }),
        pages: arrangement.pages,
        ...(chrome.shell && { shell: chrome.shell, leaves: JSON.stringify(menus['menu.desktop'] ?? null).includes('"orbis-look"') }),
        ...(chrome.topbar && { topbar: chrome.topbar }),
        ...(chrome.dock && { dock: chrome.dock }),
        ...(chrome.window && { window: chrome.window }),
        ...(windows && { windows: manifest.windows }),
        ...(manifest.motion && { motion: manifest.motion }),
        ...(chrome.questions && { questions: chrome.questions }),
        ...(chrome.message && { message: chrome.message }),
        ...(chrome.power && { power: chrome.power }),
        ...(chrome.progress && { progress: chrome.progress }),
        ...(session.screens && { screens: session.screens }),
        ...(session.suspended && { suspended: session.suspended }),
        ...(session.login && { login: session.login }),
        ...(Object.keys(sounds).length ? { sounds } : {}),
        ...(Object.keys(icons).length ? { icons } : {}),
      },
    },
    show() {
      arrangement.source.asset = asset;
      chrome.source.asset = asset;
      session.source.asset = asset;
      limited ??= limit(document);
      limited?.apply();
      if (!sheets.length) sheets.push(...dress(document));
    },
    hide() {
      limited?.stop();
      limited = undefined;
      for (const sheet of sheets.splice(0)) sheet.remove();
      if (document.querySelector(`style[${themeStyleMark}]`)) return;
      delete document.documentElement.dataset.themeScheme;
      delete document.documentElement.dataset.themeFrames;
    },
    async keep() {
      await whole;
      const shutdown = templates.shutdown ?? null;
      const plain = { ...manifest, icons: {}, schemes: [], wallpaper: undefined } as ThemeManifest;
      const own = cssOfSuspended(files.css, shutdown);
      const wanted = new Set(filesUsed({ manifest: plain, css: own, templates: shutdown ? { shutdown } : {}, assets: {} }, null));
      if (typeof tokens.light.font === 'string') wanted.add(tokens.light.font);
      const written = await Promise.all(
        [...wanted].flatMap((path) => {
          const blob = blobs.get(path);
          return blob ? [asData(blob).then((data) => [path, data] as const)] : [];
        }),
      );
      return {
        id: manifest.id,
        name: manifest.name,
        glass,
        mode: decided.mode ?? mode,
        scheme,
        tokens,
        css: own,
        shutdown,
        pictures: Object.fromEntries(written),
      };
    },
    whole,
    dispose() {
      following.abort();
      // React may still hold a closure of it until it draws again.
      css.length = 0;
      files.css = '';
      limited?.stop();
      limited = undefined;
      blobs.clear();
      dispose();
    },
  };
}
