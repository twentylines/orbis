import { ArkErrors, type Type } from 'arktype';

declare const __orbisSchemas: Map<string, Type>;
declare const $ark: Record<string, unknown>;
const results: Record<string, unknown> = {};
for (const [key, schema] of __orbisSchemas) {
  try {
    const calls = [undefined, {}, []].map((input) => {
      const result = schema(input);
      return result instanceof ArkErrors ? { errors: result.summary } : { value: result };
    });
    // ArkType numbers default functions by registration order, which changes with lazy initialization.
    const expression = schema.expression.replace(/Function\((fn\d+)\)/g, (_, id) => Function.prototype.toString.call($ark[id]));
    results[key] = { expression, calls };
  } catch (cause) {
    throw new Error(`Could not use ${key}`, { cause });
  }
}
process.stdout.write(JSON.stringify(results));
