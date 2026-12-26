import { isRecord, sha256Hex } from '@/common/values';
import crypto from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { APP_CATEGORIES, appInfoSchema, dynamicComposeSchemaYaml, type AppCategory, type AppInfo } from '@runtipi/common/schemas';
import type { AppUrn } from '@runtipi/common/types';
import { type } from 'arktype';
import { parse } from 'yaml';
import { parseUmbrelExports, umbrelPreparedFolders, type UmbrelSecret } from './umbrel-scripts';

export const UMBREL_TEXT_LIMIT = 256 * 1024;
export const UMBREL_ASSET_LIMIT = 16 * 1024 * 1024;
const identifier = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const serviceIdentifier = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
/** An exact path, everything below a path (`/api/*`) or everything that begins with it (`/api*`). */
export const UMBREL_PUBLIC_PATH = /^\/[A-Za-z0-9._~/-]*\*?$/;
function reject(reason: string): never {
  throw new Error(reason);
}
const text = (value: unknown, field: string, limit = 2000): string =>
  typeof value === 'string' && value.length <= limit ? value : reject(`Invalid Umbrel ${field}.`);
const port = (value: unknown): number => {
  const result = Number(value);
  return Number.isInteger(result) && result > 0 && result <= 65535 ? result : reject('Invalid Umbrel application port.');
};
const url = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || value.length > 2048) return;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password ? parsed.href : undefined;
  } catch {
    return;
  }
};

export function parseUmbrelYaml(source: string): unknown {
  if (Buffer.byteLength(source) > UMBREL_TEXT_LIMIT) reject('Umbrel definition exceeds its size limit.');
  const result: unknown = parse(source, { maxAliasCount: 25, uniqueKeys: true });
  let nodes = 0;
  const seen = new Set<object>();
  const inspect = (value: unknown, depth: number) => {
    if (++nodes > 20000 || depth > 40) reject('Umbrel definition exceeds its structure limit.');
    if (!value || typeof value !== 'object') return;
    if (seen.has(value)) reject('Its files repeat settings through YAML aliases, which Orbis does not read.');
    seen.add(value);
    for (const [key, item] of Object.entries(value)) {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) reject('Invalid Umbrel definition key.');
      inspect(item, depth + 1);
    }
  };
  inspect(result, 0);
  return result;
}

const serviceKeys = new Set([
  'image',
  'restart',
  'stop_grace_period',
  'stop_signal',
  'user',
  'init',
  'environment',
  'volumes',
  'depends_on',
  'command',
  'entrypoint',
  'healthcheck',
  'working_dir',
  'hostname',
  'read_only',
  'tmpfs',
  'shm_size',
  'mem_limit',
  'mem_reservation',
  'cpus',
  'cpu_shares',
  'pids_limit',
  'expose',
  'stdin_open',
  'tty',
  'cap_drop',
  // Checked or rewritten below.
  'cap_add',
  'container_name',
  'deploy',
  'extra_hosts',
  'logging',
  'networks',
  'ports',
  'security_opt',
  'ulimits',
]);
const manifestKeys = new Set([
  'manifestVersion',
  'id',
  'disabled',
  'name',
  'tagline',
  'icon',
  'category',
  'version',
  'port',
  'description',
  'website',
  'developer',
  'submitter',
  'submission',
  'repo',
  'support',
  'gallery',
  'releaseNotes',
  'dependencies',
  'permissions',
  'path',
  'defaultUsername',
  'defaultPassword',
  'deterministicPassword',
  'optimizedForUmbrelHome',
  'torOnly',
  'requiresHttps',
  'nativeTlsHostnameSuffixes',
  'installSize',
  'widgets',
  'defaultShell',
  'implements',
  'backupIgnore',
  'storage',
  'folderAccess',
  'environment',
]);
// Docker already gives these to every container.
const defaultCapabilities = new Set([
  'AUDIT_WRITE',
  'CHOWN',
  'DAC_OVERRIDE',
  'FOWNER',
  'FSETID',
  'KILL',
  'MKNOD',
  'NET_BIND_SERVICE',
  'NET_RAW',
  'SETFCAP',
  'SETGID',
  'SETPCAP',
  'SETUID',
  'SYS_CHROOT',
]);
const refusedOptions: Record<string, string> = {
  privileged: 'Needs full control of the server (privileged container).',
  network_mode: 'Needs the network of the server or of another container.',
  devices: 'Needs direct access to a device of the server.',
  device_cgroup_rules: 'Needs direct access to a device of the server.',
  env_file: 'Reads a settings file that only Umbrel creates.',
};
/** Images that nobody can download. Another version of the app names another image and is offered again. */
const unavailableImages = new Set(['ghcr.io/sikkalabs/sikka:0.2.0@sha256:9472a9f214e812685bb8a6b829755bbbdb196fe8beccaad19f0d2116590af417']);
const categoryMap: Record<string, AppCategory> = {
  files: 'data',
  productivity: 'utilities',
  networking: 'network',
  bitcoin: 'finance',
  finance: 'finance',
  social: 'social',
  media: 'media',
  automation: 'automation',
  ai: 'ai',
  'developer tools': 'development',
};

function environment(value: unknown): Record<string, string> {
  const entries = Array.isArray(value)
    ? value.map((item) => {
        if (typeof item !== 'string' || !item.includes('=')) reject('Umbrel environment inheritance is unsupported.');
        const index = (item as string).indexOf('=');
        return [(item as string).slice(0, index), (item as string).slice(index + 1)];
      })
    : isRecord(value)
      ? Object.entries(value)
      : reject('Invalid Umbrel environment.');
  const result: Record<string, string> = {};
  for (const [key, item] of entries) {
    if (!key || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key) || item === null || !['string', 'number', 'boolean'].includes(typeof item))
      reject('Invalid Umbrel environment.');
    if (Object.hasOwn(result, key)) reject('Duplicate Umbrel environment variable.');
    result[key] = String(item);
  }
  return result;
}

export const UMBREL_FILES = 'data/umbrel-files';
const SHARED_DOWNLOADS = '${UMBREL_ROOT}/data/storage/downloads';
const reservedPackagePaths = new Set(['', 'app.env', 'docker-compose.yml', 'exports.sh', 'hooks', 'umbrel-app.yml']);
const reservedPorts = new Set([22, 80, 443]);

type Translation = {
  services: Record<string, unknown>;
  requiresAuth: boolean;
  publicPaths: string[];
  aliases: Record<string, string[]>;
  fields: { secret: UmbrelSecret; password: boolean }[];
  files: string[];
};

const HOST = '\uE000';
const variable = /\$\$|\$\{([A-Za-z_]\w*)(?:(:?[-?])([^${}]*))?\}|\$([A-Za-z_]\w*)|\$\{?/g;

/** Umbrel serves an app at one name and port. Orbis chooses the address, so every mention of it follows the settings of the app. */
function translateAddresses(value: string, port: number) {
  if (!value.includes(HOST)) return value;
  const origin = '${APP_PROTOCOL}://${APP_DOMAIN}';
  let result = value
    .replaceAll(new RegExp(`https?://${HOST}:${port}(?!\\d)`, 'g'), origin)
    .replaceAll(new RegExp(`(?<![\\w./@-])${HOST}:${port}(?!\\d)`, 'g'), '${APP_DOMAIN}')
    .replaceAll(new RegExp(`(?<![\\w./@:-])${HOST}(?![\\w.:-])`, 'g'), '${APP_HOST}');
  if (result.includes(HOST)) reject('Opens a second web address that Orbis cannot route.');
  for (const repeated of [origin, '${APP_DOMAIN}', '${APP_HOST}']) {
    while (result.includes(`${repeated},${repeated}`)) result = result.replaceAll(`${repeated},${repeated}`, repeated);
  }
  return result;
}

function translatePublicPaths(value: string) {
  const paths = value
    .split(/[, ]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  if (
    value.length > 4096 ||
    paths.length > 64 ||
    paths.some((item) => !UMBREL_PUBLIC_PATH.test(item) || /^\/\*?\*$/.test(item) || item.split('/').includes('..'))
  )
    reject('Its exceptions from the sign-in cannot be translated.');
  return [...new Set(paths)];
}

function translatePort(value: unknown) {
  const match = /^(?:(127\.0\.0\.1):)?(\d+)(?:-(\d+))?:(\d+)(?:-(\d+))?(?:\/(tcp|udp))?$/.exec(String(value));
  if (!match) return reject('Opens a port in a way that Orbis cannot translate.');
  const [from, to, target, targetEnd] = [match[2], match[3] ?? match[2], match[4], match[5] ?? match[4]].map(Number) as [
    number,
    number,
    number,
    number,
  ];
  if (from < 1 || target < 1 || to > 65535 || targetEnd > 65535 || to < from || to - from !== targetEnd - target || to - from > 1000)
    reject('Opens a port in a way that Orbis cannot translate.');
  for (const reserved of reservedPorts) if (from <= reserved && reserved <= to) reject(`Needs port ${reserved}, which the server uses itself.`);
  return { text: String(value), from, to, target, targetEnd, udp: match[6] === 'udp' };
}

function translateCompose(
  input: unknown,
  id: string,
  manifest: Record<string, unknown>,
  urn: AppUrn,
  files: ReadonlyMap<string, Buffer>,
  issues: Set<string>,
): Translation | undefined {
  const missing = new Set<string>();
  const unavailable = new Error('A value from Umbrel is missing.');
  const attempt = <T>(action: () => T): T | undefined => {
    try {
      return action();
    } catch (error) {
      if (error !== unavailable) issues.add(error instanceof Error ? error.message : 'Unsupported Umbrel Compose.');
      return undefined;
    }
  };
  if (!isRecord(input) || !isRecord(input.services)) return reject('Umbrel Compose services are missing.');
  for (const key of Object.keys(input)) {
    if (key === 'volumes') issues.add('Keeps data in a Docker volume outside its own folder.');
    else if (key === 'networks') issues.add('Uses its own container networks.');
    else if (!['version', 'services'].includes(key) && !key.startsWith('x-')) issues.add(`Unsupported Umbrel Compose option: ${key}.`);
  }
  const names = Object.keys(input.services).filter((name) => name !== 'app_proxy');
  if (!names.length || names.length > 31 || names.some((name) => !serviceIdentifier.test(name))) return reject('Unsupported Umbrel service list.');

  const scope = (name: string) => `UMBREL_${sha256Hex(urn).slice(0, 20).toUpperCase()}_${name}`;
  const script = files.get('exports.sh')?.toString('utf8') ?? '';
  const exported = attempt(() => parseUmbrelExports(script, id, scope));
  const publicPort = port(manifest.port);
  const requiresHttps = manifest.requiresHttps === true;
  const used = new Map<string, { secret: UmbrelSecret; password: boolean }>();
  const own = (name: 'APP_PASSWORD' | 'APP_SEED') => {
    const secret: UmbrelSecret = { identifier: name, name: scope(name), length: 64, encoding: 'hex' };
    used.set(secret.name, { secret, password: name === 'APP_PASSWORD' });
    return `\${${secret.name}}`;
  };
  const known = (name: string): string | undefined => {
    if (name === 'APP_PASSWORD' || name === 'APP_SEED') return own(name);
    if (name === 'APP_DATA_DIR' || name === 'TZ') return `\${${name}}`;
    if (name === 'APP_DATA_ROOT') return '${APP_DATA_DIR}/data';
    if (name === 'UMBREL_ROOT') return '${UMBREL_ROOT}';
    if (name === 'APP_ID') return id;
    if (name === 'APP_VERSION') return String(manifest.version);
    if (name === 'APP_PROXY_PORT') return String(publicPort);
    if (name === 'APP_HIDDEN_SERVICE') return 'not-enabled.onion';
    if (['DEVICE_DOMAIN_NAME', 'DEVICE_HOSTNAME', 'APP_DOMAIN'].includes(name)) return HOST;
    return exported?.values.get(name);
  };
  let remaining = UMBREL_TEXT_LIMIT;
  const bounded = (value: string) => {
    remaining -= value.length;
    return remaining < 0 ? reject('Umbrel definition exceeds its size limit.') : value;
  };
  const interpolate = (value: string, nested = false): string =>
    value.replace(variable, (match, braced?: string, operator?: string, fallback?: string, plain?: string) => {
      if (match === '$$' || match === '$') return match;
      const name = braced ?? plain;
      if (!name) return reject('Uses a Compose value that Orbis cannot translate.');
      const secret = nested ? exported?.secrets.get(name) : undefined;
      if (secret) {
        used.set(secret.name, { secret, password: false });
        return match;
      }
      const result = known(name);
      if (result === undefined) {
        if (operator?.endsWith('-')) return fallback ?? '';
        missing.add(name);
        throw unavailable;
      }
      if (!result && operator === ':-') return fallback ?? '';
      return nested || !exported?.values.has(name) ? bounded(result) : interpolate(bounded(result), true);
    });
  const otherApp = new RegExp(`(?<![\\w.@-])(?!${id}_)[a-z][a-z0-9-]*_[a-z][a-z0-9-]*_1(?![\\w-])`);
  const expand = (value: string) => {
    let result = interpolate(value.replaceAll(/(?<=https?:\/\/)umbrel\.local(?=[:/]|$)/g, '${DEVICE_DOMAIN_NAME}'));
    if (otherApp.test(result)) reject('Talks to another Umbrel app.');
    if (/(?<!\d)10\.21\.\d+\.\d+/.test(result)) reject('Uses fixed addresses of the Umbrel network.');
    for (const name of names) result = result.replaceAll(`${id}_${name}_1`, name);
    return result;
  };
  const text = (value: string) => {
    const result = translateAddresses(expand(value), publicPort);
    if (result.includes('${UMBREL_ROOT}')) reject('Reads folders of the Umbrel system.');
    return result;
  };
  const rewrite = (value: unknown): unknown => {
    if (typeof value === 'string') return text(value);
    if (Array.isArray(value)) return value.map(rewrite);
    if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rewrite(item)]));
    return value;
  };

  const aliases: Record<string, string[]> = {};
  for (const name of names) {
    const source = input.services[name];
    if (!isRecord(source)) return reject(`Invalid Umbrel image for ${name}.`);
    const extra = source.container_name === undefined ? [] : [source.container_name];
    const networks = Array.isArray(source.networks) ? Object.fromEntries(source.networks.map((key) => [String(key), null])) : source.networks;
    if (networks !== undefined) {
      const network = isRecord(networks) && Object.keys(networks).join() === 'default' ? (networks.default ?? {}) : undefined;
      if (!isRecord(network)) issues.add('Uses its own container networks.');
      else if (Object.keys(network).some((key) => key !== 'aliases')) issues.add('Uses fixed addresses of the Umbrel network.');
      else if (Array.isArray(network.aliases)) extra.push(...network.aliases);
    }
    if (extra.length > 64 || extra.some((alias) => typeof alias !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(alias)))
      reject('Invalid Umbrel container name.');
    if (extra.length) aliases[name] = [...new Set(extra as string[])];
  }

  let publishedPorts = 0;
  const ports = new Map<string, NonNullable<ReturnType<typeof translatePort>>[]>();
  for (const name of names) {
    const source = input.services[name] as Record<string, unknown>;
    if (source.ports === undefined) continue;
    if (!Array.isArray(source.ports) || source.ports.length > 64) reject('Opens a port in a way that Orbis cannot translate.');
    const translated = attempt(() =>
      (source.ports as unknown[]).map((item) => {
        if (typeof item !== 'string' && typeof item !== 'number') reject('Opens a port in a way that Orbis cannot translate.');
        const binding = translatePort(expand(String(item)));
        publishedPorts += binding.to - binding.from + 1;
        if (publishedPorts > 1024) reject('Opens too many ports on the server.');
        return binding;
      }),
    );
    if (translated) ports.set(name, translated);
  }

  let main: string | undefined;
  let internalPort = 0;
  let requiresAuth = false;
  let publicPaths: string[] = [];
  const proxy = input.services.app_proxy;
  if (proxy === undefined) {
    const direct = [...ports].flatMap(([name, entries]) => entries.map((entry) => ({ name, entry })));
    const web = direct.filter(({ entry }) => !entry.udp && entry.from === publicPort && entry.to === publicPort);
    if (web.length !== 1 || !web[0] || web[0].entry.text.startsWith('127.0.0.1:')) issues.add('Has no web address that Orbis can open.');
    else {
      main = web[0].name;
      internalPort = web[0].entry.target;
    }
  } else
    attempt(() => {
      if (!isRecord(proxy) || Object.keys(proxy).some((key) => !['environment', 'depends_on'].includes(key)))
        return reject('Umbrel application gateway requires an adapter.');
      const proxyEnv = environment(proxy.environment);
      if (proxyEnv.PROXY_AUTH_BLACKLIST !== undefined) reject('Its exceptions from the sign-in cannot be translated.');
      if (Object.keys(proxyEnv).some((key) => !['APP_HOST', 'APP_PORT', 'PROXY_AUTH_ADD', 'PROXY_AUTH_WHITELIST'].includes(key)))
        reject('Unsupported Umbrel gateway option.');
      if (proxyEnv.PROXY_AUTH_ADD !== undefined && !['true', 'false'].includes(proxyEnv.PROXY_AUTH_ADD))
        reject('Unsupported Umbrel gateway authentication setting.');
      requiresAuth = proxyEnv.PROXY_AUTH_ADD !== 'false';
      if (requiresAuth) publicPaths = translatePublicPaths(proxyEnv.PROXY_AUTH_WHITELIST ?? '');
      internalPort = port(expand(proxyEnv.APP_PORT ?? ''));
      const host = expand(proxyEnv.APP_HOST ?? '');
      main = names.find((name) => host === name || aliases[name]?.includes(host));
      if (!main) reject('Its web address belongs to the network of the server.');
    });

  const services: Record<string, unknown> = {};
  const packaged = new Set<string>();
  const mounted: string[] = [];
  const volume = (mount: unknown) => {
    if (typeof mount !== 'string') reject('Umbrel long volume syntax requires an adapter.');
    const [from = '', target, options, ...extra] = expand(mount as string).split(':');
    if (
      !target?.startsWith('/') ||
      target === '/' ||
      /[\0\r\n$]/.test(target) ||
      target.split('/').includes('..') ||
      extra.length ||
      (options !== undefined && !['ro', 'rw'].includes(options))
    )
      reject('Invalid Umbrel mount target or options.');
    const suffix = `:${target}${options ? `:${options}` : ''}`;
    if (from === '/etc/localtime' && target === '/etc/localtime' && options === 'ro') return `${from}${suffix}`;
    const segments = from.split('/');
    if (/[\0\r\n]/.test(from) || from.slice(1).includes('$') || segments.some((part) => part === '..' || part === '.'))
      reject('Uses folders of the server outside this app.');
    if (from === SHARED_DOWNLOADS || from.startsWith(`${SHARED_DOWNLOADS}/`)) {
      const folder = `downloads${from.slice(SHARED_DOWNLOADS.length)}`.replace(/\/+$/, '');
      if (!/^[A-Za-z0-9._/-]+$/.test(folder)) reject('Uses folders of the server outside this app.');
      return `\${ROOT_FOLDER_HOST}/media/${folder}${suffix}`;
    }
    if (from.startsWith('${UMBREL_ROOT}/data/storage')) reject('Needs all shared files of an Umbrel server.');
    if (!from.startsWith('${APP_DATA_DIR}')) reject('Uses folders of the server outside this app.');
    const relative = from.slice('${APP_DATA_DIR}'.length).replace(/^\/+|\/+$/g, '');
    const [top = ''] = relative.split('/');
    if (reservedPackagePaths.has(top) || !/^\$\{APP_DATA_DIR\}\//.test(from)) reject('Uses folders of the server outside this app.');
    mounted.push(`${relative}/`);
    if (top === 'data') return `${from}${suffix}`;
    if (files.has(`${relative}.template`)) reject('Reads a settings file that Umbrel builds from a template.');
    // Umbrel keeps packaged files next to its own. Only data belongs to the app here, so everything else moves below it.
    // This must not depend on the files of one version, because an update would move the folder away from its content.
    for (const name of files.keys()) {
      if (name !== relative && !name.startsWith(`${relative}/`)) continue;
      if (name.endsWith('.template')) reject('Reads a settings file that Umbrel builds from a template.');
      packaged.add(name);
    }
    return `\${APP_DATA_DIR}/${UMBREL_FILES}/${relative}${suffix}`;
  };
  const awaited = new Set<string>();
  for (const name of names) {
    const source = input.services[name] as Record<string, unknown>;
    if (typeof source.image !== 'string' || !source.image.trim() || /[\s$]/.test(source.image)) {
      issues.add(`Invalid Umbrel image for ${name}.`);
      continue;
    }
    if (unavailableImages.has(source.image)) issues.add('Its image is not public, so it cannot be downloaded.');
    for (const key of Object.keys(source))
      if (!serviceKeys.has(key) && !(key === 'privileged' && source.privileged === false))
        issues.add(refusedOptions[key] ?? `Uses the container option ${key}, which Orbis does not support.`);
    const service: Record<string, unknown> = { image: source.image };
    const separate = ['image', 'environment', 'volumes', 'depends_on', 'ports', 'networks', 'container_name', 'hostname', 'extra_hosts', 'logging'];
    for (const [key, value] of Object.entries(source)) {
      if (!serviceKeys.has(key) || separate.includes(key)) continue;
      const translated = attempt(() => rewrite(value));
      if (translated !== undefined) service[key] = translated;
    }
    if (
      source.image === 'archivebox/archivebox:0.9.77@sha256:f63170551ec48d7aa087c71e2d093156dbf4b4ed8680e2f97f22483e3bc71e55' &&
      service.user === undefined
    )
      service.user = '911:911';
    if (source.image === 'guacamole/guacd:1.6.0@sha256:8974eaa9ba32f713daf311e7cc8cd7e4cdfba1edea39eed75524e78ef4b08f4f' && !service.healthcheck)
      service.healthcheck = { interval: '10s' };
    // Umbrel ignores a check that never succeeds, but Orbis waits for it. The name can mean IPv6, where many apps do not answer.
    const check = service.healthcheck;
    if (isRecord(check) && check.test)
      check.test = JSON.parse(JSON.stringify(check.test).replace(/(?<=https?:\/\/)(?:localhost|\$\$\(hostname -i\))(?![\w.-])/g, '127.0.0.1'));
    if (source.environment !== undefined) {
      const values = attempt(() => environment(source.environment));
      for (const value of Object.values(values ?? {})) attempt(() => text(value));
      if (values) service.environment = attempt(() => rewrite(values));
    }
    const hostname = source.hostname;
    if (hostname !== undefined) service.hostname = attempt(() => (expand(String(hostname)).includes(HOST) ? id : text(String(hostname))));
    if (source.cap_drop !== undefined && (!Array.isArray(source.cap_drop) || source.cap_drop.some((cap) => typeof cap !== 'string')))
      issues.add('Invalid Umbrel dropped capabilities.');
    if (
      source.cap_add !== undefined &&
      (!Array.isArray(source.cap_add) || source.cap_add.some((cap) => !defaultCapabilities.has(String(cap).replace(/^CAP_/, ''))))
    )
      issues.add('Needs extra rights on the server.');
    if (
      source.security_opt !== undefined &&
      (!Array.isArray(source.security_opt) || source.security_opt.some((option) => !/^no-new-privileges(?:[:=]true)?$/.test(String(option))))
    )
      issues.add('Turns off protection of the server.');
    if (
      source.deploy !== undefined &&
      (!isRecord(source.deploy) || Object.keys(source.deploy).join() !== 'resources' || JSON.stringify(source.deploy).includes('"devices"'))
    )
      issues.add('Uses the container option deploy, which Orbis does not support.');
    if (source.extra_hosts !== undefined) issues.add('Needs fixed addresses of the server.');
    if (source.volumes !== undefined) {
      if (!Array.isArray(source.volumes) || source.volumes.length > 64) issues.add('Invalid Umbrel volume list.');
      else service.volumes = source.volumes.map((mount) => attempt(() => volume(mount)));
    }
    const temporary = typeof service.tmpfs === 'string' ? [service.tmpfs] : service.tmpfs;
    if (Array.isArray(temporary) && temporary.every((target) => typeof target === 'string' && /^\/[\w./-]+$/.test(target))) {
      service.volumes = [...(Array.isArray(service.volumes) ? service.volumes : []), ...temporary.map((target) => ({ type: 'tmpfs', target }))];
      delete service.tmpfs;
    }
    if (source.depends_on !== undefined) {
      const dependencies = Array.isArray(source.depends_on)
        ? Object.fromEntries(source.depends_on.map((name) => [String(name), {}]))
        : source.depends_on;
      if (!isRecord(dependencies) || Object.keys(dependencies).some((dependency) => !names.includes(dependency)))
        issues.add('Umbrel service dependency is outside this application.');
      else {
        service.depends_on = source.depends_on;
        for (const [dependency, settings] of Object.entries(dependencies))
          if (isRecord(settings) && settings.condition === 'service_completed_successfully') awaited.add(dependency);
      }
    }
    const published = ports.get(name);
    if (published) {
      const extra = published.filter((entry) => name !== main || entry.udp || internalPort < entry.target || internalPort > entry.targetEnd);
      if (extra.length !== published.length && requiresAuth) issues.add('Opens its web page past the sign-in.');
      if (extra.some((entry) => entry.from <= publicPort && publicPort <= entry.to && !entry.udp)) issues.add('Opens its web port twice.');
      const web = published.filter((entry) => !extra.includes(entry));
      if (requiresHttps && web.some((entry) => entry.target !== entry.targetEnd)) issues.add('Opens its web page without a secure connection.');
      const kept =
        requiresAuth || requiresHttps
          ? extra
          : published.filter((entry) => !web.includes(entry) || entry.from !== publicPort || entry.to !== publicPort);
      if (kept.length) service.ports = kept.map((entry) => entry.text);
    }
    if (name === main) service['x-runtipi'] = { is_main: true, internal_port: internalPort };
    services[name] = service;
  }
  const database = services.db;
  if (isRecord(database) && String(database.image).startsWith('mariadb:') && isRecord(database.healthcheck)) {
    const test = database.healthcheck.test;
    if (Array.isArray(test) && test[0] === 'CMD-SHELL' && test[1] === 'mysqladmin ping -h localhost -u $$MYSQL_USER --password=$$MYSQL_PASSWORD') {
      test[1] = test[1].replace('localhost', '127.0.0.1');
      for (const service of Object.values(services)) {
        if (isRecord(service) && Array.isArray(service.depends_on) && service.depends_on.includes('db'))
          service.depends_on = Object.fromEntries(
            service.depends_on.map((name) => [name, { condition: name === 'db' ? 'service_healthy' : 'service_started' }]),
          );
      }
    }
  }
  for (const [name, service] of Object.entries(services) as [string, Record<string, unknown>][]) {
    const restart = String(service.restart);
    // Umbrel starts its apps itself after a reboot. Here Docker does, but not with the usual `on-failure` of these packages.
    if (awaited.has(name)) service.restart = /^on-failure(?::\d+)?$/.test(restart) ? restart : 'no';
    else {
      if (name !== main && ['no', 'false'].includes(restart)) issues.add('Starts a helper without saying what it is for.');
      delete service.restart;
    }
  }
  // An app that needs another one, or a script Orbis does not run, already has the reason why its values are missing.
  if (missing.size && exported && !(Array.isArray(manifest.dependencies) && manifest.dependencies.length)) {
    const [first, ...rest] = [...missing].sort();
    issues.add(`Needs ${first}${rest.length ? ` and ${rest.length} more values` : ''} from Umbrel.`);
  }
  for (const [name, script] of files) {
    if (!name.startsWith('hooks/') || name.endsWith('/.gitkeep')) continue;
    const folders = umbrelPreparedFolders(script.toString('utf8'));
    const prepared = (folder: string) => mounted.some((mount) => mount.startsWith(`${folder}/`.replace(/\/{2,}/g, '/')));
    if (!folders?.every(prepared)) issues.add('Runs Umbrel setup scripts that Orbis does not run.');
  }
  return {
    services,
    requiresAuth,
    publicPaths,
    aliases,
    fields: [...used.values()],
    files: [...packaged].sort(),
  };
}

/** Umbrel features that are not part of the Compose file. An unknown one refuses the app. */
function manifestIssues(manifest: Record<string, unknown>, services: Record<string, unknown> | undefined, issues: Set<string>) {
  if (![1, 1.1, 1.2, 2].includes(Number(manifest.manifestVersion)))
    issues.add(`Needs a newer Umbrel version (package format ${text(String(manifest.manifestVersion), 'manifest version', 40)}).`);
  for (const key of Object.keys(manifest)) if (!manifestKeys.has(key)) issues.add(`Uses the Umbrel setting ${key}, which Orbis does not know.`);
  if (manifest.disabled === true) issues.add('Umbrel no longer offers this app.');
  if (manifest.torOnly === true) issues.add('Works only through the Tor network.');
  if (manifest.nativeTlsHostnameSuffixes !== undefined) issues.add('Needs its own certificates.');
  if (
    manifest.storage !== undefined &&
    (!isRecord(manifest.storage) || manifest.storage.dataRoot !== 'data' || Object.keys(manifest.storage).length !== 1)
  )
    issues.add('Keeps its data in a way that Orbis does not know.');
  const list = (key: string): unknown[] => {
    const value = manifest[key] ?? [];
    return Array.isArray(value) ? value : reject(`Invalid Umbrel ${key}.`);
  };

  for (const permission of list('permissions'))
    if (!['STORAGE_DOWNLOADS', 'GPU'].includes(String(permission))) issues.add(`Needs the Umbrel permission ${String(permission).slice(0, 80)}.`);
  if (list('folderAccess').length > 64) reject('Invalid Umbrel folderAccess.');
  for (const folder of list('folderAccess')) {
    const mounts = isRecord(folder) && Array.isArray(folder.mounts) ? folder.mounts : [undefined];
    const mounted =
      mounts.length <= 64 &&
      mounts.every((mount) => {
        const targets = Object.entries(services ?? {})
          .filter(([name]) => !isRecord(mount) || mount.service === undefined || mount.service === name)
          .flatMap(([, service]) => (isRecord(service) && Array.isArray(service.volumes) ? service.volumes : []))
          .map((item) => String(item).split(':')[1]);
        return isRecord(mount) && targets.includes(String(mount.targetPath));
      });
    if (services && !mounted) issues.add('Needs a folder that you choose in the settings of Umbrel.');
  }
}

export const umbrelRefusal = (info: Pick<AppInfo, 'compatibility'>) =>
  info.compatibility?.reasons.length
    ? `Orbis cannot run this Umbrel app. ${info.compatibility.reasons.join(' ')}`
    : 'Orbis cannot run this Umbrel app.';

const passwordRules = { min: 12, max: 64, regex: '^[A-Za-z0-9._-]+$', pattern_error: 'Use letters, digits, dots, dashes and underscores.' };

export function umbrelAccess(compose: unknown) {
  const access = new Map<string, string>();
  if (!isRecord(compose) || !isRecord(compose.services)) return access;
  const runtime = compose['x-orbis-umbrel'];
  if (isRecord(runtime) && Array.isArray(runtime.public_paths))
    for (const path of runtime.public_paths) access.set(`path ${path}`, `**Path without Orbis sign-in** — \`${path}\``);
  for (const service of Object.values(compose.services)) {
    if (!isRecord(service)) continue;
    if (Array.isArray(service.ports))
      for (const port of service.ports) access.set(`port ${port}`, `**Extra port without Orbis sign-in** — \`${port}\``);
    for (const mount of Array.isArray(service.volumes) ? service.volumes : []) {
      const [from, , mode] = String(mount).split(':');
      const prefix = '${ROOT_FOLDER_HOST}/media/';
      if (from?.startsWith(prefix))
        access.set(
          `${from.slice(prefix.length)} (${mode === 'ro' ? 'read only' : 'read and write'})`,
          `**Shared files** — \`${from.slice(prefix.length)}\` (${mode === 'ro' ? 'read only' : 'read and write'}). App backups do not include these files.`,
        );
    }
  }
  return access;
}

export function translateUmbrelApp(input: {
  manifest: string;
  compose: string;
  urn: AppUrn;
  revision: string;
  files?: ReadonlyMap<string, Buffer>;
  packageIssues?: string[];
  previous?: { catalog_revision?: string; tipi_version?: number };
}) {
  const manifest = parseUmbrelYaml(input.manifest);
  if (!isRecord(manifest)) return reject('Invalid Umbrel manifest.');
  const id = text(manifest.id, 'id', 128);
  if (!identifier.test(id) || id !== input.urn.split(':')[0]) reject('Umbrel manifest id does not match its package.');
  const files = input.files ?? new Map<string, Buffer>();
  const issues = new Set(input.packageIssues ?? []);
  let translation: Translation | undefined;
  try {
    if (!/^[a-zA-Z0-9._+:-]+$/.test(text(manifest.version, 'version', 200))) issues.add('Invalid Umbrel version.');
    translation = translateCompose(parseUmbrelYaml(input.compose), id, manifest, input.urn, files, issues);
    manifestIssues(manifest, translation?.services, issues);
  } catch (error) {
    issues.add(error instanceof Error ? error.message : 'Unsupported Umbrel Compose.');
  }
  if (Array.isArray(manifest.dependencies)) {
    for (const dependency of manifest.dependencies)
      issues.add(typeof dependency === 'string' && dependency.length <= 128 ? `Needs the Umbrel app ${dependency}.` : 'Invalid Umbrel dependency.');
  } else if (manifest.dependencies != null) issues.add('Invalid Umbrel dependencies.');
  const requiresHttps = manifest.requiresHttps === true;
  const username = text(String(manifest.defaultUsername ?? ''), 'user name', 200);
  const defaultPassword = text(String(manifest.defaultPassword ?? ''), 'password', 200);
  const choosesPassword = manifest.deterministicPassword === true || defaultPassword.includes('$');
  if (choosesPassword && translation && !translation.fields.some(({ password }) => password)) issues.add('Its password is only shown by Umbrel.');
  const compose =
    translation && !issues.size
      ? dynamicComposeSchemaYaml({
          services: translation.services,
          'x-runtipi': { schema_version: 2 },
          'x-orbis-umbrel': {
            requires_auth: translation.requiresAuth,
            ...(requiresHttps && { requires_https: true }),
            ...(translation.publicPaths.length && { public_paths: translation.publicPaths }),
            ...(Object.keys(translation.aliases).length && { aliases: translation.aliases }),
          },
        })
      : null;
  if (compose instanceof type.errors) issues.add('Translated Umbrel Compose is invalid.');
  const reasons = [...issues];
  const access = !reasons.length && compose ? umbrelAccess(compose).values() : [];
  const notes = [
    ...(!choosesPassword && (username || defaultPassword)
      ? [
          `**First sign-in:** ${[username && `user \`${username}\``, defaultPassword && `password \`${defaultPassword}\``].filter(Boolean).join(', ')}`,
        ]
      : []),
    ...(Array.isArray(manifest.permissions) && manifest.permissions.includes('GPU')
      ? ['**Graphics card:** not used on Orbis. The app runs on the processor.']
      : []),
  ];
  const declaredCategory = String(manifest.category ?? '').toLowerCase();
  const category = APP_CATEGORIES.includes(declaredCategory as AppCategory)
    ? (declaredCategory as AppCategory)
    : (categoryMap[declaredCategory] ?? 'utilities');
  const previousVersion = input.previous?.tipi_version ?? 0;
  const digest = crypto.createHash('sha256').update(input.manifest).update('\0').update(input.compose).update('\0').update(input.revision);
  for (const name of [...(files.has('exports.sh') ? ['exports.sh'] : []), ...(translation?.files ?? [])])
    digest
      .update('\0')
      .update(name)
      .update('\0')
      .update(files.get(name) ?? '');
  const revision = digest.digest('hex');
  const gallery = Array.isArray(manifest.gallery)
    ? manifest.gallery.slice(0, 12).flatMap((item) => {
        const remote = url(item);
        if (remote) return [remote];
        return typeof item === 'string' && /^[a-zA-Z0-9_-]+\.(jpg|jpeg|png|webp)$/.test(item)
          ? [`https://raw.githubusercontent.com/getumbrel/umbrel-apps-gallery/master/${id}/${item}`]
          : [];
      })
    : [];
  const infoInput = {
    id,
    urn: input.urn,
    name: text(manifest.name, 'name', 200),
    short_desc: text(manifest.tagline ?? '', 'tagline', 1000),
    description: [...access, text(manifest.description ?? '', 'description', 100000), ...(reasons.length ? [] : notes)].join('\n\n'),
    author: text(String(manifest.developer ?? ''), 'developer'),
    version: text(manifest.version, 'version', 200),
    source: url(manifest.repo) ?? '',
    website: url(manifest.website),
    port: port(manifest.port),
    tipi_version: input.previous?.catalog_revision === revision ? previousVersion || 1 : previousVersion + 1,
    available: reasons.length === 0,
    categories: [category],
    dynamic_config: true,
    exposable: true,
    catalog_format: 'umbrel',
    catalog_revision: revision,
    gallery,
    release_notes: text(manifest.releaseNotes ?? '', 'release notes', 100000),
    url_suffix: typeof manifest.path === 'string' && /^\/(?!\/)[^\r\n]*$/.test(manifest.path) ? manifest.path : undefined,
    form_fields:
      translation?.fields.map(({ secret, password }) =>
        password && choosesPassword
          ? {
              type: 'password',
              label: 'Password',
              hint: username ? `You sign in to the app as ${username} with this password.` : 'You sign in to the app with this password.',
              env_variable: secret.name,
              required: true,
              ...passwordRules,
            }
          : {
              type: 'random',
              label: password ? 'Application password' : secret.identifier === 'APP_SEED' ? 'Application seed' : 'Application secret',
              env_variable: secret.name,
              min: secret.length,
              encoding: secret.encoding,
            },
      ) ?? [],
    compatibility: {
      supported: reasons.length === 0,
      reasons,
      requires_auth: translation?.requiresAuth ?? true,
      ...(requiresHttps && { requires_https: true }),
    },
  };
  const info = appInfoSchema(Object.fromEntries(Object.entries(infoInput).filter(([, value]) => value !== undefined)));
  if (info instanceof type.errors) return reject('Invalid translated Umbrel app metadata.');
  return {
    info: info as AppInfo,
    compose: reasons.length || compose instanceof type.errors ? null : compose,
    files: translation?.files ?? [],
  };
}

export const REVIEW_ACCESS = 'This update requests new access. Open the app page and review the update before continuing.';
export const UMBREL_CHANGED = 'This Umbrel app changed in the store. Reload its page and review the app before installing it.';

export function assertUmbrelRuntimeAccess(
  info: Pick<AppInfo, 'catalog_format' | 'compatibility' | 'available'>,
  form: { enableAuth?: boolean; openPort?: boolean; exposed?: boolean; exposedLocal?: boolean },
) {
  if (info.catalog_format !== 'umbrel') return;
  if (!info.available || !info.compatibility?.supported) throw new BadRequestException(umbrelRefusal(info));
  if (info.compatibility.requires_https && (form.openPort === true || (!form.exposedLocal && !form.exposed)))
    throw new BadRequestException('This Umbrel app requires a secure connection through a local or public domain, with direct port access disabled.');
  if (info.compatibility.requires_auth && (form.enableAuth !== true || form.openPort === true || (!form.exposedLocal && !form.exposed)))
    throw new BadRequestException(
      'This Umbrel app requires Orbis authentication through a protected local or public domain, with direct port access disabled.',
    );
}
