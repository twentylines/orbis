import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { isRecord } from '@/common/values';
import { type OwnSource, ownSourceLimits, ownSourceName, readPath, type WidgetRow, type WidgetValue } from '@runtipi/common/schemas/widgets';
import { isPublicAddress } from './public-address';
import { type Contents, PlainFailure } from './shared-reading';

/** Where a source leads right now. `address` is set for an app of this server, whose place Orbis knows by itself. */
export type Destination = { url: URL; address?: string };
type Secret = { header: string; value: string };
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
        throw new PlainFailure(`${hostname} cannot be found on the internet. ${again}`);
      });
  const [target] = found;
  if (!target) throw new PlainFailure(`${hostname} cannot be found on the internet. ${again}`);
  if (found.some(({ address }) => !isPublicAddress(address)))
    throw new PlainFailure(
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
  secret?: Secret,
  { timeout, bytes }: Limits = { timeout: ownSourceLimits.timeout * 1000, bytes: ownSourceLimits.bytes },
  resolve: Resolve = (hostname) => lookup(hostname, { all: true }),
): Promise<unknown> {
  const signal = AbortSignal.timeout(timeout);
  const name = address ? 'The app' : url.hostname;
  try {
    if (!address && url.protocol !== 'https:') throw new PlainFailure('Orbis only asks https:// addresses on the internet.');
    const target = address ? { address, family: isIP(address) } : await publicTarget(url.hostname, resolve, signal);
    const text = await new Promise<string>((done, fail) => {
      const request = (url.protocol === 'https:' ? https : http).request(
        {
          hostname: url.hostname.replace(/^\[|\]$/g, ''),
          port: url.port || (url.protocol === 'https:' ? 443 : 80),
          path: url.pathname + url.search,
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
            ...(secret ? { [secret.header]: secret.value } : {}),
          },
        },
        (response) => {
          const refuse = (reason: string) => {
            response.destroy();
            fail(new PlainFailure(reason));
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
    if (error instanceof PlainFailure) throw error;
    if (signal.aborted) throw new PlainFailure(`${name} did not answer within ${Math.round(timeout / 1000)} seconds. ${again}`);
    const code = isRecord(error) && typeof error.code === 'string' ? error.code : '';
    if (/CERT|TLS|SSL|SIGNATURE/.test(code)) throw new PlainFailure(`${name} has no valid certificate, so Orbis did not trust its answer.`);
    // What else the system says may name the address, and that can hold more than people want to see on a screen.
    throw new PlainFailure(`${name} could not be reached. ${again}`);
  }
}

function follow(answer: unknown, from: string): unknown {
  let current = answer;
  for (const step of readPath(from)) {
    if (Array.isArray(current)) current = /^\d{1,6}$/.test(step) ? current[Number(step)] : undefined;
    else current = isRecord(current) && Object.hasOwn(current, step) ? current[step] : undefined;
  }
  return current;
}

const levels = ['success', 'warning', 'error'];

/** Turns what was found into the promised type. What does not fit is not known, so it is left out. */
export function typed(value: unknown, type: string): WidgetValue | undefined {
  switch (type) {
    case 'text':
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return undefined;
      return String(value)
        .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\s]+/gu, ' ')
        .trim()
        .slice(0, ownSourceLimits.text);
    case 'flag':
      return typeof value === 'boolean' ? value : undefined;
    case 'level':
      return typeof value === 'string' && levels.includes(value) ? value : undefined;
    case 'date':
    case 'time': {
      // Seconds since 1970 are common too. As milliseconds they would all lie in January 1970.
      const moment =
        typeof value === 'number' ? (Math.abs(value) < 1e11 ? value * 1000 : value) : typeof value === 'string' ? Date.parse(value) : Number.NaN;
      return Number.isFinite(moment) && Math.abs(moment) < 8.64e15 ? moment : undefined;
    }
    default: {
      const number = typeof value === 'string' && /^\s*-?\d{1,20}(\.\d{1,20})?\s*$/.test(value) ? Number(value) : value;
      return typeof number === 'number' && Number.isFinite(number) ? number : undefined;
    }
  }
}

/** Keeps the named values and drops everything else, so no other part of an answer can reach a browser or an AI. */
export function pickValues(source: Pick<OwnSource, 'values' | 'lists'>, answer: unknown): Contents {
  const read = (from: unknown, fields: Record<string, { type: string; from: string }>, prefix = '') => {
    const row: WidgetRow = {};
    for (const [name, field] of Object.entries(fields)) {
      const value = typed(follow(from, field.from), field.type);
      if (value !== undefined) row[prefix + name] = value;
    }
    return row;
  };
  const lists: Record<string, WidgetRow[]> = {};
  for (const [name, { from, limit, fields }] of Object.entries(source.lists ?? {})) {
    const found = follow(answer, from);
    lists[`${ownSourceName}.${name}`] = Array.isArray(found) ? found.slice(0, limit ?? ownSourceLimits.rows).map((entry) => read(entry, fields)) : [];
  }
  const values = read(answer, source.values ?? {}, `${ownSourceName}.`);
  if (!Object.keys(values).length && !Object.values(lists).some((rows) => rows.length))
    throw new PlainFailure('The answer holds nothing under the names this widget looks for. Compare "from" in widget.json with the real answer.');
  return { values, lists };
}
