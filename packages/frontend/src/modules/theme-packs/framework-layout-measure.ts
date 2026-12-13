import type { FrameworkMeasurement, FrameworkProjectionHost } from '@runtipi/common/schemas/theme-framework-resolution';

export const frameworkSystemFont = 'system-ui, sans-serif';
export const frameworkSourceSans = '"Source Sans 3", system-ui, sans-serif';
export const frameworkLineHeight = 1.375;
export function frameworkFontFamily(family: string, verifiedFont?: string) {
  if (family === 'system') return frameworkSystemFont;
  if (family === 'source-sans') return frameworkSourceSans;
  return verifiedFont ? `"${verifiedFont}", ${frameworkSystemFont}` : frameworkSystemFont;
}

const measurementLimit = 512;

export function createFrameworkMeter(element: HTMLElement, verifiedFont?: string) {
  const cache = new Map<string, FrameworkMeasurement>();
  return {
    forProjection(language: string | null, pixelRatio: number): FrameworkProjectionHost['measureText'] {
      let measured = 0;
      return (text, width, scale, family) => {
        const key = JSON.stringify([text, width, scale, family, language, pixelRatio]);
        const previous = cache.get(key);
        if (previous) return previous;
        if (measured++ >= measurementLimit) throw new RangeError('projection-work-budget');
        element.textContent = text;
        element.style.fontFamily = frameworkFontFamily(family, verifiedFont);
        element.style.fontSize = `${16 * scale}px`;
        element.style.width = 'min-content';
        const minWidth = element.getBoundingClientRect().width;
        element.style.width = `${Math.max(1, width)}px`;
        const height = Math.max(1, element.getBoundingClientRect().height);
        const result = { minWidth, height };
        if (cache.size >= measurementLimit) {
          const oldest = cache.keys().next();
          if (!oldest.done) cache.delete(oldest.value);
        }
        cache.set(key, result);
        return result;
      };
    },
    clear() {
      cache.clear();
    },
  };
}
