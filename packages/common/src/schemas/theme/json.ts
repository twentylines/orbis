import type { Place, Report } from './messages.js';

export type JsonNode = Place &
  (
    | { type: 'object'; entries: Map<string, { key: Place; node: JsonNode }> }
    | { type: 'array'; items: JsonNode[] }
    | { type: 'string'; value: string }
    | { type: 'number'; value: number }
    | { type: 'boolean'; value: boolean }
    | { type: 'null' }
  );

class Stop extends Error {}

/** JSON.parse cannot say on which line a value stands. Comments are accepted, because people write them. */
export function readJson(source: string, report: Report): JsonNode | null {
  let at = 0;
  let line = 1;
  let lineStart = 0;
  const place = (): Place => ({ line, column: at - lineStart + 1 });
  const fail = (message: string, fix: string): never => {
    report(place(), message, fix);
    throw new Stop();
  };
  const skip = () => {
    for (;;) {
      const space = /^(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)/.exec(source.slice(at, at + 4096))?.[0];
      if (!space) return;
      for (const char of space) {
        at += char.length;
        if (char === '\n') {
          line++;
          lineStart = at;
        }
      }
    }
  };
  const string = () => {
    const match = /^"(?:[^"\\\n]|\\.)*"/.exec(source.slice(at));
    if (!match) return fail('This text in quotes is never closed.', 'Add " at its end.');
    try {
      const value = JSON.parse(match[0]) as string;
      at += match[0].length;
      return value;
    } catch {
      return fail('This text has a character JSON does not allow.', 'Write \\\\ for a backslash and \\" for a quote.');
    }
  };
  const read = (depth: number): JsonNode => {
    skip();
    const start = place();
    const char = source[at];
    if (depth > 12) return fail('This is nested too deeply.', 'Remove a level.');
    if (char === '"') return { ...start, type: 'string', value: string() };
    if (char === '{' || char === '[') {
      const close = char === '{' ? '}' : ']';
      const entries = new Map<string, { key: Place; node: JsonNode }>();
      const items: JsonNode[] = [];
      at++;
      for (;;) {
        skip();
        if (source[at] === close) {
          at++;
          return char === '{' ? { ...start, type: 'object', entries } : { ...start, type: 'array', items };
        }
        if (at >= source.length) return fail(`A ${close} is missing at the end.`, `Add ${close}.`);
        if (entries.size + items.length) {
          if (source[at] !== ',') fail('A comma is missing before this.', 'Add , after the entry above.');
          at++;
          skip();
          if (source[at] === close) continue;
        }
        if (char === '[') {
          items.push(read(depth + 1));
          continue;
        }
        const key = place();
        if (source[at] !== '"') fail('A name in quotes is expected here.', 'Write "name": value.');
        const name = string();
        if (entries.has(name)) report(key, `"${name}" is written twice.`, 'Remove one.');
        skip();
        if (source[at] !== ':') fail(`A colon is missing after "${name}".`, `Write "${name}": value.`);
        at++;
        entries.set(name, { key, node: read(depth + 1) });
      }
    }
    const word = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?|true|false|null)(?![\w.])/i.exec(source.slice(at, at + 64))?.[0];
    if (!word) return fail('A value is expected here.', 'Write text in quotes, a number, true or false.');
    at += word.length;
    if (word === 'null') return { ...start, type: 'null' };
    if (word === 'true' || word === 'false') return { ...start, type: 'boolean', value: word === 'true' };
    return { ...start, type: 'number', value: Number(word) };
  };
  try {
    const value = read(0);
    skip();
    if (at < source.length) fail('There is something after the end.', 'Remove it.');
    return value;
  } catch (error) {
    if (error instanceof Stop) return null;
    throw error;
  }
}
