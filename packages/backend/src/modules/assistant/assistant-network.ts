import http from 'node:http';
import timers from 'node:timers/promises';
import { isIPv4 } from 'node:net';
import type Dockerode from 'dockerode';
import { isRecord } from '@/common/values';
import { validateAppUrn } from '@/common/helpers/app-helpers';
import { appContainers } from '../docker/app-containers';
import { ToolError } from '../agent-access/agent-input';

export type Input = Record<string, unknown>;
export type Endpoint = { id: string; service: string; name: string; running: boolean; ip?: string; ports: number[]; main?: number; wide: boolean };
export async function endpoints(docker: Dockerode, app: string, web: number, signal: AbortSignal) {
  const { own } = await appContainers(docker, validateAppUrn(app), signal);
  const network = process.env.RUNTIPI_DOCKER_NETWORK || 'runtipi_tipi_main_network';
  return own.flatMap((one): Endpoint[] => {
    const labels = one.Labels;
    if (
      labels?.['runtipi.appurn'] !== app ||
      labels['runtipi.managed'] !== 'true' ||
      labels['com.docker.compose.project'] !== app.replace(':', '_') ||
      !/^[0-9a-f]{64}$/.test(one.Id)
    )
      return [];
    const connection = one.NetworkSettings?.Networks?.[network];
    const ip = connection?.IPAddress;
    const tcp = (one.Ports ?? []).filter((p) => p.Type === 'tcp');
    const main = Number(labels['orbis.web-port']) || tcp.find((p) => p.PublicPort === web)?.PrivatePort;
    const mode = one.HostConfig.NetworkMode;
    return [
      {
        id: one.Id,
        service: labels['com.docker.compose.service'] ?? '',
        name: one.Names[0]?.replace(/^\//, '') ?? '',
        running: one.State === 'running',
        ip: ip && isIPv4(ip) && !ip.startsWith('127.') && ip !== '0.0.0.0' && mode !== 'host' && !mode.startsWith('container:') ? ip : undefined,
        ports: [...new Set([...tcp.map((p) => p.PrivatePort), ...(main ? [main] : [])])].sort((a, b) => a - b),
        main,
        wide: mode === 'host' || one.Mounts?.some((m) => m.Source.endsWith('.sock')),
      },
    ];
  });
}

export function select(places: Endpoint[], service: unknown) {
  const found = service
    ? places.filter((p) => p.name === service || p.service === service)
    : places.length === 1
      ? places
      : places.filter((p) => p.main);
  const place = found[0];
  if (found.length !== 1 || !place) throw new ToolError('Choose a single service from app_places.');
  if (!place.running) throw new ToolError('This container is stopped. Start the app first.');
  return place;
}
function strings(input: unknown) {
  if (!isRecord(input) || Object.values(input).some((v) => typeof v !== 'string')) throw new ToolError('Give an object of text values.');
  return input as Record<string, string>;
}
export type Cookies = Map<string, string>;
export async function whenReady<T extends { status?: number }>(request: () => Promise<T>, signal: AbortSignal, read: boolean) {
  const waits = [150, 300, 600, 1200, 2000, 2000, 2000, 2000, 2000];
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const wait = waits[attempt];
    try {
      const response = await request();
      if (!read || ![425, 502, 503, 504].includes(response.status ?? 0) || !wait) return response;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (!wait || (code !== 'ECONNREFUSED' && !(read && code === 'ECONNRESET'))) throw error;
    }
    await timers.setTimeout(wait, undefined, { signal });
  }
}

export function requestData(place: Endpoint, input: Input, cookies: Cookies) {
  const { ip } = place;
  const port = Number(input.port ?? place.main ?? (place.ports.length === 1 ? place.ports[0] : undefined));
  if (!ip || !Number.isInteger(port) || port < 1 || port > 65535) throw new ToolError('Choose a port on a service on the shared Orbis network.');
  const path = String(input.path);
  const method = String(input.method ?? 'GET');
  if (!/^\/(?!\/)/.test(path) || /[\\#]|[^!-~]/.test(path) || /%(?:0a|0d)/i.test(path))
    throw new ToolError('Give a local, encoded path starting with one slash.');
  if ([input.body, input.json, input.form].filter((v) => v !== undefined).length > 1) throw new ToolError('Use only one request body.');
  let payload = input.body as string | undefined;
  const headers: Record<string, string> = Object.create(null);
  if (input.json !== undefined) {
    payload = JSON.stringify(input.json);
    headers['content-type'] = 'application/json';
  } else if (input.form !== undefined) {
    payload = new URLSearchParams(strings(input.form)).toString();
    headers['content-type'] = 'application/x-www-form-urlencoded';
  }
  if (payload !== undefined && ['GET', 'HEAD'].includes(method)) throw new ToolError('A read cannot send a body.');
  for (const [key, value] of Object.entries(strings(input.headers ?? {}))) {
    if (
      !/^[a-z0-9-]+$/i.test(key) ||
      /^(?:host|origin|referer|connection|content-length|upgrade|expect|transfer-encoding|te|trailer|cookie|forwarded|via|proxy-.*|x-(?:http-)?method.*|x-forwarded-.*|x-original-.*|x-rewrite-.*)$/i.test(
        key,
      ) ||
      /[\r\n]/.test(value)
    )
      throw new ToolError('This request header is not allowed.');
    headers[key.toLowerCase()] = value;
  }
  if (cookies.size) headers.cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  if (payload !== undefined) headers['content-length'] = String(Buffer.byteLength(payload));
  headers['accept-encoding'] = 'identity';
  return { ip, port, method, path, headers, payload };
}
export async function appRequest(place: Endpoint, input: Input, cookies: Cookies, signal: AbortSignal) {
  const { ip, port, method, path, headers, payload } = requestData(place, input, cookies);
  const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = http.request({ host: ip, port, method, path, headers, agent: false, signal }, resolve);
    req.on('error', reject);
    req.end(payload);
  });
  for (const cookie of response.headers['set-cookie'] ?? []) {
    const pair = cookie.split(';')[0] ?? '';
    const i = pair.indexOf('=');
    if (i > 0 && cookies.size < 32 && pair.length < 4096) cookies.set(pair.slice(0, i), pair.slice(i + 1));
  }
  let body = '';
  for await (const chunk of response.setEncoding('utf8')) {
    body += chunk;
    if (body.length > 60000) break;
  }
  const selected = Object.fromEntries(
    Object.entries(response.headers).filter(([key]) =>
      ['location', 'content-type', 'retry-after', 'www-authenticate', 'etag', 'allow'].includes(key),
    ),
  );
  return { status: response.statusCode, headers: selected, body: body.slice(0, 60000), cut: body.length > 60000 };
}
