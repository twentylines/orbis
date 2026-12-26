import { isRecord } from '@/common/values';

type Property = {
  description?: string;
  type: 'string' | 'integer' | 'boolean' | 'object' | 'array';
  enum?: readonly string[];
  pattern?: string;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  items?: Property;
  maxItems?: number;
  properties?: Record<string, Property>;
  additionalProperties?: Property;
  required?: readonly string[];
};
export type ToolInput = Record<string, Property>;

export class ToolError extends Error {}

/** The first line is for people, the rest lets an AI correct itself. */
export const notUnderstood = (lines: string[], hint?: string) =>
  ['Orbis did not understand all of this change, so nothing was saved.', ...lines.slice(0, 20), ...(hint ? [hint] : [])].join('\n');

export const objectSchema = (properties: ToolInput, required: readonly string[] = []) => ({
  type: 'object' as const,
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

function check(name: string, value: unknown, rule: Property): void {
  const wrong = (expected: string) => new ToolError(`"${name}" must be ${expected}.`);
  switch (rule.type) {
    case 'string':
      if (typeof value !== 'string') throw wrong('text');
      if (rule.enum && !rule.enum.includes(value)) throw wrong(`one of ${rule.enum.join(', ')}`);
      if (value.length > (rule.maxLength ?? 512)) throw wrong(`at most ${rule.maxLength ?? 512} characters`);
      if (rule.pattern && !new RegExp(rule.pattern).test(value)) throw wrong(rule.description ? `valid (${rule.description})` : 'valid');
      return;
    case 'integer':
      if (
        typeof value !== 'number' ||
        !Number.isSafeInteger(value) ||
        value < (rule.minimum ?? 0) ||
        value > (rule.maximum ?? Number.MAX_SAFE_INTEGER)
      )
        throw wrong(`a whole number from ${rule.minimum ?? 0}${rule.maximum === undefined ? '' : ` to ${rule.maximum}`}`);
      return;
    case 'boolean':
      if (typeof value !== 'boolean') throw wrong('true or false');
      return;
    case 'array':
      if (!Array.isArray(value) || !value.length || value.length > (rule.maxItems ?? 100))
        throw wrong(`a list of 1 to ${rule.maxItems ?? 100} items`);
      for (const item of value) if (rule.items) check(name, item, rule.items);
      return;
    case 'object':
      if (!isRecord(value)) throw wrong('an object');
      if (rule.additionalProperties) for (const item of Object.values(value)) check(name, item, rule.additionalProperties);
      if (rule.properties) checkProperties(value, rule.properties, rule.required, `${name}.`);
  }
}

function checkProperties(input: Record<string, unknown>, properties: ToolInput, required: readonly string[] = [], prefix = '') {
  for (const key of required) if (input[key] === undefined) throw new ToolError(`"${prefix}${key}" is required.`);
  for (const [key, value] of Object.entries(input)) {
    const rule = Object.hasOwn(properties, key) ? properties[key] : undefined;
    if (!rule) throw new ToolError(`"${prefix}${key}" is not known here. Use ${Object.keys(properties).join(', ') || 'no options'}.`);
    if (value !== undefined) check(prefix + key, value, rule);
  }
}

export function checkInput(input: unknown, properties: ToolInput, required?: readonly string[]) {
  const values = input ?? {};
  if (!isRecord(values)) throw new ToolError('The tool options must be an object.');
  checkProperties(values, properties, required);
  return values;
}
