import { type, type Type, type ArkErrors } from 'arktype';
import { isRecord } from '@/common/values';
import { notUnderstood, ToolError } from './agent-input';

function describe(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(describe);
  if (!isRecord(schema)) return schema;
  const { $schema: _schema, additionalProperties, ...rest } = schema;
  return {
    ...Object.fromEntries(Object.entries(rest).map(([key, value]) => [key, describe(value)])),
    ...(isRecord(additionalProperties) && { additionalProperties: describe(additionalProperties) }),
  };
}

export function fieldsOf(schema: Type<unknown>) {
  const described = describe(schema.in.toJsonSchema({ fallback: ({ base }) => base }));
  return isRecord(described) && isRecord(described.properties) ? described.properties : {};
}

export function mistakes(errors: ArkErrors) {
  return errors.map((error) => `${error.path.join('.') || 'body'} must be ${error.expected}`);
}

export function validate(schema: Type<unknown>, values: unknown, hint: string) {
  const checked = schema(values);
  if (checked instanceof type.errors) throw new ToolError(notUnderstood(mistakes(checked), hint));
  return checked;
}
