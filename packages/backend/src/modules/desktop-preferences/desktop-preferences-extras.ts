import { revisionOf } from '@/common/revision';
import { isRecord } from '@/common/values';
import { homeGridSchema } from '@runtipi/common/schemas/workspace-layout';
import { weatherPlaceSchema } from '@runtipi/common/schemas/weather';
import { type } from 'arktype';
import { desktopIconsSchema, desktopWidgetsSchema } from './desktop-preferences.dto';
import { usableOwnColours } from './own-colours.schema';

/**
 * Preferences that Orbis 0.9.15 build 261226d does not know. Its backups refuse a preferences file that holds one of them, and saving
 * drops them. So they are kept in a file of their own, and return after somebody went back to that build and updated again.
 * A new preference belongs here until no published build lacks it.
 */
const extras = [
  { within: 'workspace', key: 'grid', section: 'dashboard', schema: homeGridSchema, beside: ['order', 'hidden', 'wide'] },
  { within: 'workspace', key: 'desktopIcons', section: 'dashboard', schema: desktopIconsSchema },
  { within: 'workspace', key: 'desktopWidgets', section: 'dashboard', schema: desktopWidgetsSchema },
  { key: 'colours', section: 'themes', schema: usableOwnColours },
  { key: 'weather', section: 'dashboard', schema: weatherPlaceSchema },
] as const satisfies readonly Extra[];

type Extra = {
  /** The object of the preferences that holds it. Without one it stands at the top. */
  within?: 'workspace' | 'appearance';
  key: string;
  /** The part of a settings backup it belongs to. Only these two have room that the published build ignores. */
  section: 'dashboard' | 'themes';
  schema: (value: unknown) => unknown;
  /** Values next to it that it was made for. When the published build changes one of them, that change is newer and counts. */
  beside?: readonly string[];
};
type Values = Record<string, unknown>;

const list: readonly Extra[] = extras;
const nameOf = ({ within, key }: Extra) => (within ? `${within}.${key}` : key);
const holderOf = (value: Values, { within }: Extra) => {
  const holder = within ? value[within] : value;
  return isRecord(holder) ? holder : undefined;
};
const markOf = (holder: Values, { beside = [] }: Extra) => (beside.length ? revisionOf(beside.map((key) => holder[key])) : undefined);
const understood = ({ schema }: Extra, value: unknown) => {
  const checked = value === undefined ? undefined : schema(value);
  return checked instanceof type.errors ? undefined : checked;
};

export const holdsExtras = (value: unknown) => isRecord(value) && list.some((extra) => holderOf(value, extra)?.[extra.key] !== undefined);

export function withoutExtras<T extends object>(value: T): { known: T; found: Values } {
  const known: Values = Object.fromEntries(Object.entries(value));
  const found: Values = {};
  for (const extra of list) {
    const holder = holderOf(known, extra);
    if (!holder || !Object.hasOwn(holder, extra.key)) continue;
    const { [extra.key]: taken, ...rest } = holder;
    if (taken !== undefined) found[nameOf(extra)] = taken;
    if (extra.within) known[extra.within] = rest;
    else delete known[extra.key];
  }
  return { known: known as T, found };
}

/** An extra that is broken or that nobody here knows is only missing. */
export function withExtras<T>(value: T, found: unknown, wanted: (extra: Extra, holder: Values) => boolean = () => true): T {
  if (!isRecord(value)) return value;
  const next: Values = { ...value };
  for (const extra of list) {
    const holder = holderOf(next, extra);
    if (!holder) continue;
    const { [extra.key]: own, ...rest } = holder;
    const kept = isRecord(found) && wanted(extra, holder) ? found[nameOf(extra)] : undefined;
    const taken = understood(extra, own) ?? understood(extra, kept);
    const whole = taken === undefined ? rest : { ...rest, [extra.key]: taken };
    if (extra.within) next[extra.within] = whole;
    else if (taken === undefined) delete next[extra.key];
    else next[extra.key] = taken;
  }
  return next as T;
}

export const extrasOf = (section: Extra['section'], found: Values) =>
  Object.fromEntries(
    list.flatMap((extra) => (extra.section === section && Object.hasOwn(found, nameOf(extra)) ? [[nameOf(extra), found[nameOf(extra)]]] : [])),
  );

const storedSchema = type({ version: '1', generation: 'string | null', values: { '[string]': { value: 'unknown', 'mark?': 'string' } } });
export type StoredExtras = typeof storedSchema.infer;

/** `generation` names the last reset. A build that does not know this file does not clear it, so after a reset it says nothing any more. */
export function readExtras(text: string | undefined, generation: string | null): StoredExtras {
  const nothing: StoredExtras = { version: 1, generation, values: {} };
  if (!text) return nothing;
  try {
    const stored = storedSchema(JSON.parse(text));
    // A backup of everything comes back without the last reset, so then the file is not older than it.
    return stored instanceof type.errors || (generation && stored.generation !== generation) ? nothing : { ...stored, generation };
  } catch {
    return nothing;
  }
}

export function joinExtras<T>(value: T, { values }: StoredExtras): T {
  const found = Object.fromEntries(Object.entries(values).map(([name, { value }]) => [name, value]));
  return withExtras(value, found, (extra, holder) => values[nameOf(extra)]?.mark === markOf(holder, extra));
}

export function splitExtras<T extends object>(value: T, before: StoredExtras): { known: T; stored: StoredExtras } {
  const { known, found } = withoutExtras(value);
  const names = new Set(list.map(nameOf));
  const values = Object.fromEntries(Object.entries(before.values).filter(([name]) => !names.has(name)));
  for (const extra of list) {
    const name = nameOf(extra);
    const mark = markOf(holderOf(known as Values, extra) ?? {}, extra);
    if (Object.hasOwn(found, name)) values[name] = { value: found[name], ...(mark && { mark }) };
  }
  return { known, stored: { ...before, values } };
}
