import type { Place, Report } from './messages.js';

export type Token = Place & {
  type: 'ident' | 'function' | 'at' | 'hash' | 'string' | 'url' | 'number' | 'space' | 'mark';
  /** The name without its sign or brackets, the text of a string, the number of a dimension. */
  value: string;
  unit?: string;
};

const nameStart = /[A-Za-z_-]|[^\0-\x7f]/;
const nameRest = /[\w-]|[^\0-\x7f]/;
const numberAt = /[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/iy;

export function tokenize(source: string, report: Report): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  let line = 1;
  let lineStart = 0;
  const place = (): Place => ({ line, column: at - lineStart + 1 });
  const advance = (to: number) => {
    for (; at < to; at++)
      if (source[at] === '\n') {
        line++;
        lineStart = at + 1;
      }
  };
  const readName = (from: number) => {
    let end = from;
    while (end < source.length && nameRest.test(source[end] ?? '')) end++;
    return source.slice(from, end);
  };
  const readString = (quote: string) => {
    let end = at + 1;
    let value = '';
    while (end < source.length && source[end] !== quote) {
      const char = source[end];
      if (char === '\n') return null;
      if (char === '\\') {
        const code = /^\\([0-9a-f]{1,6})\s?/i.exec(source.slice(end, end + 8));
        if (code?.[1]) {
          const point = Number.parseInt(code[1], 16);
          value += point && point <= 0x10ffff && (point < 0xd800 || point > 0xdfff) ? String.fromCodePoint(point) : '\ufffd';
          end += code[0].length;
        } else {
          value += source[end + 1] ?? '';
          end += 2;
        }
        continue;
      }
      value += char;
      end++;
    }
    return end < source.length ? { value, end: end + 1 } : null;
  };

  // What is left out still separates its neighbours: url/**/(x) must not become url(x).
  const gap = (start: Place) => {
    if (tokens.at(-1)?.type !== 'space') tokens.push({ ...start, type: 'space', value: ' ' });
  };

  while (at < source.length) {
    const start = place();
    const char = source[at] ?? '';
    if (source.startsWith('/*', at)) {
      const end = source.indexOf('*/', at + 2);
      if (end < 0) report(start, 'This comment is never closed.', 'Add */ at its end.');
      advance(end < 0 ? source.length : end + 2);
      gap(start);
      continue;
    }
    if (/\s/.test(char)) {
      let end = at;
      while (end < source.length && /\s/.test(source[end] ?? '')) end++;
      advance(end);
      gap(start);
      continue;
    }
    if (char === '"' || char === "'") {
      const text = readString(char);
      if (!text) {
        report(start, 'This text in quotes is never closed.', `Add ${char} at its end, on the same line.`);
        const end = source.indexOf('\n', at);
        advance(end < 0 ? source.length : end);
        gap(start);
        continue;
      }
      advance(text.end);
      tokens.push({ ...start, type: 'string', value: text.value });
      continue;
    }
    if (char === '\\') {
      report(start, 'A backslash is only allowed inside quotes.', 'Write the name out in plain letters.');
      advance(at + 1);
      gap(start);
      continue;
    }
    numberAt.lastIndex = at;
    const number = /[\d.+-]/.test(char) ? numberAt.exec(source) : null;
    if (number) {
      const end = at + number[0].length;
      const unit = source[end] === '%' ? '%' : nameStart.test(source[end] ?? '') ? readName(end) : '';
      advance(end + unit.length);
      tokens.push({ ...start, type: 'number', value: number[0], unit: unit.toLowerCase() });
      continue;
    }
    if (char === '@' && nameStart.test(source[at + 1] ?? '')) {
      const value = readName(at + 1);
      advance(at + 1 + value.length);
      tokens.push({ ...start, type: 'at', value: value.toLowerCase() });
      continue;
    }
    if (char === '#' && nameRest.test(source[at + 1] ?? '')) {
      const value = readName(at + 1);
      advance(at + 1 + value.length);
      tokens.push({ ...start, type: 'hash', value });
      continue;
    }
    if (nameStart.test(char) && (char !== '-' || nameStart.test(source[at + 1] ?? ''))) {
      const value = readName(at);
      const end = at + value.length;
      if (source[end] !== '(') {
        advance(end);
        tokens.push({ ...start, type: 'ident', value });
        continue;
      }
      const address = value.toLowerCase() === 'url' ? /^\(\s*([^"'()\s][^"'()\s]*)?\s*\)/.exec(source.slice(end, end + 2048)) : null;
      if (address) {
        advance(end + address[0].length);
        tokens.push({ ...start, type: 'url', value: address[1] ?? '' });
        continue;
      }
      advance(end + 1);
      tokens.push({ ...start, type: 'function', value: value.toLowerCase() });
      continue;
    }
    advance(at + 1);
    tokens.push({ ...start, type: 'mark', value: char });
  }
  return tokens;
}

export const is = (token: Token | undefined, value: string) => token?.type === 'mark' && token.value === value;

const quoted = (value: string) =>
  `"${value.replace(/["\\<\n\r\f\0]/g, (char) => (char === '"' || char === '\\' ? `\\${char}` : `\\${char.codePointAt(0)?.toString(16)} `))}"`;

export function balanced(tokens: readonly Token[]) {
  const open: string[] = [];
  for (const token of tokens) {
    if (token.type === 'function' || is(token, '(')) open.push(')');
    else if (is(token, '[')) open.push(']');
    else if (is(token, '{')) open.push('}');
    else if ((is(token, ')') || is(token, ']') || is(token, '}')) && open.pop() !== token.value) return false;
  }
  return !open.length;
}

/** Written from the tokens, never copied from the source. */
export function writeTokens(tokens: readonly Token[]) {
  return tokens
    .map((token) => {
      switch (token.type) {
        case 'space':
          return ' ';
        case 'string':
          return quoted(token.value);
        case 'url':
          return `url(${quoted(token.value)})`;
        case 'function':
          return `${token.value}(`;
        case 'hash':
          return `#${token.value}`;
        case 'at':
          return `@${token.value}`;
        case 'number':
          return token.value + (token.unit ?? '');
        default:
          return token.value;
      }
    })
    .join('')
    .trim();
}
