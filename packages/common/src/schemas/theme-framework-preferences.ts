import { type } from 'arktype';
import { frameworkIdSchema, frameworkValueSchema, type ThemeFrameworkDocument } from './theme-framework-contract.js';
import { frameworkSettingAllows } from './theme-framework-validation.js';

export const frameworkThemeVersionSchema = type('string').and(/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/);
export const frameworkThemeReferenceSchema = type({ id: frameworkIdSchema, version: frameworkThemeVersionSchema }).onUndeclaredKey('reject');
export const frameworkSettingValuesSchema = type({ key: frameworkIdSchema, value: frameworkValueSchema })
  .onUndeclaredKey('reject')
  .array()
  .atMostLength(96);
const revision = type('0 <= number.integer <= 9007199254740991');
const selection = type({ kind: "'inherit' | 'default'" })
  .onUndeclaredKey('reject')
  .or(type({ kind: "'framework'", theme: frameworkThemeReferenceSchema }).onUndeclaredKey('reject'));
const namespace = type({
  id: frameworkIdSchema,
  settingsVersion: '1 <= number.integer <= 9999',
  values: frameworkSettingValuesSchema,
}).onUndeclaredKey('reject');
export const frameworkThemePreferencesSchema = type({
  revision,
  selection,
  namespaces: namespace.array().atMostLength(24),
}).onUndeclaredKey('reject');
export const frameworkSelectionUpdateSchema = type({ expectedRevision: revision, selection }).onUndeclaredKey('reject');
export const frameworkSettingsUpdateSchema = type({ expectedRevision: revision, values: frameworkSettingValuesSchema }).onUndeclaredKey('reject');
export type FrameworkThemePreferences = typeof frameworkThemePreferencesSchema.infer;
export type FrameworkThemeReference = typeof frameworkThemeReferenceSchema.infer;
export type FrameworkSettingValues = typeof frameworkSettingValuesSchema.infer;
export type FrameworkSettingValue = typeof frameworkValueSchema.infer;

export function frameworkSettingsMatch(document: ThemeFrameworkDocument, values: unknown): values is FrameworkSettingValues {
  if (!frameworkSettingValuesSchema.allows(values)) return false;
  const byKey = new Map(document.settings.map((setting) => [setting.key, setting]));
  const seen = new Set<string>();
  for (const item of values) {
    const setting = byKey.get(item.key);
    if (!setting || seen.has(item.key) || !frameworkSettingAllows(setting, item.value, document.assets)) return false;
    seen.add(item.key);
  }
  return true;
}

export function frameworkSettingsDefaults(document: ThemeFrameworkDocument, values: FrameworkSettingValues) {
  const effective = new Map<string, FrameworkSettingValue>(document.settings.map(({ key, default: value }) => [key, value]));
  for (const { key, value } of values) effective.set(key, value);
  return effective;
}
