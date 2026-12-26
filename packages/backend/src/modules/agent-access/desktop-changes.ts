import { fieldsOf, mistakes } from './tool-fields';
import { type } from 'arktype';
import { isRecord, sameJson } from '@/common/values';
import { type LookPart, withSaved } from '@runtipi/common/schemas/theme/decides';
import { notUnderstood, ToolError } from './agent-input';
import { desktopPreferencesSchema } from '../desktop-preferences/desktop-preferences.dto';

type Values = Record<string, unknown>;

export const changeable: Values = fieldsOf(desktopPreferencesSchema);

function editable(field: unknown, omit: string[]) {
  if (!isRecord(field) || !isRecord(field.properties)) return {};
  for (const key of omit) delete field.properties[key];
  if (Array.isArray(field.required)) field.required = field.required.filter((key) => !omit.includes(key));
  return field.properties;
}
delete changeable.windows;
const appearance = editable(changeable.appearance, ['dockPlacement', 'dockPins']);
if (isRecord(appearance.dockSize) && Array.isArray(appearance.dockSize.enum))
  appearance.dockSize.enum = appearance.dockSize.enum.filter((size) => size !== 'large');
const workspace = editable(changeable.workspace, ['wide']);
editable(workspace.layout, ['appView']);

const whole = new Set(['bounds', 'lightMaterial', 'darkMaterial']);
/** What was sent over what is saved. What was left out stays as it is, also inside of a preference. */
export function withChanges(sent: Values, saved: Values): Values {
  const next: Values = { ...saved };
  for (const [key, value] of Object.entries(sent)) {
    const before = Object.hasOwn(saved, key) ? saved[key] : undefined;
    next[key] = isRecord(value) && isRecord(before) && !whole.has(key) ? withChanges(value, before) : value;
  }
  return next;
}

/** What would be saved. Checked here, so that nobody is asked to allow a change that cannot work. */
export function desktopChanges(sent: Values, saved: Values, decided: readonly LookPart[]): Values {
  const next = withSaved(withChanges(sent, saved), saved, decided);
  const inert = ['windows', 'appearance.dockPlacement', 'appearance.dockPins', 'workspace.layout.appView', 'workspace.wide'];
  const value = (source: Values, path: string) => path.split('.').reduce<unknown>((at, key) => (isRecord(at) ? at[key] : undefined), source);
  if (value(sent, 'appearance.dockSize') === 'large') inert.push('appearance.dockSize');
  const unused = inert.filter((path) => value(sent, path) !== undefined && !sameJson(value(sent, path), value(saved, path)));
  if (isRecord(next.workspace)) {
    next.workspace = {
      wide: [],
      ...next.workspace,
      ...(isRecord(next.workspace.layout) && { layout: { appView: 'cards', ...next.workspace.layout } }),
    };
  }
  const checked = desktopPreferencesSchema(next);
  const wrong = [
    ...Object.keys(sent)
      .filter((key) => key !== 'windows' && !Object.hasOwn(changeable, key))
      .map((key) => `${key} is not a preference`),
    ...unused.map((path) => `${path} has no effect on this desktop`),
    ...(checked instanceof type.errors ? mistakes(checked) : []),
  ];
  if (wrong.length)
    throw new ToolError(
      notUnderstood(
        wrong,
        'Send only what `fields` of get_desktop_preferences describes. Own colours for backgrounds, surfaces, text or borders are not preferences: they need a theme, so read get_theme_guide first.',
      ),
    );
  return next;
}
