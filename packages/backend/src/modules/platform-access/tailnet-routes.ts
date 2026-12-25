import type { ContainerInfo } from 'dockerode';

export const ROUTES_FILE = 'orbis-tailnet-apps.yml';

type InstalledApp = {
  id: number;
  appName: string;
  appStoreSlug: string;
  status: string;
  port: number | null;
  enableAuth: boolean;
  localSubdomain: string | null;
};
export type AppRoute = {
  app: InstalledApp;
  urn: string;
  name: string;
  info?: { no_gui: boolean; https: boolean; url_suffix?: string; port?: number } | null;
  target?: string;
  door?: Door;
  /** Nothing else can open it from outside, so its private address asks for a sign-in. */
  closed?: boolean;
  ports: { protocol: 'tcp' | 'udp'; port: number; web: boolean }[];
};
/** Where Host finds a web page on this server. */
export type Door = { container?: string; port?: number; published?: number; secure: boolean };
/** The service that shows the web page of an app, and the port it uses inside its container. */
export type MainService = { service: string; port: number };

type Compose = { services: Record<string, { 'x-runtipi'?: { is_main?: boolean; internal_port?: number | string } }> };
const isPort = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0 && value < 65536;

export function mainService(compose: Compose | null | undefined): MainService | undefined {
  const main = Object.entries(compose?.services ?? {}).find(([, item]) => item['x-runtipi']?.is_main);
  const port = Number(main?.[1]['x-runtipi']?.internal_port);
  return main && isPort(port) ? { service: main[0], port } : undefined;
}

const label = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 63)
    .replace(/^-+|-+$/g, '');

/** The first app with a name keeps the short one, so an address never changes when another app arrives. */
export function appNames(apps: readonly InstalledApp[]) {
  const names = new Map<number, string>();
  const taken = new Set<string>();
  for (const app of [...apps].sort((a, b) => a.id - b.id)) {
    const choices = [app.localSubdomain ?? '', app.appName, `${app.appName}-${app.appStoreSlug}`, `app-${app.id}`];
    const name = choices.map(label).find((choice) => choice && !taken.has(choice)) ?? `app-${app.id}`;
    taken.add(name);
    names.set(app.id, name);
  }
  return names;
}

const routedPort = /^traefik\.http\.services\..+\.loadbalancer\.server\.port$/;

/** Where the proxy finds an app, and which ports other devices can use directly. */
export function appTargets(
  app: InstalledApp,
  info: AppRoute['info'],
  containers: readonly ContainerInfo[],
  network: string,
  gateway: string | undefined,
  main?: MainService,
): Pick<AppRoute, 'target' | 'ports' | 'door' | 'closed'> {
  const webPort = app.port ?? info?.port;
  const scheme = info?.https ? 'https' : 'http';
  const web = (item: { Type: string; PublicPort?: number }) => item.Type === 'tcp' && item.PublicPort !== undefined && item.PublicPort === webPort;
  const published = containers.flatMap((item) => item.Ports).filter((item) => item.PublicPort && item.IP !== '127.0.0.1' && item.IP !== '::1');
  const ports = new Map<string, AppRoute['ports'][number]>();
  for (const item of published) {
    if (item.Type === 'tcp' || item.Type === 'udp')
      ports.set(`${item.Type}:${item.PublicPort}`, { protocol: item.Type, port: item.PublicPort, web: web(item) });
  }
  const secure = info?.https === true;
  const open = webPort && (published.some(web) || containers.some((item) => item.HostConfig.NetworkMode === 'host')) ? webPort : undefined;
  const routed = containers.some((item) => Object.keys(item.Labels).some((key) => routedPort.test(key)));
  const result = { ports: [...ports.values()].sort((a, b) => a.port - b.port), ...(open || routed ? {} : { closed: true }) };
  let inside: Door | undefined;
  // An app that shares no network with the proxy is still reached by Host.
  for (const item of [...containers].sort((a, b) => Number(!a.NetworkSettings?.Networks[network]) - Number(!b.NetworkSettings?.Networks[network]))) {
    const name = item.Names[0]?.slice(1);
    if (!name || item.HostConfig.NetworkMode === 'host') continue;
    const setting = Object.entries(item.Labels).find(([key]) => routedPort.test(key));
    const own = main && item.Labels['com.docker.compose.service'] === main.service ? main.port : undefined;
    const port = item.Ports.find(web)?.PrivatePort ?? own ?? Number(setting?.[1]);
    if (!isPort(port)) continue;
    inside = { container: name, port, secure };
    if (item.NetworkSettings?.Networks[network])
      return { ...result, door: { ...inside, ...(open ? { published: open } : {}) }, target: `${scheme}://${name}:${port}` };
    break;
  }
  const door = inside || open ? { ...inside, ...(open ? { published: open } : {}), secure } : undefined;
  return { ...result, ...(door ? { door } : {}), ...(open && gateway ? { target: `${scheme}://${gateway}:${open}` } : {}) };
}

/** JSON is YAML, so the proxy reads this as it is. */
export function routesFile(routes: readonly AppRoute[], dashboard: string) {
  const routers: Record<string, unknown> = {};
  const services: Record<string, unknown> = {};
  for (const { app, name, target, closed } of routes) {
    if (!target) continue;
    const id = `orbis-tailnet-${name}`;
    routers[id] = {
      rule: `Host(\`${name}.${dashboard}\`)`,
      entryPoints: ['websecure'],
      service: id,
      tls: {},
      ...(app.enableAuth === false && !closed ? {} : { middlewares: ['runtipi@docker'] }),
    };
    services[id] = {
      loadBalancer: { servers: [{ url: target }], ...(target.startsWith('https:') ? { serversTransport: 'insecuretransport@file' } : {}) },
    };
  }
  return Object.keys(routers).length ? `${JSON.stringify({ http: { routers, services } })}\n` : null;
}
