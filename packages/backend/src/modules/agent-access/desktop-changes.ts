import { type } from 'arktype';
import { isRecord } from '@/common/values';
import { type LookPart, withSaved } from '@runtipi/common/schemas/theme/decides';
import { notUnderstood, ToolError } from './agent-input';
import { desktopPreferencesSchema } from '../desktop-preferences/desktop-preferences.dto';

type Values = Record<string, unknown>;

function fieldsOf(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(fieldsOf);
  if (!isRecord(schema)) return schema;
  const { $schema: _schema, additionalProperties, ...rest } = schema;
  return {
    ...Object.fromEntries(Object.entries(rest).map(([key, value]) => [key, fieldsOf(value)])),
    ...(isRecord(additionalProperties) && { additionalProperties: fieldsOf(additionalProperties) }),
  };
}

const described = fieldsOf(desktopPreferencesSchema.in.toJsonSchema({ fallback: ({ base }) => base }));
/** Every preference that can be saved with its values, from the checks of the route itself. */
export const changeable: Values = isRecord(described) && isRecord(described.properties) ? described.properties : {};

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
  const checked = desktopPreferencesSchema(next);
  const wrong = [
    ...Object.keys(sent)
      .filter((key) => !Object.hasOwn(changeable, key))
      .map((key) => `${key} is not a preference`),
    ...(checked instanceof type.errors ? checked.summary.split('\n') : []),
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
