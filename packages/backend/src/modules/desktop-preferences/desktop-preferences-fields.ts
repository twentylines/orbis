import { isRecord } from '@/common/values';
import { BadRequestException } from '@nestjs/common';
import { type } from 'arktype';
import { desktopPreferencesSchema } from './desktop-preferences.dto';

type DesktopPreferences = typeof desktopPreferencesSchema.infer;
type Parts = { [name: string]: Parts };
/** What is saved piece by piece, so that two windows of the desktop can each keep their own app. */
const parts: Parts = { workspace: {}, appearance: {}, windows: {}, appLaunch: { apps: {} } };
const refuse = () => new BadRequestException('Orbis did not understand which settings changed. Reload the page and try again.');

function childOf(text: string) {
  try {
    return decodeURIComponent(text);
  } catch {
    throw refuse();
  }
}

function take(saved: unknown, sent: unknown, field: string, inside: Parts): object {
  const next = new Map<string, unknown>(isRecord(saved) ? Object.entries(saved) : []);
  const values = isRecord(sent) ? sent : {};
  const dot = field.indexOf('.');
  const part = field.slice(0, Math.max(0, dot));
  const within = Object.hasOwn(inside, part) ? inside[part] : undefined;
  if (part && !within && inside === parts) throw refuse();
  const name = within ? part : childOf(field);
  const value = Object.hasOwn(values, name) ? values[name] : undefined;
  if (within) next.set(name, take(next.get(name), value, field.slice(dot + 1), within));
  else if (value === undefined) next.delete(name);
  else next.set(name, value);
  return Object.fromEntries(next);
}

/**
 * Takes only the named fields of what was sent, so that nobody saves an older copy over what somebody else changed.
 * They are separated by spaces, as in "density workspace.pinnedApps". A named field that was not sent is removed.
 */
export function withFields(saved: DesktopPreferences, sent: DesktopPreferences, fields: string): DesktopPreferences {
  const whole = desktopPreferencesSchema(
    fields
      .split(' ')
      .filter(Boolean)
      .reduce<object>((next, field) => take(next, sent, field, parts), saved),
  );
  if (whole instanceof type.errors) throw refuse();
  return whole;
}
