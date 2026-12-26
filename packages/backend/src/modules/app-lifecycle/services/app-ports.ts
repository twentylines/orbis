import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ConflictException, Inject, Injectable } from '@nestjs/common';
import { ConfigurationService } from '@/core/config/configuration.service';
import { createAppUrn, validateAppUrn } from '@/common/helpers/app-helpers';
import { type AppInfo, dynamicComposeSchemaYaml } from '@runtipi/common/schemas';
import type { AppUrn } from '@runtipi/common/types';
import type Dockerode from 'dockerode';
import { AppFilesManager } from '../../apps/app-files-manager';
import { AppHelpers } from '../../apps/app.helpers';
import { AppsRepository } from '../../apps/apps.repository';
import { MarketplaceService } from '../../marketplace/marketplace.service';
import { DOCKERODE } from '../../docker/docker.module';
import { DockerComposeBuilder } from '../../docker/builders/compose.builder';
import { readEffectiveAppCompose } from '../../docker/app-volume-invocation';
import {
  claims,
  dnsPort,
  listeners,
  nextPort,
  portConflict,
  publishedPorts,
  reason,
  type Listener,
  type PortNotice,
} from '../../docker/published-ports';
import type { AppEventFormInput } from '../../queue/entities/app-events';
import { appFormSchema } from '../dto/app-lifecycle.dto';

type Choice = { notices: PortNotice[]; error?: string; port?: number; field?: string; changes?: Record<string, number> };
type Plan = Choice & { bindings?: Listener[]; retry?: boolean };

async function bounded<T>(operation: Promise<T>) {
  const controller = new AbortController();
  try {
    return await Promise.race([operation, delay(1400, undefined, { signal: controller.signal })]);
  } catch {
    return undefined;
  } finally {
    controller.abort();
  }
}
type Action = 'install' | 'start' | 'settings' | 'update';
@Injectable()
export class AppPorts {
  constructor(
    private readonly files: AppFilesManager,
    private readonly helpers: AppHelpers,
    private readonly config: ConfigurationService,
    private readonly apps: AppsRepository,
    private readonly store: MarketplaceService,
    @Inject(DOCKERODE) private readonly docker: Dockerode,
  ) {}

  async onApplicationBootstrap() {
    const status = await dnsPort('status');
    if (Array.isArray(status?.apps))
      for (const name of status.apps) {
        try {
          const urn = validateAppUrn(name);
          if (!(await this.apps.getAppByUrn(urn))) await dnsPort('release', urn);
        } catch {
          return;
        }
      }
  }

  async preview(urn: AppUrn, input: unknown): Promise<Choice> {
    try {
      const form = appFormSchema.assert(input);
      const app = await this.apps.getAppByUrn(urn);
      const info = app ? await this.files.getInstalledAppInfo(urn) : await this.store.getAppInfoFromAppStore(urn);
      if (info) {
        const choice = await bounded(this.plan(urn, info, form, app ? 'settings' : 'install', false));
        if (choice) {
          const { notices, error, port, field, changes } = choice;
          return { notices, error, port, field, changes };
        }
      }
    } catch {
      return { notices: [] };
    }
    return { notices: [] };
  }

  async choose(urn: AppUrn, info: AppInfo, form: AppEventFormInput, action: Action, stage?: string) {
    let choice = await bounded(this.plan(urn, info, form, action, action !== 'install', stage));
    if (choice?.retry) {
      await delay(2500);
      choice = await bounded(this.plan(urn, info, form, action, false, stage));
    }
    if (choice?.error) throw new ConflictException(choice.error);
    if (!choice?.bindings) return;
    claims.set(urn, { ports: choice.bindings, notices: choice.notices.filter((n) => 'to' in n) });
    Object.assign(form, choice.changes);
    return choice.port;
  }

  private async plan(urn: AppUrn, info: AppInfo, form: AppEventFormInput, action: Action, wait: boolean, stage?: string): Promise<Plan> {
    const empty = { notices: [] };
    if (!process.env.ORBIS_HOST_SOCKET || form.skipEnv) return empty;
    const app = await this.apps.getAppByUrn(urn);
    const source =
      action === 'install' && !app ? await this.store.getSourceDockerComposeYaml(urn) : await this.files.getSourceDockerComposeYaml(urn, stage);
    const compose = dynamicComposeSchemaYaml.assert(source.content);
    const custom = app?.userConfigEnabled !== false;
    const override = custom ? await this.files.getUserComposeFile(urn) : undefined;
    const env = custom ? await this.files.getUserEnv(urn) : undefined;
    const builder = await DockerComposeBuilder.forApp(
      this.docker,
      form,
      this.config.get('internalIp'),
      this.files.getAppPaths(urn).appDataDir,
      override?.content,
    );
    const render = async (values: AppEventFormInput) => {
      const text = builder.getDockerCompose(compose, values, urn, app?.subnet ?? '172.30.255.0/24', this.config.get('architecture'), info);
      const environment = await this.helpers.renderAppEnv(urn, info, values);
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-ports-'));
      try {
        const config = path.join(dir, 'compose.yml');
        const settings = path.join(dir, 'app.env');
        await fs.writeFile(config, text, { mode: 0o600 });
        await fs.writeFile(settings, environment, { mode: 0o600 });
        const args = ['--project-name', urn.replace(':', '_'), '--env-file', settings, '--file', config];
        if (env?.content) args.push('--env-file', env.path);
        if (override?.content) args.push('--file', override.path);
        const model = await readEffectiveAppCompose(args, AbortSignal.timeout(650), { keepRelativePaths: true });
        return publishedPorts(model, info.port ? [info.port] : []);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    };
    const [ports, live] = await Promise.all([render(form), listeners()]);
    if (!live || !ports.length) return empty;
    const main = form.port ?? info.port;
    const inspect = async (current: Listener[]) => {
      const rows = await this.apps.getApps();
      const reserved: Listener[] = rows
        .filter((r) => r.id !== app?.id && r.openPort && r.port)
        .map((r) => ({
          port: Number(r.port),
          protocol: 'tcp',
          address: '',
          owner: { app: createAppUrn(r.appName, r.appStoreSlug), program: r.appName },
        }));
      for (const [other, claim] of claims) if (other !== urn) reserved.push(...claim.ports);
      return [...current, ...reserved];
    };
    if (wait && portConflict(urn, ports, live).holder) return { ...empty, retry: true };
    const all = await inspect(live);
    const notices: PortNotice[] = [];
    const changes: Record<string, number> = {};
    let bindings = ports;
    for (;;) {
      const { holder, dns } = portConflict(urn, bindings, all);
      if (!holder) {
        if (dns) notices.push({ dns: true });
        const field = changes.port ? 'port' : Object.keys(changes)[0];
        return { bindings, notices, changes, field, port: field ? changes[field] : undefined };
      }
      const message = await reason(holder, async (other) => (await this.files.getInstalledAppInfo(other))?.name);
      const field =
        holder.port === main && form.openPort
          ? 'port'
          : info.form_fields.find((f) => /(?:^|_)PORT$/.test(f.env_variable) && Number(form[f.env_variable] ?? f.default) === holder.port)
              ?.env_variable;
      const next = field && !Object.hasOwn(changes, field) && nextPort(holder.port, bindings, all);
      if (next && field) {
        const revised = await render({ ...form, ...changes, [field]: next });
        if (!revised.some((p) => p.port === holder.port) && revised.some((p) => p.port === next)) {
          const before = field === 'port' ? app?.port : app?.config[field];
          if (action === 'settings' && form[field] !== undefined && String(form[field]) !== String(before))
            return { error: `${message} Try port ${next}.`, notices: [], port: next };
          notices.push({ from: holder.port, to: next });
          changes[field] = next;
          bindings = revised;
          continue;
        }
      }
      const why = holder.port === 53 ? 'DNS requests need port 53.' : `${info.name} needs this port.`;
      return { error: `${message} ${why} Change the other service’s port or choose another network address.`, notices: [] };
    }
  }
}
