import type { ThemeManifest, Tokens } from '@runtipi/common/schemas/theme/manifest';
import type { PageName, TemplateName } from '@runtipi/common/schemas/theme/registry';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import type { Look } from '../active-look';
import type { LookAddress, ThemeChoice } from '../theme-choice';
import { paint, valueSheet } from './paint';

export type ThemeFiles = {
  manifest: ThemeManifest;
  css: string;
  templates: Partial<Record<TemplateName, TemplateNode[]>>;
  /** Where each file of the folder is. */
  assets: Record<string, string>;
};
export type LoadedTheme = {
  look: Look;
  address: LookAddress;
  choice: Pick<ThemeChoice, 'theme' | 'mode' | 'scheme'>;
  /** Changing between looks of the same shape takes nothing off the screen. */
  shape: string;
  /** It paints or arranges, so the way back must not depend on it. */
  guarded: boolean;
  show: () => void;
  hide: () => void;
  dispose: () => void;
};

const missingPicture = 'data:,';
const mark = 'data-orbis-theme-style';

export const screenClass = (): 'phone' | 'tablet' | 'desktop' => {
  const fits = (width: number) => typeof matchMedia === 'function' && matchMedia(`(max-width: ${width}px)`).matches;
  return fits(760) ? 'phone' : fits(1099) ? 'tablet' : 'desktop';
};

/** In dark mode the dark values of the theme stand above the light ones of a scheme, so that a scheme without dark values stays readable. */
export function mergeTokens({ tokens, dark, schemes }: ThemeManifest, scheme: string | null): { light: Tokens; dark: Tokens } {
  const chosen = schemes.find(({ id }) => id === scheme);
  return { light: { ...tokens, ...chosen?.tokens }, dark: { ...dark, ...chosen?.dark } };
}

function filesUsed({ manifest, css, templates }: ThemeFiles, scheme: string | null) {
  const used = new Set<string>();
  for (const [, path] of css.matchAll(/orbis-asset:(assets\/[\w./-]+)/g)) if (path) used.add(path);
  for (const [, path] of JSON.stringify(templates).matchAll(/"src":"(assets\/[\w./-]+)"/g)) if (path) used.add(path);
  const chosen = manifest.schemes.find(({ id }) => id === scheme);
  const font = mergeTokens(manifest, scheme).light.font;
  for (const path of [chosen?.wallpaper ?? manifest.wallpaper, font]) if (typeof path === 'string' && path.startsWith('assets/')) used.add(path);
  return [...used];
}

async function get(url: string, signal: AbortSignal) {
  const response = await dashboardFetch(url, { credentials: 'same-origin', redirect: 'error', signal });
  if (!response.ok)
    throw new Error(response.status === 404 || response.status === 401 ? 'Its files are not there any more.' : 'Its files could not be read.');
  return response;
}

/** Brings the whole theme into this tab before anything of it is shown, so that nothing the server does later can break an open page. */
export async function loadTheme(
  choice: ThemeChoice & { look: LookAddress },
  { signal, complete, onPageFailed }: { signal: AbortSignal; complete: boolean; onPageFailed: (page: PageName, error: unknown) => void },
): Promise<LoadedTheme> {
  const files = (await (await get(choice.look.url, signal)).json()) as ThemeFiles;
  const { manifest, templates } = files;
  const urls = new Map<string, string>();
  const dispose = () => {
    for (const url of urls.values()) URL.revokeObjectURL(url);
    urls.clear();
  };
  try {
    await Promise.all(
      filesUsed(files, choice.scheme).map(async (path) => {
        try {
          const url = files.assets[path];
          if (!url) throw new Error('Its files are not there any more.');
          urls.set(path, URL.createObjectURL(await (await get(url, signal)).blob()));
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
  const asset = (path: string) => urls.get(path);
  const tokens = mergeTokens(manifest, choice.scheme);
  const glass = tokens.light.glass !== false;
  const chosen = manifest.schemes.find(({ id }) => id === choice.scheme);
  const picture = chosen?.wallpaper ?? manifest.wallpaper;
  const wallpaper = picture ? (asset(picture) ?? null) : tokens.light.background === undefined ? undefined : null;
  const on = screenClass();
  const presentation = { ...manifest.presentation, ...(on === 'desktop' ? {} : manifest[on]) };
  // A phone has no room for windows unless the theme says how.
  const windows = (on === 'phone' ? manifest.phone.pages : presentation.pages) === 'window';
  const arranged = Object.entries(templates).flatMap(([name, nodes]) =>
    name.startsWith('page.') && nodes ? [[name.slice(5) as PageName, nodes] as const] : [],
  );
  const drawing = arranged.length ? await import('./theme-page') : null;
  const pages = Object.fromEntries(
    arranged.flatMap(([page, nodes]) => (drawing ? [[page, drawing.createThemePage(page, nodes, asset, (error) => onPageFailed(page, error))]] : [])),
  );
  const css = [
    valueSheet(tokens, asset),
    files.css.replace(/orbis-asset:(assets\/[\w./-]+)/g, (_all, path: string) => asset(path) ?? missingPicture),
  ];
  const fontSize = typeof tokens.light['font-size'] === 'number' ? tokens.light['font-size'] / 16 : 1;
  const sheets: HTMLStyleElement[] = [];
  const { theme, mode, scheme } = choice;
  return {
    address: choice.look,
    choice: { theme, mode, scheme },
    shape: JSON.stringify([windows, presentation.categories ?? null, Object.keys(pages).sort()]),
    guarded: Boolean(files.css.trim()) || Object.keys(templates).length > 0,
    look: {
      id: manifest.id,
      windows,
      categories: presentation.categories ?? 'cards',
      theme: {
        name: manifest.name,
        identity: `${choice.look.url} ${scheme ?? ''}`,
        mode,
        paint: (root) => paint(root, { id: manifest.id, glass, wallpaper }),
        appearance: (personal) => ({
          ...personal,
          themeColour: null,
          accent: null,
          oledDark: false,
          materialMode: 'default',
          ...(glass ? {} : { transparency: 'solid' as const }),
          textScale: Math.min(150, Math.max(85, Math.round((personal.textScale ?? 100) * fontSize))),
        }),
        ...(wallpaper === undefined ? {} : { wallpaper }),
        pages,
      },
    },
    show() {
      if (sheets.length) return;
      for (const text of css) {
        const sheet = document.createElement('style');
        sheet.setAttribute(mark, manifest.id);
        sheet.textContent = text;
        document.head.append(sheet);
        sheets.push(sheet);
      }
      if (scheme) document.documentElement.dataset.themeScheme = scheme;
      else delete document.documentElement.dataset.themeScheme;
    },
    hide() {
      for (const sheet of sheets.splice(0)) sheet.remove();
      if (document.querySelector(`style[${mark}]`)) return;
      delete document.documentElement.dataset.themeScheme;
    },
    dispose,
  };
}
