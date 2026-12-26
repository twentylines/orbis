import { isRecord } from '@/common/values';
import { BadRequestException } from '@nestjs/common';
import { type } from 'arktype';
import { desktopPreferencesSchema } from './desktop-preferences.dto';

type DesktopPreferences = typeof desktopPreferencesSchema.infer;
const inside = new Set(['workspace', 'appearance', 'windows']);
const refuse = () => new BadRequestException('Orbis did not understand which settings changed. Reload the page and try again.');

function childOf(text: string) {
  try {
    return decodeURIComponent(text);
  } catch {
    throw refuse();
  }
}

/**
 * Takes only the named fields of what was sent, so that nobody saves an older copy over what somebody else changed.
 * They are separated by spaces, as in "density workspace.pinnedApps". A named field that was not sent is removed.
 */
export function withFields(saved: DesktopPreferences, sent: DesktopPreferences, fields: string): DesktopPreferences {
  const next = new Map<string, unknown>(Object.entries(saved));
  const values: Record<string, unknown> = sent;
  for (const field of fields.split(' ').filter(Boolean)) {
    const dot = field.indexOf('.');
    const name = dot < 0 ? field : field.slice(0, dot);
    const value = Object.hasOwn(values, name) ? values[name] : undefined;
    if (dot < 0) {
      if (value === undefined) next.delete(name);
      else next.set(name, value);
      continue;
    }
    if (!inside.has(name)) throw refuse();
    const child = childOf(field.slice(dot + 1));
    const before = next.get(name);
    const holder = new Map<string, unknown>(isRecord(before) ? Object.entries(before) : []);
    if (isRecord(value) && Object.hasOwn(value, child)) holder.set(child, value[child]);
    else holder.delete(child);
    next.set(name, Object.fromEntries(holder));
  }
  const whole = desktopPreferencesSchema(Object.fromEntries(next));
  if (whole instanceof type.errors) throw refuse();
  return whole;
}
