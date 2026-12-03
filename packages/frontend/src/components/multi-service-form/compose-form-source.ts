import { dynamicComposeSchemaYaml, type DynamicComposeSchemaYaml } from '@runtipi/common/schemas/compose-yaml';
import { dynamicComposeSchemaArk } from '@runtipi/common/schemas/dynamic-compose-ark';
import { convertLegacyToYaml, convertYamlToLegacy } from '@runtipi/common/schemas/utils/convert-legacy-schema';
import { type } from 'arktype';
import { parseDocument } from 'yaml';
import { deepClean } from '@/utils/objects';

export function readComposeYaml(value: string): unknown {
  const document = parseDocument(value);
  if (document.errors.length || document.warnings.length) throw new Error('Invalid or unsupported Compose YAML.');
  return document.toJS();
}

export function composeExtras(source: DynamicComposeSchemaYaml) {
  const { services: _services, 'x-runtipi': _metadata, ...extras } = source;
  return extras;
}

function sameComposeValue(source: unknown, converted: unknown): boolean {
  if (source === converted) return true;
  if (!source || typeof source !== 'object' || !converted || typeof converted !== 'object' || Array.isArray(source) !== Array.isArray(converted)) {
    return false;
  }
  const left = source as Record<string, unknown>;
  const right = converted as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && sameComposeValue(left[key], right[key]));
}

export function structuredComposeFromYaml(data: unknown) {
  const source = dynamicComposeSchemaYaml(data);
  if (source instanceof type.errors) return null;
  try {
    const projected = dynamicComposeSchemaArk(deepClean(convertYamlToLegacy(source)));
    // The form stores services and top-level Compose extras. It cannot persist overrides.
    if (projected instanceof type.errors || projected.overrides?.length) return null;
    const converted = convertLegacyToYaml(projected);
    return sameComposeValue(source.services, converted.services) && sameComposeValue(source['x-runtipi'], converted['x-runtipi']) ? projected : null;
  } catch {
    return null;
  }
}
