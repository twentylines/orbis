import type { DesktopWindowBounds } from '@runtipi/common/schemas';

export type WindowArea = DesktopWindowBounds;
export function horizontalWindowArea(viewportWidth: number, inset = 24) {
  const x = Math.round(Math.max(0, Math.min(inset, viewportWidth / 2)));
  return { x, width: Math.max(1, Math.floor(viewportWidth - x * 2)) };
}
