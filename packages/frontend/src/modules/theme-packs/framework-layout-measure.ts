import type { FrameworkMeasurement, FrameworkProjectionHost } from '@runtipi/common/schemas/theme-framework-resolution';

export const frameworkSystemFont = 'system-ui, sans-serif';
export const frameworkSourceSans = '"Source Sans 3", system-ui, sans-serif';
export const frameworkLineHeight = 1.375;
export function frameworkFontFamily(family: string, verifiedFont?: string) {
  if (family === 'system') return frameworkSystemFont;
  if (family === 'source-sans') return frameworkSourceSans;
  return verifiedFont ? `"${verifiedFont}", ${frameworkSystemFont}` : frameworkSystemFont;
}

export function createFrameworkMeter(element: HTMLElement, verifiedFont?: string): FrameworkProjectionHost['measureText'] {
  const cache = new Map<string, FrameworkMeasurement>();
  return (text, width, scale, family) => {
    const key = JSON.stringify([text, width, scale, family]);
    const previous = cache.get(key);
    if (previous) return previous;
    // Projection may revisit a group while resolving a dock or float. Bound the
    // number of actual synchronous browser measurements as well as node work.
    if (cache.size >= 512) throw new RangeError('projection-work-budget');
    element.textContent = text;
    element.style.fontFamily = frameworkFontFamily(family, verifiedFont);
    element.style.fontSize = `${16 * scale}px`;
    element.style.width = 'min-content';
    const minWidth = element.getBoundingClientRect().width;
    element.style.width = `${Math.max(1, width)}px`;
    const height = Math.max(1, element.getBoundingClientRect().height);
    const result = { minWidth, height };
    cache.set(key, result);
    return result;
  };
}
