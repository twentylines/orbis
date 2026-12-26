/** Whether the value is an object with exactly these fields, each of them as its check asks. */
export const holds = <T extends object>(value: unknown, fields: { [Name in keyof Required<T>]: (field: unknown) => boolean }): value is T =>
  typeof value === 'object' &&
  value !== null &&
  Object.keys(value).every((name) => Object.hasOwn(fields, name)) &&
  Object.keys(fields).every((name) => fields[name as keyof T]((value as T)[name as keyof T]));
