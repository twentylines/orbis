import { randomBytes } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { request } from 'node:https';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { isExternalForwardAuth } from '../auth/external-forward-auth';
import type { AppUrn } from '@runtipi/common/types';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { AppsRepository } from './apps.repository';

type Settings = ReturnType<ConfigurationService['getConfig']>['userSettings'];
type App = NonNullable<Awaited<ReturnType<AppsRepository['getAppByUrn']>>>;
type Route = { urn: AppUrn; target: URL; parents: string[] };
const marker = 'x-orbis-frame';
const loop = 'x-orbis-frame-return';
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function entrance(app: App, urn: AppUrn, settings: Settings, target: URL) {
  if (app.status !== 'running' || (app.enableAuth && isExternalForwardAuth(settings.forwardAuthUrl))) return;
  if (target.origin !== new URL(`https://${target.hostname}:${settings.sslPort}`).origin) return;
  const dashboard = settings.domain?.toLowerCase();
  const hostname = target.hostname;
  if (
    hostname.length > 253 ||
    !hostname.split('.').every((part) => label.test(part)) ||
    hostname === dashboard ||
    hostname === settings.localDomain?.toLowerCase()
  )
    return;
  if (app.exposed && app.domain?.toLowerCase() === hostname && dashboard && hostname.endsWith(`.${dashboard}`)) {
    return { local: false, parents: [new URL(`https://${dashboard}:${settings.sslPort}`).origin] };
  }
  const name = app.localSubdomain || urn.replace(':', '-');
  const domain = settings.localDomain;
  if (!app.exposedLocal || !label.test(name) || !domain) return;
  const host = `${name}.${domain}`.toLowerCase();
  if (host !== hostname) return;
  const urls = [`https://${settings.localDomain}:${settings.sslPort}`];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(settings.internalIp)) {
    urls.push(`http://${settings.internalIp}:${settings.port}`, `https://${settings.internalIp}:${settings.sslPort}`);
  }
  return { local: true, parents: urls.map((value) => new URL(value).origin) };
}

export function frameHeaders(headers: IncomingHttpHeaders, origins: string[]) {
  const result = { ...headers };
  delete result['x-frame-options'];
  const rule = `frame-ancestors ${origins.join(' ')}`;
  let replaced = false;
  const policy = headers['content-security-policy']
    ?.toString()
    .replace(/(^|[;,])(\s*)frame-ancestors(?=[\s;,]|$)[^;,]*/gi, (_match, delimiter, space) => {
      replaced = true;
      return delimiter + space + rule;
    });
  result['content-security-policy'] = replaced ? policy : [policy, rule].filter(Boolean).join(', ');
  result.vary = [headers.vary, 'Sec-Fetch-Dest'].filter(Boolean).join(', ');
  return result;
}

function cleanHeaders(headers: IncomingHttpHeaders) {
  const result = { ...headers };
  const hop = ['connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
  for (const key of [...hop, ...(headers.connection ?? '').toLowerCase().split(',')]) delete result[key.trim()];
  return result;
}

export function carryDocument(
  incoming: IncomingMessage,
  response: ServerResponse,
  route: Route,
  proxy: { hostname: string; port: number; ca?: Buffer },
  probe: boolean,
) {
  const { target, parents } = route;
  const headers = cleanHeaders(incoming.headers);
  for (const name of Object.keys(headers)) {
    if (name.startsWith('x-orbis-') || name.startsWith('x-forwarded-') || ['forwarded', 'x-real-ip', 'sec-fetch-dest'].includes(name))
      delete headers[name];
  }
  headers.host = target.host;
  headers[loop] = '1';
  const fail = () => {
    if (response.headersSent) return response.destroy();
    response.writeHead(502, { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('The app did not answer. Open it in a browser tab or try again.');
  };
  const upstream = request({
    ...proxy,
    servername: target.hostname,
    method: incoming.method,
    path: probe ? target.pathname + target.search : incoming.url,
    headers,
    agent: false,
  });
  const timer = setTimeout(() => upstream.destroy(new Error('No reply')), probe ? 4000 : 15_000);
  incoming.on('data', () => {
    if (!response.headersSent) timer.refresh();
  });
  upstream.once('finish', () => {
    if (!response.headersSent) timer.refresh();
  });
  upstream.once('close', () => clearTimeout(timer));
  upstream.once('error', fail);
  response.once('close', () => upstream.destroy());
  upstream.once('response', (reply) => {
    clearTimeout(timer);
    const status = reply.statusCode ?? 502;
    if (probe) {
      reply.destroy();
      const location = reply.headers.location;
      const redirect = status >= 300 && status < 400 && URL.parse(location ?? '', target.href)?.origin !== target.origin;
      const result = redirect
        ? 'redirect'
        : [401, 403].includes(status)
          ? 'authentication-required'
          : [204, 205, 404, 421].includes(status) || (status >= 500 && status !== 501)
            ? 'unreachable'
            : 'ready';
      response.writeHead(204, {
        'Access-Control-Allow-Origin': incoming.headers.origin,
        'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Expose-Headers': 'X-Orbis-Window',
        'X-Orbis-Window': result,
        'Cache-Control': 'no-store',
      });
      response.end();
      return;
    }
    response.writeHead(status, frameHeaders(cleanHeaders(reply.headers), parents));
    pipeline(reply, response, () => upstream.destroy());
  });
  incoming.once('error', () => upstream.destroy());
  incoming.pipe(upstream);
}

const routeFile = (dataDir: string) => path.join(dataDir, 'traefik', 'dynamic', 'orbis-app-frames.yml');

export class AppFrames {
  private readonly key = randomBytes(24).toString('hex');
  private readonly probePath = `/.well-known/orbis-frame-${randomBytes(12).toString('hex')}`;
  private readonly routes = new Map<string, Route>();
  private writing = Promise.resolve();

  constructor(
    private readonly config: ConfigurationService,
    private readonly repository: AppsRepository,
  ) {}

  async reset() {
    await this.writing;
    this.routes.clear();
    const { directories } = this.config.getConfig();
    if (directories) await rm(routeFile(directories.dataDir), { force: true });
  }

  async prepare(urn: AppUrn, app: App, target: URL, parent: URL) {
    const { userSettings, directories } = this.config.getConfig();
    const { hostname } = target;
    if (!directories) return;
    const allowed = entrance(app, urn, userSettings, target)?.parents;
    if (!allowed?.includes(parent.origin)) return;
    const save = this.writing.then(async () => {
      if (!this.routes.has(hostname)) {
        const hosts = [...this.routes.keys(), hostname];
        if (hosts.length > 512) throw new Error('Too many app routes');
        const match = hosts.map((host) => `Host(\`${host}\`)`).join(' || ');
        const rule = `(${match}) && (Header(\`Sec-Fetch-Dest\`, \`iframe\`) || (Method(\`HEAD\`) && Path(\`${this.probePath}\`)))`;
        const name = 'orbis-app-frames';
        const router = { rule, entryPoints: ['websecure'], service: name, tls: {}, middlewares: [name] };
        const middleware = { headers: { customRequestHeaders: { [marker]: this.key } } };
        const service = { loadBalancer: { servers: [{ url: 'http://runtipi:3000' }] } };
        const file = routeFile(directories.dataDir);
        await writeFile(
          `${file}.new`,
          JSON.stringify({ http: { routers: { [name]: router }, services: { [name]: service }, middlewares: { [name]: middleware } } }),
          {
            mode: 0o644,
          },
        );
        await rename(`${file}.new`, file);
      }
      this.routes.set(hostname, { urn, target, parents: allowed });
    });
    this.writing = save.catch(() => undefined);
    await save;
    return this.probePath;
  }

  async handle(req: IncomingMessage, res: ServerResponse, next: () => void) {
    if (req.headers[loop]) return res.writeHead(421).end();
    if (!req.headers[marker]) return next();
    const host = req.headers.host?.toLowerCase() ?? '';
    const route = this.routes.get(host.split(':')[0] ?? '');
    const probe = req.method === 'HEAD' && req.url === this.probePath;
    if (
      !route ||
      req.headers[marker] !== this.key ||
      host !== route.target.host ||
      !req.url?.startsWith('/') ||
      req.url.startsWith('//') ||
      req.url.includes('\\') ||
      (probe ? !route.parents.includes(req.headers.origin ?? '') : req.headers['sec-fetch-dest'] !== 'iframe')
    ) {
      return res.writeHead(403).end();
    }
    try {
      const { userSettings, directories } = this.config.getConfig();
      const app = await this.repository.getAppByUrn(route.urn);
      const access = app && entrance(app, route.urn, userSettings, route.target);
      if (!access || (probe && !access.parents.includes(req.headers.origin ?? ''))) return res.writeHead(404).end();
      const ca = access.local ? await readFile(path.join(directories.dataDir, 'traefik', 'tls', 'ca.pem')) : undefined;
      carryDocument(req, res, { ...route, parents: access.parents }, { hostname: 'runtipi-reverse-proxy', port: 443, ca }, probe);
    } catch {
      res.writeHead(503).end();
    }
  }
}
