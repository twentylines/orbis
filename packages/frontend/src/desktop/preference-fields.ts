type Values = Record<string, unknown>;
const isRecord = (value: unknown): value is Values => typeof value === 'object' && value !== null && !Array.isArray(value);
type Parts = { [name: string]: Parts };
/** What is saved piece by piece. The server knows the same. */
const parts: Parts = { workspace: {}, appearance: {}, windows: {}, appLaunch: { apps: {} } };
export const savedInPieces = (key: string) => Object.hasOwn(parts, key);
/** The names travel in a header, which has to stay short. */
const most = 40;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const keysOf = (...values: Values[]) => [...new Set(values.flatMap(Object.keys))];

function differences(now: Values, was: Values, inside: Parts): string[] {
  return keysOf(now, was).flatMap((key) => {
    const [a, b, name] = [now[key], was[key], encodeURIComponent(key)];
    if (same(a, b)) return [];
    const within = Object.hasOwn(inside, key) ? inside[key] : undefined;
    if (!within || !isRecord(a) || !isRecord(b)) return [name];
    const found = differences(a, b, within).filter((child) => !(key === 'appearance' && child === 'wallpaperUnsplash'));
    return found.length > most ? [name] : found.map((child) => `${name}.${child}`);
  });
}

/** What is different between two states, as in "density" and "workspace.pinnedApps". The server saves only what is named. */
export const changedFields = (next: object, before: object) => differences(next as Values, before as Values, parts);
/** Whether one of two such names is the other, or is a part of it. */
const overlap = (a: string, b: string) => a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);
/** Those of the named fields in which two states are the same. */
export function sameFields(names: string[], a: object, b: object) {
  const different = changedFields(a, b);
  return names.filter((name) => !different.some((other) => overlap(name, other)));
}
