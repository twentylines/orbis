import type { ColourPreset, Palette, PaletteMode } from './colour-palette.js';
import type { WidgetSize } from './theme/registry.js';

export type WindowView = {
  /** Null for the rule of all apps. */
  app: string | null;
  name: string;
  opens: 'window' | 'tab' | 'maximized';
  bounds?: { x: number; y: number; width: number; height: number };
};
export type WallpaperPhoto = { id: string; title: string; author: string; licence: string; source: string; image: string };
export type WallpaperView = {
  /** A built-in picture by its name, or where the picture comes from. */
  picture: string;
  /** The uploaded picture: /api/desktop-preferences/wallpaper?version=image */
  image?: string;
  /** The built-in picture that goes with the colours now, and the colour it is tinted with. */
  shown?: ColourPreset;
  tint?: string;
  fit: 'cover' | 'contain';
  x: number;
  y: number;
  dim: number;
  blur: number;
};
export type HomeTileView = { id: string; name: string; kind: 'card' | 'widget'; size: WidgetSize; widget?: string; only?: string };
export type HomeView = { tiles: HomeTileView[]; pinned: { app: string; name: string }[]; allApps: boolean };
export type BarsView = { top: { id: string; name: string }[]; bottom: 'bar' | 'corner'; hides: 'on scroll' | 'never' | 'automatic' };
/** An icon of a classic desktop. Without a place it flows behind the others. */
export type IconView = { id: string; name: string; place?: [column: number, row: number]; binned?: true };
/** The colours that show, by the name of the preset or theme. A theme can have one mode only. */
export type ColoursView = {
  name: string;
  theme?: string;
  modes: Partial<Record<PaletteMode, Palette>>;
  /** The one that a theme brings for these colours. */
  wallpaper?: { name: string; url?: string };
};

type Change<T> = { before: T; after: T };
/** What a person would see differently. Only the parts that change are there. Pictures of it are drawn by the browser. */
export type LookChange = {
  photo?: WallpaperPhoto;
  colours?: Change<ColoursView>;
  windows?: Change<WindowView[]> & { screen: { width: number; height: number } };
  wallpaper?: Change<WallpaperView>;
  home?: Change<HomeView>;
  bars?: Change<BarsView>;
  icons?: Change<IconView[]>;
};

type Bounds = NonNullable<WindowView['bounds']>;
/** The one window that a change is about, when its place can be drawn. */
export function drawnWindow(windows: LookChange['windows']) {
  if (!windows) return;
  const { screen } = windows;
  const keyOf = ({ app }: WindowView) => app ?? '';
  const changed = [...new Set([...windows.before, ...windows.after].map(keyOf))].filter(
    (key) => JSON.stringify(windows.before.find((one) => keyOf(one) === key)) !== JSON.stringify(windows.after.find((one) => keyOf(one) === key)),
  );
  const [app] = changed;
  const after = windows.after.find((one) => keyOf(one) === app);
  if (!app || changed.length !== 1 || !after) return;
  const place = (one?: WindowView): Bounds | undefined => (one?.opens === 'maximized' ? { x: 0, y: 0, ...screen } : one?.bounds);
  const [from, to] = [place(windows.before.find((one) => keyOf(one) === app)), place(after)];
  return to && { app, name: after.name, screen, after: to, ...(from && { before: from }) };
}
