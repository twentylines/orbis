import { reviewPreviousInstall } from '../../docker/app-containers';
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ConflictException, Inject, Injectable } from '@nestjs/common';
import { ConfigurationService } from '@/core/config/configuration.service';
import { AsyncMutex } from '@/utils/mutex/async-mutex';
import { createAppUrn } from '@/common/helpers/app-helpers';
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
  dnsLabel,
  overlaps,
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

const selection = new AsyncMutex();
type Choice = {
  previous?: { names: string[]; revision: string };
  unknown?: boolean;
  notices: PortNotice[];
  error?: string;
  port?: number;
  field?: string;
  changes?: Record<string, number>;
};
type Plan = Choice & { bindings?: Listener[]; retry?: boolean };

async function bounded<T>(operation: Promise<T>) {
  const controller = new AbortController();
  try {
    return await Promise.race([operation, delay(2150, undefined, { signal: controller.signal })]);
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

  async preview(urn: AppUrn, input: unknown): Promise<Choice> {
    try {
      const form = appFormSchema.assert(input);
      const app = await this.apps.getAppByUrn(urn);
      const info = app ? await this.files.getInstalledAppInfo(urn) : await this.store.getAppInfoFromAppStore(urn);
      if (info) {
        const choice = await this.review(urn, info, form, app ? 'settings' : 'install', false);
        if (choice) {
          const { notices, error, port, field, changes } = choice;
          const previous = app ? undefined : await reviewPreviousInstall(this.docker, urn).catch(() => undefined);
          return { notices, error, port, field, changes, ...(previous && { previous: { names: previous.names, revision: previous.revision } }) };
        }
      }
    } catch {
      return { notices: [], unknown: true };
    }
    return { notices: [], unknown: true };
  }

  private async review(urn: AppUrn, info: AppInfo, form: AppEventFormInput, action: Action, wait: boolean, stage?: string, choosing = false) {
    const attempt = () => bounded(this.plan(urn, info, form, action, wait, stage, choosing));
    return (await attempt()) ?? (await attempt());
  }

  async choose(urn: AppUrn, info: AppInfo, form: AppEventFormInput, action: Action, id: string, stage?: string) {
    if (!process.env.ORBIS_HOST_SOCKET || form.skipEnv) return;
    let wait = action !== 'install';
    for (;;) {
      const unlock = await selection.acquire('ports');
      try {
        const choice = await this.review(urn, info, form, action, wait, stage, true);
        if (!choice?.retry) {
          if (choice?.error) throw new ConflictException(choice.error);
          if (!choice?.bindings) return;
          const previous = claims.get(id)?.notices ?? [];
          claims.set(id, { urn, ports: choice.bindings, notices: [...previous.filter((n) => 'to' in n), ...choice.notices] });
          Object.assign(form, choice.changes);
          return choice.port;
        }
      } finally {
        unlock();
      }
      await delay(2500);
      wait = false;
    }
  }

  private async plan(
    urn: AppUrn,
    info: AppInfo,
    form: AppEventFormInput,
    action: Action,
    wait: boolean,
    stage: string | undefined,
    choosing: boolean,
  ): Promise<Plan | undefined> {
    const empty = { notices: [] };
    if (!process.env.ORBIS_HOST_SOCKET || form.skipEnv) return empty;
    const app = await this.apps.getAppByUrn(urn);
    const source =
      action === 'install' && !app ? await this.store.getSourceDockerComposeYaml(urn) : await this.files.getSourceDockerComposeYaml(urn, stage);
    const compose = dynamicComposeSchemaYaml.assert(source.content);
    const custom = app?.userConfigEnabled !== false;
    const override = custom ? await this.files.getUserComposeFile(urn) : undefined;
    if (
      choosing &&
      (action === 'install' || action === 'update') &&
      form.openPort === false &&
      !override?.content &&
      compose.include === undefined &&
      !compose['x-runtipi'].overrides?.length &&
      Object.values(compose.services).every(
        (service) => !service.ports?.length && service.network_mode === undefined && service.extends === undefined && service.provider === undefined,
      )
    )
      return empty;
    const env = custom ? await this.files.getUserEnv(urn) : undefined;
    const live = await listeners();
    if (!live) return;
    const builder = await DockerComposeBuilder.forApp(
      this.docker,
      form,
      this.config.get('internalIp'),
      this.files.getAppPaths(urn).appDataDir,
      override?.content,
      live,
      env?.content,
    );
    let scoped = false;
    const render = async (values: AppEventFormInput) => {
      const text = builder.getDockerCompose(compose, values, urn, app?.subnet ?? '172.30.255.0/24', this.config.get('architecture'), info);
      const environment = await this.helpers.renderAppEnv(urn, info, values);
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-ports-'));
      try {
        const config = path.join(dir, 'compose.yml');
        const settings = path.join(dir, 'app.env');
        await fs.writeFile(config, text, { mode: 0o600 });
        await fs.writeFile(settings, environment, { mode: 0o600 });
        const args = [
          '--project-name',
          urn.replace(':', '_'),
          '--project-directory',
          stage ?? (app ? this.files.getAppPaths(urn).appInstalledDir : path.dirname(source.path)),
          '--env-file',
          settings,
          '--file',
          config,
        ];
        if (env?.content) args.push('--env-file', env.path);
        if (override?.content) args.push('--file', override.path);
        const model = await readEffectiveAppCompose(args, AbortSignal.timeout(1450), { keepRelativePaths: true });
        scoped = text.includes(dnsLabel);
        return publishedPorts(model);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    };
    const ports = await render(form);
    if (!ports.length) return empty;
    if (wait && portConflict(urn, ports, live.listeners).holder) return { ...empty, retry: true };
    const main = form.port ?? info.port;
    const rows = await this.apps.getApps();
    const reserved: Listener[] = [];
    for (const claim of claims.values()) if (claim.urn !== urn) reserved.push(...claim.ports);
    for (const row of rows) {
      if (row.id === app?.id || !row.openPort || !row.port) continue;
      const other = createAppUrn(row.appName, row.appStoreSlug);
      if (live.listeners.some((l) => l.owner?.app === other && l.port === row.port) || reserved.some((p) => p.port === row.port)) continue;
      reserved.push({ port: row.port, protocol: 'tcp', address: '', owner: { app: other, program: row.appName } });
    }
    let all = [...live.listeners, ...reserved];
    const notices: PortNotice[] = [];
    const changes: Record<string, number> = {};
    let bindings = ports;
    for (;;) {
      const { holder } = portConflict(urn, bindings, all);
      if (!holder) {
        if (scoped) notices.push({ dns: true });
        const field = changes.port ? 'port' : Object.keys(changes)[0];
        return { bindings, notices, changes, field, port: field ? changes[field] : undefined };
      }
      const message = await reason(holder, async (other) => (await this.files.getInstalledAppInfo(other))?.name);
      const field =
        holder.port === main && form.openPort
          ? 'port'
          : info.form_fields?.find((f) => /(?:^|_)PORT$/.test(f.env_variable) && Number(form[f.env_variable] ?? f.default) === holder.port)
              ?.env_variable;
      const next = field && !Object.hasOwn(changes, field) && nextPort(holder.port, bindings, all);
      if (next && field) {
        const revised = await render({ ...form, ...changes, [field]: next });
        const moved = bindings
          .filter((p) => overlaps(p, holder))
          .every((old) =>
            revised.some(
              (p) =>
                p.port === next && p.protocol === old.protocol && p.service === old.service && p.target === old.target && p.address === old.address,
            ),
          );
        if (moved && !revised.some((p) => overlaps(p, holder))) {
          const latest = await listeners();
          if (!latest) return;
          all = [...latest.listeners, ...reserved];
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
