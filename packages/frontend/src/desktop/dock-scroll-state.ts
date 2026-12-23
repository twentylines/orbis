// Only the document and the panes that own page navigation move the menu bar.
export const pageScrollSelector = [
  '#desktop-content',
  '.desktop-window-content',
  '.store-catalogue-pane',
  '.store-preview-content',
  '.monitor-section-panels',
  '.monitor-section-navigation',
  '.monitor-sections',
  '.settings-category-panel',
  '.settings-sidebar',
  '.task-centre-scroll',
].join(', ');

export const dockModes = [
  { value: 'scroll', label: 'Compact on scroll' },
  { value: 'expanded', label: 'Always expanded' },
  { value: 'auto', label: 'Auto-hide' },
] as const;
export type DockMode = (typeof dockModes)[number]['value'];

export const dockStyles = [
  { value: 'bar', label: 'Bar' },
  { value: 'corner', label: 'Corner button' },
] as const;
export type DockStyle = (typeof dockStyles)[number]['value'];

export const dockStyle = (appearance: { dockSize?: string }): DockStyle => (appearance.dockSize === 'compact' ? 'corner' : 'bar');
export const dockStyleSettings = (style: DockStyle) => ({ dockSize: style === 'corner' ? ('compact' as const) : ('comfortable' as const) });

export function dockMode(appearance: { dockAutoHide?: boolean; dockCompactOnScroll?: boolean }): DockMode {
  if (appearance.dockAutoHide) return 'auto';
  return appearance.dockCompactOnScroll === false ? 'expanded' : 'scroll';
}

export function dockSettings(mode: DockMode) {
  return { dockAutoHide: mode === 'auto', dockCompactOnScroll: mode !== 'expanded' };
}

export const dockScrollMinExtent = 48;

export function dockScrollProgress(top: number, extent: number): number | null {
  if (!Number.isFinite(extent) || extent < dockScrollMinExtent) return null;
  return Math.max(0, Math.min(1, (Number.isFinite(top) ? top : 0) / extent));
}

export function dockScrollNearEnd(top: number, extent: number, viewport: number): boolean {
  if (![top, extent, viewport].every(Number.isFinite) || extent < dockScrollMinExtent || viewport <= 0) return false;
  return top >= 64 && extent - top <= Math.min(160, Math.max(48, viewport * 0.18));
}

export type DockScrollDirection = -1 | 1;
export const dockCollapseForMonitorChart = 'orbis-dock-collapse-for-monitor-chart';

export function dockScrollRoute(route: string, split: boolean): string | null {
  if (/^\/dashboard(?:[/?]|$)/.test(route)) return null;
  // App selection keeps the catalogue and its scroll gesture mounted on desktop.
  return (split && route.match(/^\/(?:app-store|apps)(?=[/?]|$)/)?.[0]) || route;
}

export type DockScrollState = { top: number; direction: DockScrollDirection | 0; distance: number; collapsed: boolean };

export const initialDockScroll = (top = 0): DockScrollState => ({ top, direction: 0, distance: 0, collapsed: false });

export type DockScrollSample = { travel: DockScrollState; extent: number };

// Scroll position belongs to each pane; visibility belongs to the whole dock.
// Newly mounted, resized or nonmoving siblings must not reopen a hidden dock.
export function sampleDockScroll(
  previous: DockScrollSample | undefined,
  top: number,
  extent: number,
  collapsed: boolean,
  held = false,
  wheelDirection?: DockScrollDirection,
): DockScrollSample {
  const position = Math.max(0, Math.min(Number.isFinite(top) ? top : 0, Math.max(0, Number.isFinite(extent) ? extent : 0)));
  const baseline = { ...initialDockScroll(position), collapsed: held ? false : collapsed };
  if (held || !previous || !Number.isFinite(extent) || extent < dockScrollMinExtent) return { travel: baseline, extent };
  const resized = Math.abs(previous.extent - extent) > 1;
  if (resized && !wheelDirection) return { travel: baseline, extent };
  // The first wheel can arrive while content still changes the extent. Start
  // from the previous position, accounting for any clamp imposed by the resize.
  const travel = resized && previous.travel.top > extent ? initialDockScroll(extent) : previous.travel;
  const delta = position - travel.top;
  if (wheelDirection && Math.abs(delta) > 1 && Math.sign(delta) !== wheelDirection) return { travel: baseline, extent };
  return { travel: advanceDockScroll({ ...travel, collapsed }, position, extent), extent };
}

// Actual travelled distance, rather than wheel intent, keeps short pages and
// overscroll inert. Ignore subpixel/one-pixel rounding and direction chatter.
export function advanceDockScroll(state: DockScrollState, top: number, extent: number, held = false): DockScrollState {
  const position = Math.max(0, Math.min(Number.isFinite(top) ? top : 0, Math.max(0, extent)));
  if (!Number.isFinite(extent) || extent < dockScrollMinExtent || held) return initialDockScroll(position);
  const delta = position - state.top;
  if (Math.abs(delta) <= 1) return state;
  if (position <= 12 && delta < 0) return initialDockScroll(position);
  const direction = delta > 0 ? 1 : -1;
  const distance = (direction === state.direction ? state.distance : 0) + Math.abs(delta);
  const collapsed = direction === -1 && distance >= 12 ? false : direction === 1 && distance >= 48 && position >= 64 ? true : state.collapsed;
  return { top: position, direction, distance, collapsed };
}
