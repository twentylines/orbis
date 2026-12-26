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

export function schemaOf(schema: Type<unknown>) {
  return describe(schema.in.toJsonSchema({ fallback: ({ base }) => base }));
}

export function fieldsOf(schema: Type<unknown>) {
  const described = schemaOf(schema);
  return isRecord(described) && isRecord(described.properties) ? described.properties : {};
}

export function mistakes(errors: ArkErrors) {
  return errors.map((error) => `${error.propString || 'body'} must be ${error.expected}`);
}

export function validate(schema: Type<unknown>, values: unknown, hint: string) {
  const checked = schema(values);
  if (checked instanceof type.errors) throw new ToolError(notUnderstood(mistakes(checked), hint));
  return checked;
}
