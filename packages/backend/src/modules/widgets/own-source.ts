import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { isRecord } from '@/common/values';
import { ownPrefix } from '@runtipi/common/schemas/theme/basics';
import { sourceLimits, sourceSteps, type WidgetSource } from '@runtipi/common/schemas/theme/widget-source';
import type { WidgetRow, WidgetValue } from '@runtipi/common/schemas/widgets';
import { isPublicAddress } from './public-address';
import { type Contents, NotAsked, NotAvailable, PlainFailure } from './shared-reading';

/** Where a source leads right now. `address` is set for an app of this server, whose place Orbis knows by itself. */
export type Destination = { url: URL; address?: string };
/** `value` is what the person entered. It goes out in `header` or as the value `query` of the address, behind `before`. */
export type Secret = { label: string; value: string; before?: string } & ({ header: string; query?: never } | { query: string; header?: never });
/** A shorter one could stand in an answer by chance or as part of a longer text, where nobody can tell it apart. */
export const shortestSecret = 8;
type Limits = { timeout: number; bytes: number };
type Resolve = (hostname: string) => Promise<LookupAddress[]>;

const again = 'Orbis tries again by itself.';

async function within<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let stop: () => void = () => undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        stop = () => reject(signal.reason);
        signal.addEventListener('abort', stop, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

/** Every address behind a public name has to be public. One of them being closed already means that something is wrong. */
async function publicTarget(hostname: string, resolve: Resolve, signal: AbortSignal): Promise<LookupAddress> {
  const literal = hostname.replace(/^\[|\]$/g, '');
  const family = isIP(literal);
  const found = family
    ? [{ address: literal, family }]
    : await within(resolve(hostname), signal).catch((error: Error) => {
        if (signal.aborted) throw error;
        throw new NotAsked(`${hostname} cannot be found on the internet. ${again}`);
      });
  const [target] = found;
  if (!target) throw new NotAsked(`${hostname} cannot be found on the internet. ${again}`);
  if (found.some(({ address }) => !isPublicAddress(address)))
    throw new NotAsked(
      `${hostname} leads to a device in a private network, not to the internet. Orbis did not ask it. Use "app" for an app on this server.`,
    );
  return target;
}

/**
 * Asks one approved address once. The connection goes to the very address that was checked, so a name that changes
 * its mind meanwhile leads nowhere else, and another place that an answer points to is never followed.
 */
export async function fetchOwnSource(
  { url, address }: Destination,
  /** Asked for right before the request. Throwing here still stops it. */
  unlock: () => Promise<Secret | undefined> = async () => undefined,
  { timeout, bytes }: Limits = { timeout: sourceLimits.seconds * 1000, bytes: sourceLimits.bytes },
  resolve: Resolve = (hostname) => lookup(hostname, { all: true }),
): Promise<unknown> {
  const signal = AbortSignal.timeout(timeout);
  const name = address ? 'The app' : url.hostname;
  try {
    if (!address && url.protocol !== 'https:') throw new NotAsked('Orbis only asks https:// addresses on the internet.');
    const target = address ? { address, family: isIP(address) } : await publicTarget(url.hostname, resolve, signal);
    const secret = await within(unlock(), signal);
    const sent = `${secret?.before ?? ''}${secret?.value ?? ''}`;
    const query = secret?.query ? `${url.search ? '&' : '?'}${encodeURIComponent(secret.query)}=${encodeURIComponent(sent)}` : '';
    const text = await new Promise<string>((done, fail) => {
      const request = (url.protocol === 'https:' ? https : http).request(
        {
          hostname: url.hostname.replace(/^\[|\]$/g, ''),
          port: url.port || (url.protocol === 'https:' ? 443 : 80),
          path: url.pathname + url.search + query,
          method: 'GET',
          agent: false,
          signal,
          maxHeaderSize: 16 * 1024,
          lookup: (_hostname, options, callback) => (options.all ? callback(null, [target]) : callback(null, target.address, target.family)),
          // An app of this server signs its own certificate, and the connection never leaves the server.
          ...(address ? { rejectUnauthorized: false } : {}),
          headers: {
            accept: 'application/json',
            'accept-encoding': 'identity',
            'user-agent': 'Orbis widget',
            ...(secret?.header ? { [secret.header]: sent } : {}),
          },
        },
        (response) => {
          const refuse = (reason: string) => {
            fail(new PlainFailure(reason));
            response.destroy();
          };
          const status = response.statusCode ?? 0;
          if (status >= 300 && status < 400)
            return refuse(`${name} points to another address. Orbis only asks the approved one. Put the final address into the widget.`);
          if (status === 401 || status === 403) return refuse(`${name} refused the request (${status}). Check the secret of this widget.`);
          if (status === 404) return refuse(`${name} has nothing at this address (404).`);
          if (status === 429) return refuse(`${name} was asked too often (429). Give the widget a longer time between readings.`);
          if (status !== 200) return refuse(`${name} answered with an error (${status}). ${again}`);
          if (![undefined, 'identity'].includes(response.headers['content-encoding']))
            return refuse(`${name} sent a compressed answer although Orbis asked for a plain one.`);
          const chunks: Buffer[] = [];
          let size = 0;
          const tooMuch = `${name} sent more than ${Math.round(bytes / 1024)} KB. Use an address with a shorter answer.`;
          if (Number(response.headers['content-length']) > bytes) return refuse(tooMuch);
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > bytes) refuse(tooMuch);
            else chunks.push(chunk);
          });
          response.on('error', fail);
          response.on('aborted', () => fail(new PlainFailure(`${name} ended its answer too early. ${again}`)));
          response.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
        },
      );
      request.on('error', fail);
      request.end();
    });
    try {
      return JSON.parse(text);
    } catch {
      throw new PlainFailure(`${name} did not answer with JSON data.`);
    }
  } catch (error) {
    if (error instanceof PlainFailure || error instanceof NotAvailable) throw error;
    if (signal.aborted) throw new PlainFailure(`${name} did not answer within ${Math.round(timeout / 1000)} seconds. ${again}`);
    const code = isRecord(error) && typeof error.code === 'string' ? error.code : '';
    if (/CERT|TLS|SSL|SIGNATURE/.test(code)) throw new PlainFailure(`${name} has no valid certificate, so Orbis did not trust its answer.`);
    // What else the system says may name the address, and that can hold more than people want to see on a screen.
    throw new PlainFailure(`${name} could not be reached. ${again}`);
  }
}

function follow(answer: unknown, from: string): unknown {
  let current = answer;
  for (const step of sourceSteps(from)) {
    if (Array.isArray(current)) current = /^\d{1,6}$/.test(step) ? current[Number(step)] : undefined;
    else current = isRecord(current) && Object.hasOwn(current, step) ? current[step] : undefined;
  }
  return current;
}

const levels = ['success', 'warning', 'error'];

/** Turns what was found into the promised type. What does not fit is not known, so it is left out. */
export function typed(value: unknown, type: string, times = 1): WidgetValue | undefined {
  switch (type) {
    case 'series': {
      const numbers = Array.isArray(value) ? value.slice(0, sourceLimits.series).map((entry) => typed(entry, 'number', times)) : [];
      return numbers.filter((number) => typeof number === 'number');
    }
    case 'text':
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return undefined;
      return String(value)
        .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\s]+/gu, ' ')
        .trim()
        .slice(0, sourceLimits.text);
    case 'flag':
      return typeof value === 'boolean' ? value : undefined;
    case 'level':
      return typeof value === 'string' && levels.includes(value) ? value : undefined;
    case 'date':
    case 'time':
    case 'hour': {
      // Seconds since 1970 are common too. As milliseconds they would all lie in January 1970.
      const moment =
        typeof value === 'number' ? (Math.abs(value) < 1e11 ? value * 1000 : value) : typeof value === 'string' ? Date.parse(value) : Number.NaN;
      return Number.isFinite(moment) && Math.abs(moment) < 8.64e15 ? moment : undefined;
    }
    default: {
      const number = typeof value === 'string' && /^\s*-?\d{1,20}(\.\d{1,20})?\s*$/.test(value) ? Number(value) : value;
      // Multiplying leaves tails such as 8.120000000000001 behind.
      return typeof number === 'number' && Number.isFinite(number) ? (times === 1 ? number : Number((number * times).toPrecision(12))) : undefined;
    }
  }
}

const visible = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\s]+/gu, '').toLowerCase();
/** Finds a secret in an answer, also in the forms in which services like to repeat what they were sent. */
export function secretFinder({ value, before = '' }: Pick<Secret, 'value' | 'before'>): (found: unknown) => boolean {
  const plain = Buffer.from(value);
  const forms = [value, before + value, encodeURIComponent(value), plain.toString('hex')];
  // In a longer text that was encoded as a whole, the secret can begin at three places of a group.
  for (const shift of [0, 1, 2]) {
    const text = Buffer.concat([Buffer.alloc(shift), plain])
      .toString('base64')
      .replace(/=+$/, '');
    const inner = text.slice(Math.ceil((shift * 4) / 3), (shift + plain.length) % 3 ? -1 : undefined);
    if (inner.length >= 8) forms.push(inner, inner.replaceAll('+', '-').replaceAll('/', '_'));
  }
  // A secret can itself be encoded, as "name:password" is for Basic. Then what it stands for is just as secret.
  const inside = /^[\w+/-]{6,}={0,2}$/.test(value) ? Buffer.from(value, 'base64').toString('latin1') : '';
  if (/^[\x20-\x7e]{4,}$/.test(inside)) forms.push(inside, inside.slice(inside.indexOf(':') + 1));
  const wanted = [...new Set(forms.map(visible))].filter(Boolean);
  return (found) => {
    if (typeof found !== 'string' && typeof found !== 'number') return false;
    const text = visible(String(found));
    // What a person enters is never this short. Only the password inside "name:password" can be, and one or two letters are part of every word.
    return wanted.some((form) => (form.length < 3 ? text === form : text.includes(form)));
  };
}

/** Keeps the named values and drops everything else, so no other part of an answer can reach a browser or an AI. */
export function pickValues(source: Pick<WidgetSource, 'values' | 'lists'>, answer: unknown, secret?: Secret): Contents {
  const repeats = secret ? secretFinder(secret) : () => false;
  const read = (from: unknown, fields: Record<string, { type: string; from: string; times?: number }>, prefix = '') => {
    const row: WidgetRow = {};
    for (const [name, field] of Object.entries(fields)) {
      const found = follow(from, field.from);
      if (Array.isArray(found) ? found.some(repeats) : repeats(found))
        throw new PlainFailure(
          `The answer repeats your "${secret?.label}" under "${field.from}", so Orbis shows none of it. Take that value out of the widget.`,
        );
      const value = typed(found, field.type, field.times);
      if (value !== undefined) row[prefix + name] = value;
    }
    return row;
  };
  const lists: Record<string, WidgetRow[]> = {};
  for (const [name, { from, limit, fields }] of Object.entries(source.lists)) {
    const found = follow(answer, from);
    lists[ownPrefix + name] = Array.isArray(found) ? found.slice(0, limit).map((entry) => read(entry, fields)) : [];
  }
  const values = read(answer, source.values, ownPrefix);
  if (!Object.keys(values).length && !Object.values(lists).some((rows) => rows.length))
    throw new PlainFailure('The answer holds nothing under the names this widget looks for. Compare "from" in widget.json with the real answer.');
  return { values, lists };
}
