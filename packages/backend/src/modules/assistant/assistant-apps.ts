import { validateAppUrn } from '@/common/helpers/app-helpers';
import { readFreshInstallResult } from '../app-lifecycle/install-result';
import { interruptible } from '@/common/interruptible';
import { isRecord } from '@/common/values';
import { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { appStatus, privateRoutes } from '../agent-access/addresses';
import type Dockerode from 'dockerode';
import { AppHeldException, enterAppChange } from '@/common/app-changes';
import { enterBackupMutation } from '@/common/backup-maintenance';
import { revisionOf } from '@/common/revision';
import type { AgentApi } from '../agent-access/agent-api';
import type { Plan } from '../agent-access/agent-effects';
import { readApp } from '../agent-access/agent-tools';
import { ToolError } from '../agent-access/agent-input';
import type { InsideTool } from './assistant-dialog';
import { appFile } from './assistant-files';
import { appRequest, endpoints, select, requestData, whenReady, type Input } from './assistant-network';
import { commandPlan, repairFiles } from './assistant-command';
import { HostProblem, serverCommand } from './assistant-host';
import { dangerousRequest } from './assistant-policy';
import type { Secrets } from './assistant-secrets';

const app = { type: 'string', pattern: '^[a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+$' } as const;
const path = { type: 'string', maxLength: 2048 } as const;
const service = { type: 'string', maxLength: 128 } as const;
const text = { type: 'string', maxLength: 1048576 } as const;
const object = { type: 'object' } as const;
const command = {
  command: { type: 'string', pattern: '\\S', maxLength: 8192 },
  stdin: { type: 'string', maxLength: 65536 },
  timeout: { type: 'integer', minimum: 1, maximum: 120 },
} as const;
const commands = 'Seconds default to 30, maximum 120. Only stdin may contain secret references. Never put passwords in commands.';
export const appTools: Record<string, InsideTool> = {
  app_places: {
    description: 'Find service names, shared network addresses and ports, web status and top level files for an installed app.',
    input: { app },
    required: ['app'],
  },
  app_request: {
    description:
      'HTTP to one service. Defaults to GET on its main port. No redirects. Cookies stay with this app. Send one of json, form or body. GET and HEAD only read.',
    input: {
      app,
      service,
      port: { type: 'integer', minimum: 1, maximum: 65535 },
      method: { type: 'string', enum: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] },
      path,
      headers: object,
      body: text,
      form: object,
      json: object,
    },
    required: ['app', 'path'],
  },
  list_app_files: { description: 'List files in a relative folder of the app data directory.', input: { app, path }, required: ['app'] },
  read_app_file: { description: 'Read a relative UTF-8 app data file up to 1 MiB.', input: { app, path }, required: ['app', 'path'] },
  write_app_file: {
    description:
      'Atomically replace up to 1 MiB of app text and keep an old copy. Stop the app first if it writes the file. Restart to reload configuration.',
    input: { app, path, text },
    required: ['app', 'path', 'text'],
  },
  run_in_app: {
    description: `Run a shell command inside one running service. ${commands}`,
    input: { app, service, user: { type: 'string', pattern: '^[a-zA-Z0-9_-]+(:[a-zA-Z0-9_-]+)?$' }, ...command },
    required: ['app', 'command'],
  },
  run_on_server: {
    description: `Run an exact non-interactive command on the server. Start with read, e.g. ss -lntup, journalctl -n 50 or systemctl status SERVICE. Run systemctl alone. For service changes use systemctl --show-transaction restart NAME.service (or start, stop, reload) so Orbis can identify the queued job. Repair supports start, stop, reload or restart of one ordinary service, or writes to one listed file (set file, redirect directly, no rename, 64 KiB maximum, shell stops on errors). Keeps the last 20 file backups in total. Root requires Full access or Unattended, Commands as root on the target server and individual approval in Ask Orbis. No network, Docker socket, Orbis data or power controls. Use app tools for containers. ${commands}`,
    input: {
      ...command,
      access: { type: 'string', enum: ['read', 'repair', 'root'] },
      reason: { type: 'string', pattern: '\\S', maxLength: 320 },
      changes: {
        type: 'string',
        pattern: '\\S',
        maxLength: 512,
        description: 'Required for repair and root. Describe the expected change and risks.',
      },
      file: { type: 'string', enum: repairFiles },
    },
    required: ['command', 'access', 'reason'],
  },
};
export const isAppTool = (tool: string) => Object.hasOwn(appTools, tool);
export const isRead = (tool: string, input: Input) =>
  ['app_places', 'read_app_file', 'list_app_files'].includes(tool) ||
  (tool === 'app_request' && ['GET', 'HEAD'].includes(String(input.method ?? 'GET')) && !dangerousRequest(input));
export const appTitles: Record<string, string> = {
  app_places: 'App addresses',
  app_request: 'Request to app',
  read_app_file: 'Read file',
  list_app_files: 'List files',
  write_app_file: 'Write app file',
  run_in_app: 'Run in app',
  run_on_server: 'Run a server command',
};
export function commandCode(input: Input) {
  if (input.command) return String(input.command) + (input.stdin === undefined ? '' : `\n\nStandard input:\n${input.stdin}`);
  return JSON.stringify(input, null, 2);
}

const wrapper = `IFS= read -r data || exit 125
command -v setsid >/dev/null && command -v base64 >/dev/null || {
  echo "This container lacks the shell tools needed to run a command (setsid and base64)." >&2
  exit 125
}
printf %s "$data" | base64 -d | setsid sh -c "$1" &
job=$!
exec 3<&0
( read -r cancel <&3; kill -KILL -"$job" 2>/dev/null || kill -KILL "$job" 2>/dev/null ) &
guard=$!
setsid sh -c 'sleep "$1" && kill -KILL -"$2"' orbis "$2" "$job" </dev/null >/dev/null 2>&1 3<&- &
timer=$!
wait "$job"
status=$?
kill -KILL -"$job" 2>/dev/null
kill "$guard" 2>/dev/null
kill -KILL -"$timer" 2>/dev/null || kill "$timer" 2>/dev/null
exit "$status"`;

async function execute(docker: Dockerode, id: string, input: Input, signal: AbortSignal) {
  const exec = await interruptible(signal, () =>
    docker.getContainer(id).exec({
      abortSignal: signal,
      Cmd: ['sh', '-c', wrapper, 'orbis', String(input.command), String(input.timeout ?? 30)],
      User: input.user as string | undefined,
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
    }),
  );
  const stream = await interruptible(signal, async () => {
    const started = await exec.start({ hijack: true, stdin: true, abortSignal: signal });
    if (signal.aborted) started.destroy();
    return started;
  });
  let output = '';
  const capture = new Writable({
    write(bytes, _, next) {
      if (output.length <= 60000) output += bytes.toString();
      next();
    },
  });
  const stop = () => {
    stream.end('stop\n');
    setTimeout(() => stream.destroy(), 1000).unref();
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    docker.modem.demuxStream(stream, capture, capture);
    const done = finished(stream, { writable: false, signal });
    if (signal.aborted) stream.end();
    else stream.write(`${Buffer.from(String(input.stdin ?? '')).toString('base64')}\n`);
    await done;
    signal.throwIfAborted();
    const { ExitCode, Running } = await interruptible(signal, () => exec.inspect({ abortSignal: signal }));
    if (Running || ExitCode === null) throw new ToolError('The command did not finish. Check the app before trying again.');
    return { exit: ExitCode, output: output.slice(0, 60000), cut: output.length > 60000 };
  } finally {
    signal.removeEventListener('abort', stop);
    if (!signal.aborted || !stream.writableEnded) stream.destroy();
  }
}

export class AppTools {
  constructor(
    private readonly docker: Dockerode,
    private readonly root: string,
    private readonly ip: string,
    private readonly settings?: { localDomain?: string; sslPort?: number },
    private readonly dataDir?: string,
  ) {}
  async freshInstall(app: unknown, task: string) {
    if (!this.dataDir || typeof app !== 'string') return;
    const receipt = await readFreshInstallResult(this.dataDir, validateAppUrn(app), task);
    if (receipt) return { app, id: receipt.appId, createdAt: receipt.appCreatedAt };
  }
  async ready(api: AgentApi, app: string, stop: AbortSignal) {
    const signal = AbortSignal.any([stop, AbortSignal.timeout(15000)]);
    const found = await interruptible(signal, () => readApp(api, app));
    if (!found.app || found.app.status !== 'running' || found.info.no_gui) return;
    const port = Number(found.app.port ?? found.info.port);
    const reply = await whenReady(
      async () => {
        const places = await interruptible(signal, () => endpoints(this.docker, app, port, signal));
        const main = places.find((p) => p.main) ?? (places.length === 1 ? places[0] : undefined);
        if (!main?.running) return { status: 503 };
        if (!main.ip || !main.main) return { status: undefined };
        const info = await interruptible(signal, () => this.docker.getContainer(main.id).inspect({ abortSignal: signal }));
        if (info.State.Health && info.State.Health.Status !== 'healthy') return { status: 503 };
        const probe = app.startsWith('jellyfin:') ? { path: '/Startup/Configuration' } : { path: '/', method: 'HEAD' };
        return appRequest(main, probe, new Map(), signal);
      },
      signal,
      true,
    );
    return reply.status === undefined ? undefined : reply.status < 500 && reply.status !== 425;
  }

  async plan(tool: string, input: Input, api: AgentApi, stop: AbortSignal): Promise<Plan> {
    if (tool === 'run_on_server') return commandPlan(input);
    const signal = AbortSignal.any([stop, AbortSignal.timeout(15_000)]);
    if (
      typeof input.command === 'string' &&
      (/\{\{secret:|\0/.test(input.command) ||
        /(?:orbis|runtipi|sentinel|assistant\.json|docker\.sock|host\.sock|userdel|deluser|useradd|usermod|adduser|groupadd|groupdel|groupmod|passwd|chpasswd|sudoers|system-reset|\b(?:poweroff|shutdown|reboot|halt|systemctl|chmod|chown|setfacl)\b)/i.test(
          input.command,
        ))
    )
      throw new ToolError('Use stdin for private values. Server accounts and Orbis controls are protected.');
    const app = String(input.app);
    const found = await interruptible(signal, () => readApp(api, app));
    if (!found.app || found.info.urn !== app || found.app.status === 'missing') throw new ToolError('Install this app first.');
    const targets = [{ app, id: Number(found.app.id), createdAt: Number(found.app.createdAt) }];
    const effects = [{ label: 'App', value: app }];
    if (tool === 'write_app_file' || (isRead(tool, input) && tool !== 'app_request'))
      return { targets, effects: [...effects, { label: 'File', value: String(input.path ?? '') }] };
    const place = select(
      await interruptible(signal, () => endpoints(this.docker, app, Number(found.app?.port ?? found.info.port), signal)),
      input.service,
    );
    effects.push({ label: 'Container', value: place.name });
    if (tool === 'run_in_app') {
      const inspection = await interruptible(signal, () => this.docker.getContainer(place.id).inspect({ abortSignal: signal }));
      if (place.wide || inspection.HostConfig.Privileged || inspection.HostConfig.PidMode === 'host' || inspection.HostConfig.CapAdd?.length)
        throw new ToolError('Commands are unavailable for containers with host privileges.');
      effects.push({ label: 'User', value: String(input.user ?? (inspection.Config?.User || 'Container default')) });
    } else {
      requestData(place, input, new Map());
      effects.push({ label: 'Request', value: `${input.method ?? 'GET'} ${place.name}:${input.port ?? place.main ?? place.ports[0]}${input.path}` });
    }
    return { targets, effects, seen: revisionOf(place), ...(tool === 'app_request' && place.main && !place.wide && { mainPort: place.main }) };
  }

  async run(tool: string, input: Input, api: AgentApi, secrets: Secrets, stop: AbortSignal, confirmed?: Plan) {
    const signal = tool === 'run_on_server' ? stop : AbortSignal.any([stop, AbortSignal.timeout(Number(input.timeout ?? 30) * 1000 + 1000)]);
    const release = enterBackupMutation('assistant app tool');
    if (!release) throw new ToolError('Orbis is finishing another operation. Try again shortly.');
    let leave: (() => Promise<void>) | undefined;
    try {
      signal.throwIfAborted();
      if (tool === 'run_on_server') return await serverCommand(input, signal);
      const app = String(input.app);
      if (!isRead(tool, input)) leave = await enterAppChange(app, 'update');
      const found = await interruptible(signal, () => readApp(api, app));
      const target = confirmed?.targets[0];
      if (
        !found.app ||
        found.info.urn !== app ||
        found.app.status === 'missing' ||
        (target && (target.id !== Number(found.app.id) || target.createdAt !== Number(found.app.createdAt)))
      )
        throw new ToolError('Check the current installation first.');
      signal.throwIfAborted();
      if (tool.endsWith('_file') || tool === 'list_app_files')
        return await appFile(this.root, app, String(input.path ?? ''), tool, signal, input.text as string | undefined);
      const port = Number(found.app.port ?? found.info.port);
      const places = await interruptible(signal, () => endpoints(this.docker, app, port, signal));
      if (tool === 'app_places') {
        const main = places.find((p) => p.main) ?? (places.length === 1 ? places[0] : undefined);
        const [status, files, privateAccess] = await Promise.all([
          main?.running && main.ip
            ? appRequest(main, { path: '/', method: 'HEAD' }, new Map(), AbortSignal.any([signal, AbortSignal.timeout(3000)])).catch(() => null)
            : null,
          appFile(this.root, app, '', 'list_app_files', signal).catch(() => null),
          privateRoutes(api),
        ]);
        const { addresses, configuredAddresses } = appStatus(found, {
          settings: { ...this.settings, internalIp: this.ip },
          routes: isRecord(privateAccess) && isRecord(privateAccess.apps) ? privateAccess.apps : {},
          tasks: new Map(),
        });
        const address =
          addresses.find((item) => item.reachable !== false && item.label === 'Domain') ?? addresses.find((item) => item.reachable !== false);
        return {
          address: address?.url,
          configuredAddresses,
          addresses,
          main: main?.main,
          status: status?.status ?? null,
          services: places.map(({ service, name, ports, ip, running }) => ({
            service,
            name,
            running,
            ports,
            addresses: ip ? ports.map((p) => `${name}:${p}`) : [],
          })),
          files,
        };
      }
      const place = select(places, input.service);
      if (confirmed?.seen && revisionOf(place) !== confirmed.seen) throw new ToolError('The container changed. Check app_places.');
      signal.throwIfAborted();
      if (tool === 'run_in_app') return await execute(this.docker, place.id, input, signal);
      if (tool !== 'app_request') throw new ToolError('Unknown app operation.');
      const jar = secrets.cookies(`${app}/${found.app.id}/${found.app.createdAt}`);
      let first = true;
      return await whenReady(
        async () => {
          if (!first) {
            const current = select(await interruptible(signal, () => endpoints(this.docker, app, port, signal)), input.service);
            if (revisionOf(current) !== revisionOf(place)) throw new ToolError('The container changed. Check app_places.');
          }
          first = false;
          return appRequest(place, input, jar, signal);
        },
        signal,
        isRead(tool, input),
      );
    } catch (error) {
      if (error instanceof HostProblem) throw error;
      if (signal.aborted)
        throw new ToolError(
          stop.aborted ? 'Stopped. Check the target before trying again.' : 'The operation timed out. Check the target before trying again.',
        );
      if (tool === 'run_on_server') throw new HostProblem('The Host did not confirm the result. Check the server before trying again.');
      if (error instanceof AppHeldException) throw new ToolError(error.message);
      if (error instanceof ToolError) throw error;
      throw new ToolError('The operation did not finish. Check the service, path and port.');
    } finally {
      try {
        await leave?.();
      } finally {
        release();
      }
    }
  }
}
