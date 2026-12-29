import { applyAppearanceRuntime } from '@/desktop/appearance-runtime';
import { desktopMaterialForMode } from '@/desktop/appearance-cache';
import { ownColourVariables, paintOwnColours } from '@/desktop/own-colours';
import type { DesktopPreferences } from '@/desktop/preferences';
import { imagePixels, smaller } from '@/desktop/wallpaper-layer';
import {
  presetWallpaperSources,
  resolveWallpaperKey,
  taggedWallpaperColours,
  themePresets,
  wallpaperColourOverrides,
  type WallpaperPresentationColours,
  wallpaperSources,
} from '@/desktop/wallpaper-presets';
import { selectWallpaperColours } from '@runtipi/common/schemas/wallpaper-palette';

type Mode = 'light' | 'dark';
type Look = Pick<DesktopPreferences, 'preset' | 'colours' | 'wallpaper' | 'wallpaperMode' | 'wallpaperPreset' | 'appearance'>;

export const ownPicture = (look: Look) => (look.wallpaperMode === 'custom' ? look.appearance.wallpaperImage : null);
const pictureOf = (look: Look) => ownPicture(look) ?? wallpaperSources[resolveWallpaperKey(look)];

/** Everything that decides how a desktop is painted. */
const lookKey = (look: Look, mode: Mode) => {
  const { wallpaperUnsplash: _library, ...appearance } = look.appearance;
  return JSON.stringify([mode, look.preset, look.colours, look.wallpaperMode, pictureOf(look), appearance]);
};

async function coloursOf(look: Look, source: string): Promise<WallpaperPresentationColours | null> {
  if (!look.appearance.wallpaperColours) return null;
  if (!ownPicture(look)) return taggedWallpaperColours(source);
  const image = new Image();
  image.src = source;
  await image.decode();
  return selectWallpaperColours(imagePixels(image));
}

/** The rules that give the root its colours, for a page that has nothing but a root. */
const rootRules = () =>
  [...document.styleSheets]
    .flatMap((sheet) => {
      try {
        return [...sheet.cssRules];
      } catch {
        return [];
      }
    })
    .map(({ cssText }) => cssText)
    .filter((text) => /^[^{]*(:root|\bhtml\b)|^@(layer|media|supports)[^{]*\{[^{]*(:root|\bhtml\b)/.test(text) && text.includes('--'))
    .join('\n');

type Painted = { look: Look; mode: Mode; colours: WallpaperPresentationColours | null };
/** What a desktop has to say to be painted like `then` in a page that is painted like `now`. */
function differences(then: Painted, now: Painted): Record<string, string> {
  const frame = document.createElement('iframe');
  frame.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;border:0;visibility:hidden;pointer-events:none';
  frame.setAttribute('aria-hidden', 'true');
  document.body.append(frame);
  try {
    const page = frame.contentDocument;
    const view = frame.contentWindow as (Window & typeof globalThis) | null;
    if (!page || !view) return {};
    const rules = rootRules();
    const sheet = new view.CSSStyleSheet();
    sheet.replaceSync(rules);
    page.adoptedStyleSheets = [sheet];
    const root = page.documentElement;
    const known = rules.match(/--(?:desktop|orbis|workspace)-[\w-]+(?=\s*:)/g) ?? [];
    const read = ({ look, mode, colours }: Painted) => {
      root.removeAttribute('style');
      root.dataset.desktopPreset = colours?.preset ?? look.preset;
      root.dataset.desktopMode = mode;
      paintOwnColours(root, colours ? {} : ownColourVariables(look)?.[mode]);
      applyAppearanceRuntime(
        { ...look.appearance, ...desktopMaterialForMode(look.appearance, mode), ...wallpaperColourOverrides(colours) },
        mode,
        root,
      );
      const style = view.getComputedStyle(root);
      const names = [...known, ...[...root.style].filter((name) => name.startsWith('--'))];
      return new Map(names.map((name) => [name, style.getPropertyValue(name)]));
    };
    const [present, past] = [read(now), read(then)];
    return Object.fromEntries(
      [...new Set([...present.keys(), ...past.keys()])].flatMap((name) => {
        const value = past.get(name) ?? '';
        return value === (present.get(name) ?? '') ? [] : [[name, value || 'initial']];
      }),
    );
  } finally {
    frame.remove();
  }
}

const wallpaperWidth = (source: string) => (themePresets.some((preset) => presetWallpaperSources[preset] === source) ? smaller(source) : source);

/** Paints the copy of a desktop the way it was then. `source` gives the address of a picture that was uploaded. */
export async function paintPast(
  desktop: HTMLElement,
  then: { look: Look; mode: Mode },
  now: Painted,
  source: (hash: string) => Promise<string | undefined>,
) {
  const { look, mode } = then;
  if (lookKey(look, mode) === lookKey(now.look, now.mode)) return;
  const hash = ownPicture(look);
  const layer = desktop.querySelector<HTMLElement>('.desktop-wallpaper-layer');
  const kept = hash && hash === ownPicture(now.look) ? layer?.querySelector('img')?.src : undefined;
  const picture = hash ? (kept ?? (await source(hash)) ?? '') : wallpaperWidth(pictureOf(look));
  const colours = await coloursOf(look, hash ? picture : pictureOf(look));
  const { wallpaperFit, wallpaperX, wallpaperY, wallpaperDim, wallpaperBlur, lowEffects } = look.appearance;
  const filter = lowEffects || !wallpaperBlur ? '' : `blur(${wallpaperBlur}px)`;
  const position = `${wallpaperX}% ${wallpaperY}%`;
  const address = `url(${JSON.stringify(picture)})`;
  const variables = {
    ...differences({ look, mode, colours }, now),
    '--workspace-wallpaper-dim': mode === 'dark' ? '0.18' : '0',
    '--orbis-wallpaper-image': address,
    '--orbis-wallpaper-full': address,
    '--orbis-wallpaper-fit': wallpaperFit,
    '--orbis-wallpaper-filter': filter,
    '--orbis-wallpaper-scale': filter ? 'scale(1.08)' : '',
    '--orbis-wallpaper-position': position,
    '--orbis-wallpaper-dim': String(wallpaperDim / 100),
  };
  for (const [name, value] of Object.entries(variables)) desktop.style.setProperty(name, value);
  desktop.dataset.desktopPreset = colours?.preset ?? look.preset;
  desktop.dataset.desktopMode = mode;
  if (!layer) return;
  const image = document.createElement('img');
  image.src = picture;
  image.alt = '';
  Object.assign(image.style, { objectFit: wallpaperFit, objectPosition: position, filter, transform: filter ? 'scale(1.08)' : '' });
  for (const old of layer.querySelectorAll('img')) old.remove();
  layer.prepend(image);
  layer.style.setProperty('--wallpaper-dim', String(wallpaperDim / 100));
  layer.dataset.protect = String(Boolean(hash || wallpaperFit !== 'cover' || wallpaperX !== 50 || wallpaperY !== 0 || wallpaperDim || wallpaperBlur));
}
