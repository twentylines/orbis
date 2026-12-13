import { frameworkVisibleFrame, type FrameworkProjection, type FrameworkRect } from '@runtipi/common/schemas/theme-framework-resolution';

const layers = [
  { id: 'layer.dialogs', name: 'dialog', minWidth: 272, minHeight: 260 },
  { id: 'layer.notifications', name: 'notice', minWidth: 256, minHeight: 168 },
] as const;
type LayerName = (typeof layers)[number]['name'];

export function frameworkOverlayRegions(projection: FrameworkProjection): Partial<Record<LayerName, FrameworkRect>> {
  if (projection.status !== 'resolved') return {};
  const regions: Partial<Record<LayerName, FrameworkRect>> = {};
  const safe = projection.viewport;
  for (const { id, name, minWidth, minHeight } of layers) {
    const node = projection.nodes.find((entry) => entry.id === id);
    if (!node || (node.placement === 'host' && node.parent === null)) continue;
    const slot = frameworkVisibleFrame(projection, id);
    if (!slot) {
      if (name === 'dialog') regions.dialog = safe;
      else {
        const width = Math.min(420, safe.width);
        const offset = Math.min(110, Math.max(0, safe.height - minHeight));
        regions.notice = { x: safe.x + safe.width - width, y: safe.y + offset, width, height: safe.height - offset };
      }
      continue;
    }
    const width = Math.min(safe.width, Math.max(slot.width, minWidth));
    const height = Math.min(safe.height, Math.max(slot.height, minHeight));
    regions[name] = {
      x: Math.max(safe.x, Math.min(slot.x, safe.x + safe.width - width)),
      y: Math.max(safe.y, Math.min(slot.y, safe.y + safe.height - height)),
      width,
      height,
    };
  }
  return regions;
}

export function applyFrameworkOverlayRegions(root: HTMLElement, regions: ReturnType<typeof frameworkOverlayRegions> = {}) {
  for (const { name } of layers) {
    const region = regions[name];
    root.toggleAttribute(`data-framework-${name}-region`, Boolean(region));
    for (const edge of ['x', 'y', 'width', 'height'] as const) {
      const property = `--orbis-overlay-${name}-${edge}`;
      if (region) root.style.setProperty(property, `${region[edge]}px`);
      else root.style.removeProperty(property);
    }
  }
}
