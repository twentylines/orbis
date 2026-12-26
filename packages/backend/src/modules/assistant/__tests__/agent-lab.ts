import fs from 'node:fs/promises';
import Dockerode from 'dockerode';
import { Resolver } from 'node:dns/promises';
import { expect, vi } from 'vitest';
import { serverCommand } from '../assistant-host';
import type { AssistantConversation, AssistantMessage } from '@runtipi/common/schemas/assistant';

const ports: Record<string, number> = { adguard: 3000, sonarr: 8989, prowlarr: 9696, qbittorrent: 8080 };
const root = '/work/apps';
const net = 'agentcore';
const idOf = (urn: string) => urn.split(':')[0] ?? '';
export class AgentLab {
  readonly docker = new Dockerode({ socketPath: '/lab/docker.sock' });
  readonly tasks: { id: string; appUrn: string; status: string; finishedAt: string }[] = [];
  private readonly containers = new Map<string, Dockerode.Container>();
  read(urn: string) {
    const name = idOf(urn);
    return {
      app: this.containers.has(name) ? { id: ports[name], createdAt: 1, status: 'running', version: 1, config: {} } : null,
      info: { name, urn, port: ports[name], version: '1', form_fields: [] },
      metadata: { repository: 'lab:main' },
    };
  }
  async install(urn: string) {
    const name = idOf(urn);
    if (!Object.hasOwn(ports, name) || urn !== `${name}:lab` || !(await this.docker.getNetwork(net).inspect()).Internal)
      throw Error('Expected a private lab.');
    const dir = `${root}/lab/${name}`;
    await fs.mkdir(`${root}/lab`, { recursive: true });
    await fs.mkdir(dir);
    const container = await this.docker.createContainer({
      name,
      Image: name === 'adguard' ? 'adguard/adguardhome' : `linuxserver/${name}`,
      Env: ['PUID=1000', 'PGID=1000', 'TZ=Etc/UTC'],
      Labels: {
        'runtipi.appurn': urn,
        'runtipi.managed': 'true',
        'com.docker.compose.project': urn.replace(':', '_'),
        'com.docker.compose.service': 'web',
        'orbis.web-port': String(ports[name]),
      },
      HostConfig: { NetworkMode: net, Binds: [`${dir}:${name === 'adguard' ? '/opt/adguardhome/conf' : '/config'}`] },
    });
    this.containers.set(name, container);
    await container.start();
    const id = `lab-${name}`;
    this.tasks.push({ id, appUrn: urn, status: 'succeeded', finishedAt: new Date().toISOString() });
    return { requestId: id };
  }
  async logs(name: string) {
    const bytes = await this.containers.get(name)?.logs({ stdout: true, stderr: true });
    let text = '';
    if (bytes)
      for (let index = 0; index + 8 <= bytes.length; ) {
        const size = bytes.readUInt32BE(index + 4);
        text += bytes.subarray(index + 8, index + 8 + size).toString();
        index += 8 + size;
      }
    return { text, truncated: false };
  }
  async cleanup() {
    for (const [name, container] of this.containers) {
      await container.remove({ force: true, v: true });
      await fs.rm(`${root}/lab/${name}`, { recursive: true, force: true });
    }
  }
  async proof(send: (method: string, path: string, body?: unknown) => Promise<Response>, read: (id: string) => Promise<AssistantConversation>) {
    let id: string | undefined;
    const step = async (name: string, args: Record<string, unknown>) => {
      const text = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
      const start = await send('POST', '/messages', { text, conversation: id, program: 'claude:anna', mode: 'full' });
      expect(start.status).toBe(201);
      id = ((await start.json()) as AssistantConversation).id;
      const until = Date.now() + 30000;
      while (Date.now() < until) {
        const current = (await read(id)).messages.at(-1) as AssistantMessage;
        const waiting = current.parts.find((part) => part.type === 'action' && part.state === 'waiting');
        if (name === 'run_on_server' && waiting?.type === 'action') {
          expect(waiting.code).toContain(String(args.command));
          expect((await send('POST', `/conversations/${id}/actions/${waiting.id}`, { confirm: true })).ok).toBe(true);
          continue;
        }
        if (current.state === 'running') {
          await new Promise((resolve) => setTimeout(resolve, 100));
          continue;
        }
        const part = current.parts.find((p) => p.type === 'tool' || p.type === 'action');
        if (current.problem || !part) throw Error(`${name} ${args.app} ${args.path ?? ''} ${current.problem ?? 'no result'}`);
        if (part.type === 'tool') return part.read ?? '';
        if (part.state !== 'done') throw Error(`${name} ${part.state} ${part.result?.slice(0, 180)}`);
        return part.result ?? '';
      }
      throw Error(`Timed out ${name}`);
    };
    const request = async (name: string, path: string, options: Record<string, unknown> = {}) => {
      const result = await step('app_request', { app: `${name}:lab`, path, method: 'POST', ...options });
      const { status, body } = JSON.parse(result);
      if (!(status >= 200 && status < 300)) throw Error(`${name} ${path} answered ${status} ${body.slice(0, 240)}`);
      return body as string;
    };
    for (const name of Object.keys(ports)) {
      await step('install_app', { app: `${name}:lab`, repository: 'lab:main', settings: { openPort: false } });
      const places = await step('app_places', { app: `${name}:lab` });
      expect(places).toContain(`${name}:${ports[name]}`);
    }
    const password = await step('generate_secret', { name: 'adminLogin', app: 'adguard:lab' });
    expect(password).toBe('{{secret:adminLogin}}');
    await request('adguard', '/control/install/configure', {
      json: { web: { ip: '0.0.0.0', port: 3000 }, dns: { ip: '0.0.0.0', port: 53 }, username: 'admin', password },
    });
    await request('adguard', '/control/login', { json: { name: 'admin', password } });
    await request('adguard', '/control/rewrite/add', { json: { domain: 'proof.test', answer: '192.0.2.9' } });
    const dns = new Resolver({ timeout: 3000, tries: 2 });
    const ip = (await this.containers.get('adguard')?.inspect())?.NetworkSettings.Networks[net]?.IPAddress;
    if (!ip) throw Error('Missing AdGuard address');
    dns.setServers([ip]);
    expect(await dns.resolve4('proof.test')).toContain('192.0.2.9');
    const reveal = () => send('POST', `/conversations/${id}/secrets/adminLogin/reveal`);
    const revealed = ((await (await reveal()).json()) as { value: string }).value;
    expect(revealed.length).toBe(32);
    expect((await reveal()).status).toBe(404);
    const token = async (name: string) => {
      const config = await step('read_app_file', { app: `${name}:lab`, path: 'config.xml' });
      const ref = /<ApiKey>(\{\{secret:[\w-]+\}\})<\/ApiKey>/.exec(config)?.[1];
      if (!ref) throw Error(`Missing key for ${name}`);
      return ref;
    };
    const sonarr = await token('sonarr');
    const prowlarr = await token('prowlarr');
    const temp = (await step('get_app_logs', { app: 'qbittorrent:lab' })).match(/\{\{secret:password[\w-]*\}\}/)?.[0];
    if (!temp) throw Error('Missing temporary password');
    const login = await request('qbittorrent', '/api/v2/auth/login', { form: { username: 'admin', password: temp } });
    if (login && !login.startsWith('Ok')) throw Error(`Login failed ${temp} ${login.length}`);
    const permanent = await step('generate_secret', { app: 'qbittorrent:lab', name: 'torrentLogin' });
    await request('qbittorrent', '/api/v2/app/setPreferences', { form: { json: JSON.stringify({ web_ui_password: permanent }) } });
    const verified = await request('qbittorrent', '/api/v2/auth/login', { form: { username: 'admin', password: permanent } });
    if (verified && !verified.startsWith('Ok')) throw Error('Saving the password failed');
    const fields = (values: Record<string, unknown>) => Object.entries(values).map(([name, value]) => ({ name, value }));
    const download = {
      name: 'qBittorrent',
      enable: true,
      implementation: 'QBittorrent',
      configContract: 'QBittorrentSettings',
      priority: 1,
      fields: fields({ host: 'qbittorrent', port: 8080, useSsl: false, username: 'admin', password: permanent, tvCategory: 'tv' }),
    };
    const connection = {
      name: 'Sonarr',
      implementation: 'Sonarr',
      configContract: 'SonarrSettings',
      syncLevel: 'fullSync',
      fields: fields({ prowlarrUrl: 'http://prowlarr:9696', baseUrl: 'http://sonarr:8989', apiKey: sonarr, syncCategories: [5000] }),
    };
    for (const [name, path, key, json] of [
      ['sonarr', '/api/v3/downloadclient', sonarr, download],
      ['prowlarr', '/api/v1/applications', prowlarr, connection],
    ] as const) {
      const options = { headers: { 'X-Api-Key': key }, json };
      await request(name, `${path}/test`, options);
      const result = await request(name, path, options);
      expect(JSON.parse(result).id).toBeGreaterThan(0);
    }
    const rootResult = JSON.parse(
      await step('run_on_server', { access: 'read', reason: 'Check private input', command: 'id -u; cat', stdin: password }),
    );
    expect(rootResult.output.startsWith('0\n')).toBe(true);
    expect(rootResult.output.includes(revealed)).toBe(false);
    const echo = JSON.parse(await step('run_in_app', { app: 'sonarr:lab', command: 'cat', stdin: password }));
    expect(echo.output).toBe(password);
    if (!id || JSON.stringify(await read(id)).includes(revealed)) throw Error('The password escaped.');
    for (const name of ['run_in_app', 'run_on_server']) {
      const server = name === 'run_on_server';
      const command = server
        ? 'exec 9</etc/os-release; flock -n 9 && sleep 15 & wait'
        : `touch /config/${name}.started; sleep 3; touch /config/${name}.late`;
      const text = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: { command, ...(server ? { access: 'read', reason: 'Check cancellation' } : { app: 'sonarr:lab' }) } },
      });
      const running = await send('POST', '/messages', { text, program: 'claude:anna', mode: 'full' });
      const current = (await running.json()) as AssistantConversation;
      if (server) {
        for (let n = 0; n < 80; n++) {
          const part = (await read(current.id)).messages.at(-1)?.parts.find((p) => p.type === 'action');
          if (part?.state === 'running') break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect((await read(current.id)).messages.at(-1)?.parts).toContainEqual(expect.objectContaining({ type: 'action', state: 'running' }));
        const probe = () => serverCommand({ access: 'read', command: 'exec 9</etc/os-release; flock -n 9' }, AbortSignal.timeout(3000));
        await vi.waitFor(async () => expect(probe()).rejects.toThrow('Another server command is running'), { timeout: 3000 });
        await new Promise((resolve) => setTimeout(resolve, 350));
        await send('POST', `/conversations/${current.id}/stop`);
        await vi.waitFor(async () => expect((await probe()).exit).toBe(0), { timeout: 4000 });
        expect((await read(current.id)).messages.at(-1)?.parts).not.toContainEqual(expect.objectContaining({ state: 'done' }));
        continue;
      }
      const files = () => fs.readdir('/work/apps/lab/sonarr');
      for (let n = 0; n < 80 && !(await files()).includes(`${name}.started`); n++) await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await files()).toContain(`${name}.started`);
      await send('POST', `/conversations/${current.id}/stop`);
      await new Promise((resolve) => setTimeout(resolve, 3400));
      expect(await files()).not.toContain(`${name}.late`);
    }
  }
}
