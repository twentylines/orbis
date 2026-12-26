import type { WidgetSize } from './theme/registry.js';

export type WindowView = {
  /** Null for the rule of all apps. */
  app: string | null;
  name: string;
  opens: 'window' | 'tab' | 'maximized';
  bounds?: { x: number; y: number; width: number; height: number };
};
export type WallpaperView = {
  /** A built-in picture by its name, or where the picture comes from. */
  picture: string;
  /** The uploaded picture: /api/desktop-preferences/wallpaper?version=image */
  image?: string;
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

type Change<T> = { before: T; after: T };
/** What a person would see differently. Only the parts that change are there. Pictures of it are drawn by the browser. */
export type LookChange = {
  windows?: Change<WindowView[]> & { screen: { width: number; height: number } };
  wallpaper?: Change<WallpaperView>;
  home?: Change<HomeView>;
  bars?: Change<BarsView>;
  icons?: Change<IconView[]>;
};
