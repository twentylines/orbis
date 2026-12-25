import type { JsonNode } from './json.js';
import type { Report } from './messages.js';
import { suggest, type ValueType } from './registry.js';

/** Before the names a widget reads from its own source: {own.price}. */
export const ownPrefix = 'own.';
export const sourceLimits = {
  fastest: 60,
  slowest: 86_400,
  seconds: 10,
  bytes: 256 * 1024,
  values: 40,
  lists: 5,
  rows: 50,
  fields: 12,
  text: 300,
  series: 60,
} as const;
/** No pictures: the browser of the viewer would load them from a foreign address. */
export const sourceTypes = [
  'text',
  'number',
  'percent',
  'bytes',
  'rate',
  'duration',
  'temperature',
  'date',
  'time',
  'hour',
  'flag',
  'level',
  'series',
] as const satisfies readonly ValueType[];
const numeric: readonly string[] = ['number', 'percent', 'bytes', 'rate', 'duration', 'temperature', 'series'];

export const sourcePicks = ['first', 'last', 'lowest', 'highest', 'now'] as const;
/** `times` is what numbers are multiplied with, for services that count in other units. */
type Field = { type: (typeof sourceTypes)[number]; from: string; times?: number };
/** One field of one entry of a list. Orbis chooses the entry anew each time it draws, because "now" moves on between two readings. */
export type SourcePick = { type: ValueType; list: string; field: string; pick: (typeof sourcePicks)[number]; by: string };
export type WidgetSource = {
  /** One HTTPS address on the internet, or one installed app with a path on it. */
  address?: string;
  app?: string;
  path?: string;
  /** Seconds between two readings while somebody looks. */
  every: number;
  /** Orbis asks for it when the widget is approved, keeps it on the server and sends it only in this header or query value. */
  secret?: { label: string; before?: string } & ({ header: string; query?: never } | { query: string; header?: never });
  values: Record<string, Field>;
  picks?: Record<string, SourcePick>;
  lists: Record<string, { from: string; limit: number; fields: Record<string, Field> }>;
};

/** These decide where a request goes or how it is read, so a widget cannot set them. */
const ownHeaders =
  /^(?:host|connection|content-.*|transfer-.*|upgrade|te|trailer|expect|proxy-.*|forwarded|x-forwarded-.*|cookie|origin|referer|accept.*)$/i;

/** Names under which services take a key: "api_key", "accessToken", "appid". */
export const isKeyName = (name: string) =>
  /(?:^|[^a-z])(?:key|apikey|accesskey|authkey|userkey|appid|token|apitoken|accesstoken|authtoken|secret|password|passwd|passphrase|pwd|pass|auth|authorization|signature|sig|credentials?|session|sid|jwt|bearer)(?:$|[^a-z])/.test(
    name.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase(),
  );
/** Long, without a word in it: likely a key, though it can be the name of a thing as well. */
const looksLikeKey = (text: string) =>
  /^[\w~+/=:.-]{20,}$/.test(text) &&
  /\d/.test(text) &&
  /[a-z]/i.test(text) &&
  !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(text) &&
  !/[a-z]{12}/i.test(text);

/** A key or password that somebody wrote into an address in this text, by the name it stands under. */
export function writtenKey(text: string): string | undefined {
  for (const [quoted] of text.matchAll(/"(?:[^"\\\n]|\\.)*"/g)) {
    let value: string;
    try {
      value = JSON.parse(quoted);
    } catch {
      continue;
    }
    const url = /^(?:[a-z][a-z0-9+.-]*:\/)?\//i.test(value) ? URL.parse(value, 'https://app.invalid') : null;
    if (url?.password || url?.username) return 'user name or password';
    const named = [...(url?.searchParams ?? [])].find(([name, key]) => key && isKeyName(name));
    if (named) return named[0];
  }
  return undefined;
}

/** Steps to a place in an answer: "data.items.0.price". */
export const sourceSteps = (from: string) => (from ? from.split('.') : []);

const decoded = (step: string) => {
  try {
    return decodeURIComponent(step);
  } catch {
    return step;
  }
};

export function readWidgetSource(root: JsonNode, report: Report): WidgetSource | undefined {
  let good = true;
  const refuse = (place: JsonNode | { line: number; column: number }, message: string, fix: string) => {
    good = false;
    report(place, message, fix);
    return undefined;
  };
  const object = (node: JsonNode, name: string, known?: readonly string[]) => {
    if (node.type !== 'object') return refuse(node, `"${name}" is an object.`, 'Start it with { and end it with }.');
    for (const [key, { key: place }] of known ? node.entries : []) {
      if (known?.includes(key)) continue;
      const near = suggest(key, known ?? []);
      refuse(place, `"${key}" is not known in "${name}".`, near ? `Did you mean "${near}"?` : `It can hold ${known?.join(', ')}.`);
    }
    return node.entries;
  };
  const text = (node: JsonNode | undefined, matches: (value: string) => boolean, message: string, fix: string) => {
    if (node?.type === 'string' && matches(node.value)) return node.value;
    return node ? refuse(node, message, fix) : undefined;
  };
  const source = object(root, 'source', ['address', 'app', 'path', 'every', 'secret', 'values', 'lists', 'picks']);
  if (!source) return undefined;
  const at = (name: string) => source.get(name)?.node;

  const place = at('address') ?? at('app');
  if (!place || (at('address') && at('app')))
    refuse(place ?? root, 'A source reads from one place.', 'Give either "address": "https://..." or "app": "name of the app" with "path".');
  const address = text(
    at('address'),
    (value) => {
      const url = value.length <= 2000 ? URL.parse(value) : null;
      return url?.protocol === 'https:' && !url.username && !url.password && !url.hash && !value.includes('{');
    },
    'This address cannot be used.',
    'Write one full address that starts with https://, without a password and without #. For an app on this server use "app" and "path". For a key use "secret".',
  );
  const app = text(
    at('app'),
    (value) => /^[a-z0-9][a-z0-9._-]{0,99}$/i.test(value),
    'This is not the name of an app.',
    'Write it as the store shows it in the address, without the store, for example "jellyfin".',
  );
  const path = text(
    at('path'),
    (value) => /^\/(?![/\\])[^\s\\#]{0,999}$/.test(value),
    'This is not a path.',
    'Start it with one /, for example "/api/status".',
  );
  if (at('path') && !at('app')) refuse(at('path') ?? root, '"path" belongs to "app".', 'Write the whole address in "address".');
  if (at('app') && !at('path')) refuse(at('app') ?? root, '"path" is missing.', 'Say what to ask the app for, for example "path": "/api/status".');

  const written = at('address') ?? at('path');
  const goes = URL.parse(address ?? path ?? '', 'https://app.invalid');
  if (written && goes) {
    const named = [...goes.searchParams.keys()].find(isKeyName);
    if (named !== undefined)
      refuse(
        written,
        `The address holds "${named}", and everybody who gets the files of this widget could read it.`,
        `Take it out of the address and write "secret": { "label": "API key", "query": "${named}" }. Orbis asks for it and keeps it on the server.`,
      );
    else if ([...goes.searchParams.values(), ...goes.pathname.split('/').map((step) => decoded(step))].some(looksLikeKey))
      report(
        written,
        'Part of this address looks like a key.',
        'If it is one, do not write it here. Use "secret" with "header" or "query".',
        'warning',
      );
  }

  const speed = at('every');
  const every = speed?.type === 'number' && Number.isInteger(speed.value) ? speed.value : 0;
  if (every < sourceLimits.fastest || every > sourceLimits.slowest)
    refuse(
      speed ?? root,
      '"every" says how many seconds lie between two readings.',
      `Write a whole number from ${sourceLimits.fastest} to ${sourceLimits.slowest}.`,
    );

  let secret: WidgetSource['secret'];
  const locked = at('secret');
  const entries = locked && object(locked, 'secret', ['label', 'header', 'query', 'before']);
  if (locked && entries) {
    const label = text(
      entries.get('label')?.node ?? locked,
      (value) => value.trim().length > 0 && value.length <= 40 && !/\p{C}/u.test(value),
      '"label" is missing or cannot be used.',
      'Say in up to 40 characters what the person has to enter, for example "API key". Never write the key itself into the folder.',
    );
    const places = [entries.get('header')?.node, entries.get('query')?.node];
    if (places.every(Boolean) || !places.some(Boolean))
      refuse(locked, 'A secret goes to one place.', 'Give either "header": "Authorization" or "query": "api_key", as the service asks for it.');
    const header = text(
      places[0],
      (value) => /^[a-z][a-z0-9-]{0,63}$/i.test(value) && !ownHeaders.test(value),
      '"header" cannot be used.',
      'Name the header that carries the key, for example "Authorization" or "X-Api-Key".',
    );
    const query = text(
      places[1],
      // The logs of an app can hold its addresses. Orbis hides those lines by the names it knows.
      (value) => /^[a-z][\w.-]{0,63}$/i.test(value) && isKeyName(value) && !goes?.searchParams.has(value),
      '"query" cannot be used.',
      'Name the value of the address that carries the key, for example "api_key", and leave it out of the address itself. Use "header" when the service takes one.',
    );
    const before = text(
      entries.get('before')?.node,
      (value) => /^[a-z]{1,20} $/i.test(value),
      '"before" is one word and a space.',
      'Write for example "Bearer ".',
    );
    if (label && header) secret = { label, header, ...(before && { before }) };
    else if (label && query) secret = { label, query, ...(before && { before }) };
  }

  const named = <Value>(node: JsonNode | undefined, name: string, most: number, read: (entry: JsonNode, key: string) => Value | undefined) => {
    const found: Record<string, Value> = {};
    const list = node && object(node, name);
    if (!node || !list) return found;
    if (list.size > most) refuse(node, `"${name}" has more than ${most} entries.`, 'Remove some.');
    for (const [key, { key: spot, node: entry }] of list) {
      if (!/^[a-z][a-zA-Z0-9]{0,31}$/.test(key) || key === 'constructor')
        refuse(spot, `"${key}" cannot be used as a name.`, 'Start with a small letter and use letters and digits only.');
      const value = read(entry, key);
      if (value !== undefined) found[key] = value;
    }
    return found;
  };
  const from = (node: JsonNode | undefined, around: JsonNode, whole: boolean) =>
    text(
      node ?? around,
      (value) =>
        value.length <= 200 &&
        (whole || value !== '') &&
        sourceSteps(value).length <= 10 &&
        sourceSteps(value).every((step) => step && !['__proto__', 'constructor', 'prototype'].includes(step)),
      '"from" is missing or cannot be used.',
      whole
        ? 'Say where the list stands in the answer, for example "data.items", or "" when the whole answer is the list.'
        : 'Say where it stands in the answer, with a dot between the steps, for example "data.items.0.price".',
    );
  const field = (node: JsonNode, name: string): Field | undefined => {
    const parts = object(node, name, ['type', 'from', 'times']);
    if (!parts) return undefined;
    const wanted = parts.get('type')?.node;
    const type = sourceTypes.find((known) => wanted?.type === 'string' && wanted.value === known);
    if (!type) refuse(wanted ?? node, `"${name}" needs a type.`, `Write "type" as one of ${sourceTypes.join(', ')}.`);
    const steps = from(parts.get('from')?.node, node, false);
    const factor = parts.get('times')?.node;
    const times = factor?.type === 'number' && Number.isFinite(factor.value) && factor.value !== 0 ? factor.value : undefined;
    if (factor && (times === undefined || !type || !numeric.includes(type)))
      refuse(factor, '"times" cannot be used here.', 'It is a number that numbers are multiplied with, for example 0.1.');
    return type && steps !== undefined ? { type, from: steps, ...(times && { times }) } : undefined;
  };
  const values = named(at('values'), 'values', sourceLimits.values, field);
  const lists = named(at('lists'), 'lists', sourceLimits.lists, (node, name) => {
    const parts = object(node, name, ['from', 'limit', 'fields']);
    if (!parts) return undefined;
    const steps = from(parts.get('from')?.node, node, true);
    const most = parts.get('limit')?.node;
    const limit = most === undefined ? sourceLimits.rows : most.type === 'number' && Number.isInteger(most.value) ? most.value : 0;
    if (limit < 1 || limit > sourceLimits.rows)
      refuse(most ?? node, '"limit" says how many entries are read.', `Write a number from 1 to ${sourceLimits.rows}.`);
    const fields = named(parts.get('fields')?.node, 'fields', sourceLimits.fields, field);
    if (good && !Object.keys(fields).length)
      refuse(parts.get('fields')?.node ?? node, `"${name}" names nothing to read.`, 'Add "fields": { "title": { "type": "text", "from": "name" } }.');
    return steps === undefined ? undefined : { from: steps, limit, fields };
  });
  const picks = named(at('picks'), 'picks', sourceLimits.values, (node, name): SourcePick | undefined => {
    const parts = object(node, name, ['list', 'field', 'pick', 'by']);
    if (!parts) return undefined;
    const choose = (key: string, known: readonly string[]) => {
      const written = parts.get(key)?.node;
      const found = known.find((entry) => written?.type === 'string' && written.value === entry);
      if (!found) refuse(written ?? node, `"${key}" of "${name}" is missing or not known.`, `Write one of ${known.join(', ')}.`);
      return found;
    };
    const list = choose('list', Object.keys(lists));
    const fields = lists[list ?? '']?.fields;
    if (!list || !fields) return undefined;
    const field = choose('field', Object.keys(fields));
    const pick = sourcePicks.find((entry) => entry === choose('pick', sourcePicks));
    const compared = Object.keys(fields).filter((key) =>
      pick === 'now' ? ['time', 'hour'].includes(fields[key]?.type ?? '') : numeric.includes(fields[key]?.type ?? ''),
    );
    const by = parts.has('by')
      ? choose('by', compared)
      : pick === 'first' || pick === 'last' || (pick !== 'now' && field && compared.includes(field))
        ? field
        : compared[0];
    if (pick && field && !by)
      refuse(
        node,
        `Nothing in "${list}" says which entry is the ${pick === 'now' ? 'one for now' : pick}.`,
        pick === 'now' ? 'Add a field of the type time or hour.' : 'Add a field with a number.',
      );
    const type = fields[field ?? '']?.type;
    return field && pick && by && type ? { type, list, field, pick, by } : undefined;
  });
  if (good && !Object.keys(values).length && !Object.keys(lists).length)
    refuse(root, 'This source names nothing to read.', 'Add "values" or "lists". Only what is named there leaves the server.');
  return good
    ? {
        ...(address && { address }),
        ...(app && { app }),
        ...(path && { path }),
        every,
        ...(secret && { secret }),
        values,
        ...(Object.keys(picks).length && { picks }),
        lists,
      }
    : undefined;
}
