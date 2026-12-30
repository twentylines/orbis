import { fieldsOf, mistakes } from './tool-fields';
import { type } from 'arktype';
import { canonicalJson, isRecord, once } from '@/common/values';
import { type LookPart, lookParts, withSaved } from '@runtipi/common/schemas/theme/decides';
import { revisionOf } from '@/common/revision';
import type { AgentApi } from './agent-api';
import { notUnderstood, ToolError } from './agent-input';
import { desktopPreferencesSchema } from '../desktop-preferences/desktop-preferences.dto';

type Values = Record<string, unknown>;

/** Saved for older versions. No part of the interface looks at them any more. */
const unused = [['windows'], ['workspace', 'wide'], ['workspace', 'layout', 'appView'], ['appearance', 'dockPlacement'], ['appearance', 'dockPins']];
const isUnused = (at: readonly string[], value: unknown) =>
  unused.some((path) => path.every((key, index) => at[index] === key)) || (at.join('.') === 'appearance.dockSize' && value === 'large');

function usable(fields: Values, at: string[] = []): Values {
  return Object.fromEntries(
    Object.entries(fields).flatMap(([key, field]) => {
      const here = [...at, key];
      if (isUnused(here, undefined)) return [];
      if (!isRecord(field)) return [[key, field]];
      const { properties, required, ...rest } = field;
      return [
        [
          key,
          {
            ...rest,
            ...(isRecord(properties) && { properties: usable(properties, here) }),
            ...(Array.isArray(required) && { required: required.filter((name) => !isUnused([...here, String(name)], undefined)) }),
            ...(Array.isArray(rest.enum) && { enum: rest.enum.filter((value) => !isUnused(here, value)) }),
          },
        ],
      ];
    }),
  );
}
/** Every preference that can be saved and does something, from the checks of the route itself. */
export const changeable = once((): Values => {
  const { colours: _ownColours, ...fields } = usable(fieldsOf(desktopPreferencesSchema));
  return fields;
});

/** One value that differs. Without `before` or `after` it was not there. */
export type ChangedValue = { path: string[]; before?: unknown; after?: unknown };
const whole = new Set(['bounds', 'lightMaterial', 'darkMaterial']);
const isWhole = (at: readonly string[]) => whole.has(at.at(-1) ?? '') || (at.length === 1 && (at[0] === 'home' || at[0] === 'weather'));
/** The values that differ, down to single settings. Lists, window places and the widgets of Home count as one value. */
export function changedValues(before: unknown, after: unknown, at: string[] = []): ChangedValue[] {
  if (canonicalJson(before) === canonicalJson(after)) return [];
  if (!isRecord(before) || !isRecord(after) || isWhole(at))
    return [{ path: at, ...(before !== undefined && { before }), ...(after !== undefined && { after }) }];
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) => changedValues(before[key], after[key], [...at, key]));
}
/** The other way round: values at their paths as one object. */
export function atPaths(values: readonly { path: string[]; value: unknown }[]): Values {
  const tree: Values = {};
  for (const { path, value } of values) {
    let place = tree;
    for (const key of path.slice(0, -1)) {
      place[key] ??= {};
      place = place[key] as Values;
    }
    place[path.at(-1) ?? ''] = value;
  }
  return tree;
}
export function without(values: Values, [key = '', ...rest]: readonly string[]): Values {
  const { [key]: value, ...others } = values;
  if (value === undefined) return values;
  return rest.length ? { ...values, [key]: isRecord(value) ? without(value, rest) : value } : others;
}
/** What was sent over what is saved. What was left out stays as it is, also inside of a preference. */
export function withChanges(sent: Values, saved: Values): Values {
  const next: Values = { ...saved };
  for (const [key, value] of Object.entries(sent)) {
    const before = Object.hasOwn(saved, key) ? saved[key] : undefined;
    next[key] = isRecord(value) && isRecord(before) && !whole.has(key) ? withChanges(value, before) : value;
  }
  return next;
}

const hint =
  'Send only what `fields` of get_desktop_preferences describes. Colours, presets and themes have their own tools: choose_look and change_colours.';
/** Checked here, so that nobody is asked to allow a change that cannot work. */
export function checkedDesktop(next: Values, unknown: string[] = []): Values {
  const checked = desktopPreferencesSchema(next);
  const wrong = [...unknown, ...(checked instanceof type.errors ? mistakes(checked) : [])];
  if (wrong.length || checked instanceof type.errors) throw new ToolError(notUnderstood(wrong, hint));
  return checked;
}

/** Leaves out what nothing looks at, so that nobody tries to change it. */
export const used = (values: Values) => unused.reduce(without, values);

/** What would be saved. What the theme decides stays as it was. `clear` names what was not there before. */
export function desktopChanges(sent: Values, saved: Values, decided: readonly LookPart[], clear: readonly string[][] = []): Values {
  const changed = clear.reduce(without, withChanges(sent, saved));
  const unknown = Object.keys(sent)
    .filter((key) => !Object.hasOwn(changeable(), key) && !isUnused([key], undefined))
    .map((key) => `${key} is not a preference`);
  const idle = changedValues(saved, changed)
    .filter(({ path, after }) => isUnused(path, after))
    .map(({ path }) => `${path.join('.')} does nothing in this version of Orbis`);
  const next = withSaved(changed, saved, decided);
  checkedDesktop(next, [...unknown, ...idle]);
  return next;
}

const lookOnly = new Set(['appLaunch', 'look', 'preset', 'mode', 'toolbarOrder', 'wallpaper', 'wallpaperMode', 'wallpaperPreset', 'workspace']);
/** Whether it changes only what the tools for the look change. */
export function onlyLook({ preferences, clear }: Values): boolean {
  if (preferences !== undefined && !isRecord(preferences)) return false;
  const sent = Object.entries(preferences ?? {}).flatMap(([key, value]) =>
    key === 'appearance' && isRecord(value) ? Object.keys(value).map((name) => [key, name]) : [[key]],
  );
  return [...sent, ...(Array.isArray(clear) ? clear : [])].every(
    (path) =>
      Array.isArray(path) &&
      (lookOnly.has(path[0]) || (path[0] === 'appearance' && /^(?:wallpaper|dock|accent$|themeColour$)/.test(String(path[1])))),
  );
}

/** What the theme of the account decides. Settings for it change nothing, so nobody is offered them. */
export async function decidedParts(api: AgentApi): Promise<{ parts: LookPart[]; classic: boolean; widgets: boolean }> {
  const chosen = await api.get('/themes/mine').catch(() => null);
  const named = isRecord(chosen) && Array.isArray(chosen.decides) ? chosen.decides : [];
  return {
    parts: named.filter((part): part is LookPart => typeof part === 'string' && Object.hasOwn(lookParts, part)),
    classic: isRecord(chosen) && chosen.bin === true,
    widgets: isRecord(chosen) && chosen.widgets === true,
  };
}

export async function desktop(api: AgentApi) {
  const [onboarding, preferences] = await Promise.all([api.get('/desktop-preferences/onboarding'), api.get('/desktop-preferences')]);
  if (!isRecord(onboarding) || !isRecord(preferences)) throw new ToolError('Desktop preferences are unavailable.');
  const generation = onboarding.generation ?? 'none';
  return { preferences, generation, revision: revisionOf({ generation, preferences }) };
}
