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
  ports: { protocol: 'tcp' | 'udp'; port: number; web: boolean }[];
};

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

/** Where the proxy finds an app, and which ports other devices can use directly. */
export function appTargets(
  app: InstalledApp,
  info: AppRoute['info'],
  containers: readonly ContainerInfo[],
  network: string,
  gateway: string | undefined,
): Pick<AppRoute, 'target' | 'ports'> {
  const webPort = app.port ?? info?.port;
  const scheme = info?.https ? 'https' : 'http';
  const web = (item: { Type: string; PublicPort?: number }) => item.Type === 'tcp' && item.PublicPort !== undefined && item.PublicPort === webPort;
  const published = containers.flatMap((item) => item.Ports).filter((item) => item.PublicPort && item.IP !== '127.0.0.1' && item.IP !== '::1');
  const ports = new Map<string, AppRoute['ports'][number]>();
  for (const item of published) {
    if (item.Type === 'tcp' || item.Type === 'udp')
      ports.set(`${item.Type}:${item.PublicPort}`, { protocol: item.Type, port: item.PublicPort, web: web(item) });
  }
  const result = { ports: [...ports.values()].sort((a, b) => a.port - b.port) };
  for (const item of containers) {
    const name = item.Names[0]?.slice(1);
    if (!name || !item.NetworkSettings?.Networks[network]) continue;
    const setting = Object.entries(item.Labels).find(([key]) => /^traefik\.http\.services\..+\.loadbalancer\.server\.port$/.test(key));
    const port = item.Ports.find(web)?.PrivatePort ?? Number(setting?.[1]);
    if (port > 0) return { ...result, target: `${scheme}://${name}:${port}` };
  }
  const direct = published.some(web) || containers.some((item) => item.HostConfig.NetworkMode === 'host');
  return direct && gateway && webPort ? { ...result, target: `${scheme}://${gateway}:${webPort}` } : result;
}

/** JSON is YAML, so the proxy reads this as it is. */
export function routesFile(routes: readonly AppRoute[], dashboard: string) {
  const routers: Record<string, unknown> = {};
  const services: Record<string, unknown> = {};
  for (const { app, name, target } of routes) {
    if (!target) continue;
    const id = `orbis-tailnet-${name}`;
    routers[id] = {
      rule: `Host(\`${name}.${dashboard}\`)`,
      entryPoints: ['websecure'],
      service: id,
      tls: {},
      ...(app.enableAuth === false ? {} : { middlewares: ['runtipi@docker'] }),
    };
    services[id] = {
      loadBalancer: { servers: [{ url: target }], ...(target.startsWith('https:') ? { serversTransport: 'insecuretransport@file' } : {}) },
    };
  }
  return Object.keys(routers).length ? `${JSON.stringify({ http: { routers, services } })}\n` : null;
}
