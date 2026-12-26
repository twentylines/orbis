type Values = Record<string, unknown>;
const isRecord = (value: unknown): value is Values => typeof value === 'object' && value !== null && !Array.isArray(value);
const inside = ['workspace', 'appearance', 'windows'];
/** The names travel in a header, which has to stay short. */
const most = 40;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const keysOf = (...values: Values[]) => [...new Set(values.flatMap(Object.keys))];

/** What is different between two states, as in "density" and "workspace.pinnedApps". The server saves only what is named. */
export function changedFields(next: object, before: object): string[] {
  const [now, was] = [next as Values, before as Values];
  return keysOf(now, was).flatMap((key) => {
    const [a, b] = [now[key], was[key]];
    if (same(a, b)) return [];
    if (!inside.includes(key) || !isRecord(a) || !isRecord(b)) return [key];
    const children = keysOf(a, b).filter((child) => !same(a[child], b[child]) && !(key === 'appearance' && child === 'wallpaperUnsplash'));
    return children.length > most ? [key] : children.map((child) => `${key}.${encodeURIComponent(child)}`);
  });
}
