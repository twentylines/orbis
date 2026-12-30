import { PortBusy, listeners, portConflict, publishedPorts, reason as portReason, own, overlaps } from './published-ports';
import { isMissing } from '@/common/read-private-file';
import { isRecord, IMAGE_ID, sha256Hex, canonicalJson, UUID_V4 } from '@/common/values';
import { readOrdinaryUpdateResult } from '../app-lifecycle/update-result';
import { readPullProgress } from './pull-progress';
import { activeAppServices } from './app-compose-profiles';
import { readComposeServiceHashes } from './app-compose-hashes';
import { APP_GENERATED_COMPOSE_FILENAME } from '@/common/constants';
import { supportsPublicCertificate } from './builders/traefik-labels.builder';
import { appComposeEnvironment } from './app-compose-environment';
import { failureLog, failureReason, hideSecrets } from '../tasks/task-failure';
import { hasHelpers, helpersSettled } from './finished-containers';
import { settles } from './restart-loops';
import { followOrbisLogs, readFailedContainers, readOrbisLogs, redactLogStream } from './container-logs';
import { spawn, type SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';
import dotenv from 'dotenv';
import isFQDN from 'validator/lib/isFQDN.js';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { Injectable, InternalServerErrorException, ServiceUnavailableException } from '@nestjs/common';
import type { AppUrn } from '@runtipi/common/types';
import type Dockerode from 'dockerode';
import { parse } from 'yaml';
import {
  type PulledUpdateImages,
  STAGED_UPDATE_DEFAULT_PLATFORM,
  readStagedAppUpdate,
  requireAppImagePinUpdate,
  requireStagedAppUpdateActivation,
  appImagePinSourceSha256,
  readAppImagePins,
  removeAppImagePins,
  discardAppImagePinUpdate,
  discardStagedUpdate,
  withStagedUpdateOverrides,
  writeAppImagePins,
  appUpdateStorage,
} from './app-image-pins';
import { backupMaintenanceLeaseHeld, resetOperationActive } from '@/common/backup-maintenance';
import { AppUpdateStage, type AppUpdateStageInput } from './app-update-stage';
import { migrationEngineRequest } from './app-migration-engine';
import { prepareFrozenUpdateInvocation, readEffectiveAppCompose } from './app-volume-invocation';
import { AppFilesManager } from '../apps/app-files-manager';
import { AppsService } from '../apps/apps.service';

type AppComposeOptions = { requiredImages?: Record<string, string>; imagePins?: 'explicit-update'; imagePinUpdate?: string; signal?: AbortSignal };

const digestReference = /^[^@\s]+@sha256:[a-f0-9]{64}$/;
const updateImageError = () => new Error('Every staged app service requires a pullable image with a verifiable immutable identity.');

function updateAuthorityHash(value: unknown) {
  const bytes = canonicalJson(value);
  if (Buffer.byteLength(bytes) > 4 * 1024 * 1024) throw updateImageError();
  return sha256Hex(bytes);
}

const readEnvironment = async (file?: string) => (file ? dotenv.parse(await appUpdateStorage.readOwned(file, 1024 * 1024)) : {});

function umbrelRedactor(app: Record<string, string>, user: string | null | undefined) {
  const overrides = dotenv.parse(user ?? '');
  return (text: string) => hideSecrets(text, app, overrides);
}

/** The app's active services under its explicit app and user profiles. */
async function readActiveServices(effective: Record<string, unknown>, appEnv: string, userEnv?: string) {
  const app = await readEnvironment(appEnv);
  const user = await readEnvironment(userEnv);
  const profiles = (user.COMPOSE_PROFILES ?? app.COMPOSE_PROFILES ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return activeAppServices(effective, profiles);
}

function matchesPlatform(image: { Os: unknown; Architecture: unknown; Variant?: unknown }, platform: string) {
  if (!platform) return true;
  const [os, architecture, variant] = platform.split('/');
  const defaultVariant = architecture === 'arm64' ? 'v8' : architecture === 'amd64' ? 'v1' : '';
  return image.Os === os && image.Architecture === architecture && (!variant || (image.Variant || defaultVariant) === variant);
}

const frozenArgs = (args: string[], ...commands: string[]) => ['--env-file', '/dev/null', '--profile', '*', ...args, ...commands];

function activationArgs(args: string[], imageIds: Record<string, string>, helpers: boolean, freshServices?: { active: unknown }) {
  const active = freshServices?.active ?? [];
  if (
    !Array.isArray(active) ||
    (freshServices && !active.length) ||
    active.some((name) => typeof name !== 'string' || !Object.hasOwn(imageIds, name))
  )
    throw updateImageError();
  return frozenArgs(
    args,
    'up',
    '--detach',
    '--wait',
    '--wait-timeout',
    // It also limits how long others wait for a helper, for example one that sets up a database.
    helpers ? '600' : '120',
    ...(freshServices ? ['--no-recreate'] : ['--force-recreate', '--remove-orphans']),
    '--no-build',
    '--pull',
    'never',
    ...active,
  );
}

function ruleHosts(rule: string) {
  const hosts: string[] = [];
  for (const clause of rule.matchAll(/\bHost\(([^)]*)\)/g)) {
    for (const [, host] of (clause[1] ?? '').matchAll(/[`"]([^`"]+)[`"]/g)) {
      if (host) hosts.push(host);
    }
  }
  return hosts;
}

function repairHopelessTls(effective: unknown, appUrn: AppUrn, legacy = false) {
  if (!isRecord(effective) || !isRecord(effective.services)) return false;
  let changed = false;
  for (const service of Object.values(effective.services)) {
    if (!isRecord(service) || !isRecord(service.labels)) continue;
    const labels = service.labels;
    if (labels['runtipi.appurn'] !== appUrn || labels['runtipi.managed'] !== 'true') continue;
    for (const [key, value] of Object.entries(labels)) {
      if (!key.startsWith('traefik.http.routers.') || !key.endsWith('.tls.certresolver') || value !== 'myresolver') continue;
      const prefix = key.slice(0, -'tls.certresolver'.length);
      const rule = labels[`${prefix}rule`];
      if (typeof rule !== 'string') continue;
      if (legacy) {
        const host = /^Host\(`([^`]+)`\)$/.exec(rule)?.[1];
        if (!host || prefix !== `traefik.http.routers.${appUrn.split(':')[0]}.`) continue;
        if (isFQDN(host) && !/^(?:example\.(?:com|org|net))$|\.(?:lan|local|invalid|test|localhost|home\.arpa)$/i.test(host)) continue;
      } else {
        const hosts = ruleHosts(rule);
        const names = hosts.filter(supportsPublicCertificate);
        if (hosts.length === names.length || Object.keys(labels).some((label) => label.startsWith(`${prefix}tls.domains[`))) continue;
        if (names.length) {
          for (const [index, name] of [...new Set(names)].entries()) labels[`${prefix}tls.domains[${index}].main`] = name;
          changed = true;
          continue;
        }
      }
      delete labels[key];
      labels[`${prefix}tls`] = 'true';
      changed = true;
    }
  }
  return changed;
}

function capturePullConfiguration(effective: unknown, project: string, appUrn: AppUrn, transactionId: string, savedImages?: Record<string, string>) {
  if (!isRecord(effective) || effective.name !== project || !isRecord(effective.services) || effective.include !== undefined)
    throw updateImageError();
  const { [STAGED_UPDATE_DEFAULT_PLATFORM]: defaultPlatform = '', services, ...configuration } = effective;
  const entries = Object.entries(services);
  if (entries.length === 0 || entries.length > 256) throw updateImageError();
  if (savedImages && Object.keys(savedImages).sort().join('\0') !== Object.keys(services).sort().join('\0')) throw updateImageError();
  const requests = new Map<string, string>();
  const servicesToPull = entries.map(([name, service]) => {
    if (
      !isRecord(service) ||
      typeof service.image !== 'string' ||
      (savedImages ? !IMAGE_ID.test(savedImages[name] ?? '') : !digestReference.test(service.image)) ||
      service.build !== undefined ||
      service.provider !== undefined ||
      service.env_file !== undefined ||
      service.label_file !== undefined ||
      service.extends !== undefined ||
      (Array.isArray(service.volumes) && service.volumes.some((volume) => isRecord(volume) && volume.type === 'image'))
    )
      throw updateImageError();
    if (!isRecord(service.labels) || service.labels['runtipi.managed'] !== 'true' || service.labels['runtipi.appurn'] !== appUrn)
      throw new Error('The staged Compose services do not have the required app ownership labels.');
    const platform = service.platform || defaultPlatform;
    if (typeof platform !== 'string' || (platform && !/^[a-z0-9_-]+\/[a-z0-9_-]+(?:\/[a-z0-9_.-]+)?$/.test(platform))) throw updateImageError();
    const requested = requests.get(service.image);
    // Compose pulls each distinct image reference once, regardless of platform.
    if (!savedImages && requested !== undefined && requested !== platform) throw updateImageError();
    if (!savedImages) requests.set(service.image, platform);
    return [
      name,
      {
        ...service,
        labels: { ...service.labels, 'io.orbis.app-update.stage': transactionId },
        image: savedImages?.[name] ?? service.image,
        ...(platform ? { platform } : {}),
      },
    ] as const;
  });
  return { configuration, servicesToPull, requests };
}

async function inspectPulledImages(docker: Pick<Dockerode, 'getImage'>, requests: Map<string, string>, signal?: AbortSignal) {
  const abortSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000);
  return new Map(
    await Promise.all(
      Array.from(requests, async ([reference, platform]) => {
        const [os, architecture, variant] = platform.split('/');
        const options: Dockerode.ImageInspectOptions & { abortSignal: AbortSignal; platform?: string } = { abortSignal };
        if (platform) options.platform = JSON.stringify({ os, architecture, ...(variant ? { variant } : {}) });
        const image = await docker
          .getImage(reference)
          .inspect(options)
          .catch(() => {
            throw updateImageError();
          });
        if (!image || !IMAGE_ID.test(image.Id) || !matchesPlatform(image, platform)) throw updateImageError();
        return [reference, image.Id] as const;
      }),
    ),
  );
}

async function readTargetCompose(
  project: string,
  view: { target: string; targetEnv: string; targetCompose: string; compose?: string; env?: string; platform: string },
  options: { fresh?: true; resolveImageDigests?: true; signal?: AbortSignal },
) {
  const args = ['--project-name', project, '--project-directory', view.target, '--env-file', view.targetEnv, '--file', view.targetCompose];
  if (view.env) args.push('--env-file', view.env);
  if (view.compose) args.push('--file', view.compose);
  args.push('--file', view.platform);
  const effective = await readEffectiveAppCompose(args, options.signal, {
    keepRelativePaths: true,
    ...(options.resolveImageDigests ? { resolveImageDigests: true as const } : {}),
    ...(options.fresh ? { localSocket: true as const } : {}),
  });
  if (options.fresh) {
    if (!isRecord(effective)) throw updateImageError();
    effective['x-orbis-fresh-active-services'] = await readActiveServices(effective, view.targetEnv, view.env);
  }
  return effective;
}

const CANNOT_START = 'The app could not be started.';

/** Compose reports its progress in the same place as its errors. */
function composeFailure(output: string) {
  const reason = dockerRefusal(output);
  if (reason) return reason;
  const lines = output
    .split('\n')
    .filter((line) => !/^\s*(?:(?:Container|Network|Volume|Image)\s+\S+\s+\w+\s*$|time="[^"]*" level=(?:warning|info))/.test(line));
  return (lines.some((line) => line.trim()) ? lines.join('\n') : output).trim();
}

function refusedBinding(output: string) {
  for (const line of output.split('\n').reverse()) {
    if (!/(?:address already in use|port is already allocated)/.test(line)) continue;
    const match = /(?:listen (tcp|udp)[46]? |Bind for |host port (?:for )?)(\[[^\]]*\]|[\d.]+):(\d+)(?:\/(tcp|udp))?/.exec(line);
    if (match?.[2])
      return {
        port: Number(match[3]),
        protocol: match[1] ?? match[4],
        address: match[2].replace(/^\[|\]$/g, ''),
        detail: line.trim(),
      };
  }
}

export function portInUse(reason: string) {
  const port = refusedBinding(reason)?.port;
  return port ? `Port ${port} is already in use.` : undefined;
}

function dockerRefusal(output: string) {
  const reason = [...output.matchAll(/Error response from daemon: ([^\r\n]+)/g)].at(-1)?.[1]?.trim();
  return portInUse(reason ?? output) ?? reason;
}

@Injectable()
export class DockerService {
  private readonly failureLogs = new Map<AppUrn, string>();

  constructor(
    private readonly logger: LoggerService,
    private readonly config: ConfigurationService,
    private readonly appFilesManager: AppFilesManager,
    private readonly appsService: AppsService,
  ) {}

  private imagePinDirectory() {
    return path.join(this.config.get('directories').dataDir, 'state', 'time-machine', 'image-pins');
  }

  private freezeInvocation(input: Omit<Parameters<typeof prepareFrozenUpdateInvocation>[0], 'directory'>) {
    return prepareFrozenUpdateInvocation({ ...input, directory: this.invocationDirectory() });
  }

  private invocationDirectory() {
    return path.join(this.config.get('directories').dataDir, 'state', 'app-volume-invocations');
  }

  public async getAppImagePinSource(appUrn: AppUrn, transactionId?: string) {
    await requireAppImagePinUpdate(this.imagePinDirectory(), appUrn, transactionId);
    return this.imagePinSource(appUrn);
  }

  private async imagePinSource(appUrn: AppUrn) {
    const app = await this.appsService.getInstalledApp(appUrn);
    const source = await this.appFilesManager.getSourceDockerComposeYaml(appUrn);
    const user = await this.appFilesManager.getUserComposeFile(appUrn);
    return {
      appUrn,
      project: appUrn.replace(':', '_'),
      sourceSha256: appImagePinSourceSha256(source.content, (app?.userConfigEnabled ?? true) ? user.content : null),
    };
  }

  private async requirePinnedServices(appUrn: AppUrn, services: Record<string, string>) {
    const generated = await this.appFilesManager.getGeneratedDockerComposeYaml(appUrn);
    const user = await this.appFilesManager.getUserComposeFile(appUrn);
    const app = await this.appsService.getInstalledApp(appUrn);
    const expected = new Set<string>();
    for (const content of [generated.content, (app?.userConfigEnabled ?? true) ? user.content : null]) {
      if (!content) continue;
      if (Buffer.byteLength(content) > 2 * 1024 * 1024) throw new Error('Retained app Compose exceeds its size limit.');
      const document = parse(content);
      if (
        !document ||
        typeof document !== 'object' ||
        document.include !== undefined ||
        (document.services !== undefined && (document.services === null || typeof document.services !== 'object' || Array.isArray(document.services)))
      )
        throw new Error('Retained app services could not be verified.');
      for (const name of Object.keys(document.services ?? {})) expected.add(name);
    }
    if (!expected.size || [...expected].sort().join('\0') !== Object.keys(services).sort().join('\0'))
      throw new Error('Retained images do not cover this app configuration.');
  }

  public async readAppImagePins(appUrn: AppUrn, transactionId?: string) {
    await requireAppImagePinUpdate(this.imagePinDirectory(), appUrn, transactionId);
    const stored = await readAppImagePins(this.imagePinDirectory(), { appUrn, project: appUrn.replace(':', '_') });
    if (!stored) return null;
    const source = await this.getAppImagePinSource(appUrn, transactionId);
    if (stored.pins.sourceSha256 !== source.sourceSha256) {
      if (transactionId) throw new Error('App configuration differs from its retained image pins.');
      // The user edited the Compose file or its override. What was kept for the old one must not stop the app from being used.
      this.logger.info(`The configuration of ${appUrn} was edited, so it uses the images named there.`);
      await removeAppImagePins(this.imagePinDirectory(), appUrn);
      return null;
    }
    await this.requirePinnedServices(appUrn, stored.pins.services);
    return stored;
  }

  /** Runs the app on exactly these images, whatever their names mean by now. */
  public async pinAppImages(appUrn: AppUrn, services: Record<string, string>) {
    await this.requirePinnedServices(appUrn, services);
    const source = await this.imagePinSource(appUrn);
    await writeAppImagePins(this.imagePinDirectory(), source, { version: 1, pointId: randomUUID(), sourceSha256: source.sourceSha256, services });
  }

  public readAppImageUpdateGuard(appUrn: AppUrn) {
    return appUpdateStorage.updateGuard(this.imagePinDirectory(), appUrn);
  }

  public requireAppImagePinUpdate(appUrn: AppUrn, transactionId?: string) {
    return requireAppImagePinUpdate(this.imagePinDirectory(), appUrn, transactionId);
  }

  public discardResetAppUpdate(appUrn: AppUrn) {
    if (!resetOperationActive() || !backupMaintenanceLeaseHeld()) throw new Error('Reset maintenance is not active.');
    const { appInstalledDir, appDataDir } = this.appFilesManager.getAppPaths(appUrn);
    return discardAppImagePinUpdate(this.imagePinDirectory(), appUrn, appInstalledDir, path.join(appDataDir, 'app.env'));
  }

  /** Only once no worker can continue it, and its files are in place or the app itself is removed. */
  public discardFailedAppUpdate(appUrn: AppUrn, requestId?: string) {
    const { directory, metadata } = this.stagedAppUpdate(appUrn);
    return discardStagedUpdate(directory, appUrn, metadata, requestId);
  }

  /** Retire only this deployment's active pins after a successful, guarded uninstall. Backup inventories are separate. */
  public async prepareAppUninstallCleanup(appUrn: AppUrn, preserveData = false) {
    const directory = this.imagePinDirectory();
    await this.requireAppImagePinUpdate(appUrn);
    const source = { appUrn, project: appUrn.replace(':', '_') };
    const retained = await readAppImagePins(directory, source).catch(() => null);
    const { appInstalledDir, appDataDir } = this.appFilesManager.getAppPaths(appUrn);
    return async () => {
      await this.requireAppImagePinUpdate(appUrn);
      for (const target of preserveData ? [appInstalledDir] : [appInstalledDir, appDataDir]) {
        try {
          await fs.lstat(target);
        } catch (error) {
          if (isMissing(error)) continue;
          throw error;
        }
        throw new Error('App files remain after uninstall. Retained images were preserved.');
      }
      const current = await readAppImagePins(directory, source).catch(() => null);
      // Preparing Compose already removes the record of an app whose configuration was edited.
      if (current && JSON.stringify(current.pins) !== JSON.stringify(retained?.pins ?? null))
        throw new Error('App image records changed during uninstall. Retained images were preserved.');
      await removeAppImagePins(directory, appUrn);
    };
  }

  public async beginStagedAppUpdate(appUrn: AppUrn, requestId: string, freshPreparation?: AppUpdateStageInput['freshPreparation']) {
    await this.readAppImagePins(appUrn);
    return AppUpdateStage.create({ ...this.stagedAppUpdate(appUrn, requestId), ...(freshPreparation ? { freshPreparation } : {}) });
  }

  public reopenStagedAppUpdate(appUrn: AppUrn, requestId: string, stageId?: string) {
    return AppUpdateStage.open({ ...this.stagedAppUpdate(appUrn, requestId), stageId });
  }

  public stagedAppUpdate(appUrn: AppUrn, requestId = '') {
    const { appInstalledDir, appDataDir } = this.appFilesManager.getAppPaths(appUrn);
    return { directory: this.imagePinDirectory(), appUrn, metadata: appInstalledDir, env: path.join(appDataDir, 'app.env'), requestId };
  }

  private async readUpdateOverrides(appUrn: AppUrn) {
    const app = await this.appsService.getInstalledApp(appUrn);
    if (!app) throw new Error('The app configuration could not be read for update.');
    const enabled = app.userConfigEnabled ?? true;
    const [compose, env] = await Promise.all([this.appFilesManager.getUserComposeFile(appUrn), this.appFilesManager.getUserEnv(appUrn)]);
    return { id: app.id, enabled, compose: enabled ? compose.content : null, env: enabled ? env.content : null, volumes: null };
  }

  public async prepareExistingBaselineConfiguration(appUrn: AppUrn, stage: AppUpdateStage, markers: Record<string, string>) {
    const source = await stage.readOriginalBaseline();
    const original = await this.readUpdateOverrides(appUrn);
    const authoritySha256 = updateAuthorityHash(original);
    const project = appUrn.replace(':', '_');
    return stage.withOverrides(original, async (view) => {
      const args = [
        '--profile',
        '*',
        '--project-name',
        project,
        '--project-directory',
        source.projectDirectory,
        '--env-file',
        source.env,
        '--file',
        path.join(source.metadata, APP_GENERATED_COMPOSE_FILENAME),
      ];
      if (view.env) args.push('--env-file', view.env);
      if (view.compose) args.push('--file', view.compose);
      if (source.imagePins) args.push('--file', source.imagePins);
      const effective = await readEffectiveAppCompose(args, undefined, { localSocket: true });
      if (!isRecord(effective) || !isRecord(effective.services) || effective.name !== project) throw updateImageError();
      for (const [name, marker] of Object.entries(markers)) {
        const selected = effective.services[name];
        if (!isRecord(selected) || !UUID_V4.test(marker)) throw updateImageError();
        if (selected.labels !== undefined && !isRecord(selected.labels)) throw updateImageError();
        selected.labels = { ...(isRecord(selected.labels) ? selected.labels : {}), 'io.orbis.app-update.stage': marker };
      }
      const activeServices = await readActiveServices(effective, source.env, view.env);
      const frozen = await this.freezeInvocation({
        effective,
        project,
        projectDirectory: source.projectDirectory,
      });
      try {
        const serviceHashes = await readComposeServiceHashes(frozenArgs(frozen.args), frozen.fd);
        if (updateAuthorityHash(await this.readUpdateOverrides(appUrn)) !== authoritySha256) throw updateImageError();
        return { authoritySha256, configurationSha256: frozen.sha256, activeServices, serviceHashes };
      } finally {
        await frozen.release();
      }
    });
  }

  public async verifyExistingBaselineInputs(appUrn: AppUrn, authoritySha256: string) {
    if (updateAuthorityHash(await this.readUpdateOverrides(appUrn)) !== authoritySha256) throw updateImageError();
  }

  public async verifyFreshInstallInputs(appUrn: AppUrn, stage: AppUpdateStage) {
    const state = await stage.verifyFreshInstall();
    if (state.appUrn !== appUrn || updateAuthorityHash(await this.readUpdateOverrides(appUrn)) !== state.context?.authoritySha256)
      throw updateImageError();
  }

  public async prepareStagedAppUpdate(
    appUrn: AppUrn,
    transactionId: string,
    docker: Pick<Dockerode, 'getImage'>,
    options?: { freshInstall?: true; stage?: AppUpdateStage; signal?: AbortSignal },
  ) {
    options?.signal?.throwIfAborted();
    const pinDirectory = this.imagePinDirectory();
    const staged = await readStagedAppUpdate(pinDirectory, appUrn, transactionId);
    const project = appUrn.replace(':', '_');
    const original = await this.readUpdateOverrides(appUrn);
    const inputsSha256 = updateAuthorityHash(original);
    const originalText = JSON.stringify(original);
    const isCurrent = async () => JSON.stringify(await this.readUpdateOverrides(appUrn)) === originalText;
    const state = await options?.stage?.read();
    if (options?.stage && (options.stage.id !== transactionId || state?.appUrn !== appUrn)) throw updateImageError();
    const saved = state?.freshPreparation?.pullPlan;
    if (saved && (!options?.freshInstall || saved.authoritySha256 !== inputsSha256)) throw updateImageError();
    const effective = saved
      ? structuredClone(saved.configuration)
      : await withStagedUpdateOverrides(pinDirectory, appUrn, transactionId, original, async (override) => {
          const paths = { ...override, target: staged.target, targetEnv: staged.env, targetCompose: staged.compose };
          return readTargetCompose(project, paths, { fresh: options?.freshInstall, resolveImageDigests: true, signal: options?.signal });
        });
    const redact = isRecord(effective) && effective['x-orbis-umbrel'] ? umbrelRedactor(await readEnvironment(staged.env), original.env) : undefined;
    if (!saved) repairHopelessTls(effective, appUrn);
    await this.checkPorts(appUrn, effective);
    const { configuration, servicesToPull, requests } = capturePullConfiguration(effective, project, appUrn, transactionId);
    const invocation = (services: Record<string, unknown>, projectDirectory: string) =>
      this.freezeInvocation({ effective: { ...configuration, services }, project, projectDirectory });
    const pull = await invocation(Object.fromEntries(servicesToPull), staged.target);
    const installed = this.appFilesManager.getAppPaths(appUrn).appInstalledDir;
    let pullingStarted = false;
    let prepared: { plan: Awaited<ReturnType<typeof invocation>>; binding: PulledUpdateImages; effective: Record<string, unknown> } | undefined;
    let freshCreateIssued = false;
    return {
      inputsSha256,
      hasVolumes: servicesToPull.some(([, service]) => {
        const mounts = Reflect.get(service, 'volumes');
        return mounts !== undefined && (!Array.isArray(mounts) || mounts.some((mount) => mount?.type === 'volume' || !mount?.type));
      }),
      release: async () => {
        await Promise.allSettled([pull.release(), prepared?.plan.release()]);
      },
      isCurrent,
      freshPullConfiguration: async () => {
        if (!options?.freshInstall || !(await isCurrent())) throw updateImageError();
        return structuredClone({ ...configuration, services: Object.fromEntries(servicesToPull) });
      },
      pull: async (report?: (percent: number) => void) => {
        options?.signal?.throwIfAborted();
        if (pullingStarted) throw updateImageError();
        pullingStarted = true;
        try {
          await readStagedAppUpdate(pinDirectory, appUrn, transactionId);
          await this.runCompose(frozenArgs(pull.args, 'pull', '--policy', 'always'), {
            fd: pull.fd,
            privateOperation: 'pull',
            redact,
            pullEnvironment: { file: staged.env, user: original.env },
            localSocket: options?.freshInstall,
            signal: options?.signal,
            hear: report && readPullProgress(report),
          });
          await this.checkPorts(appUrn, effective);
          const ids = await inspectPulledImages(docker, requests, options?.signal);
          options?.signal?.throwIfAborted();
          const servicesToActivate = servicesToPull.map(([name, service]) => {
            const image = ids.get(service.image);
            if (!image) throw updateImageError();
            return [name, { ...service, image }] as const;
          });
          const plan = await invocation(Object.fromEntries(servicesToActivate), installed);
          const binding = {
            activationSha256: plan.sha256,
            imageIds: Object.fromEntries(servicesToActivate.map(([name, value]) => [name, value.image])),
          };
          prepared = { plan, binding, effective: { ...configuration, services: Object.fromEntries(servicesToActivate) } };
          return binding;
        } finally {
          await pull.release().catch(() => undefined);
        }
      },
      freshConfiguration: async () => {
        if (!prepared || !options?.freshInstall || original.volumes || !(await isCurrent())) throw updateImageError();
        if (sha256Hex(JSON.stringify(prepared.effective)) !== prepared.binding.activationSha256) throw updateImageError();
        return structuredClone(prepared.effective);
      },
      createFresh: async (stage: AppUpdateStage) => {
        if (
          !prepared ||
          !options?.freshInstall ||
          freshCreateIssued ||
          original.volumes ||
          !(stage instanceof AppUpdateStage) ||
          stage.id !== transactionId ||
          !(await isCurrent())
        )
          throw updateImageError();
        const state = await stage.read();
        if (
          state.phase !== 'prepared' ||
          state.context?.purpose !== 'fresh-install' ||
          state.freshInstall?.phase !== 'allocating' ||
          state.freshInstall.createAttempted
        )
          throw updateImageError();
        await stage.readTarget();
        await stage.freshCreationAttempted();
        freshCreateIssued = true;
        const { plan } = prepared;
        await this.starting(appUrn, () =>
          this.runCompose(frozenArgs(plan.args, 'create', '--no-build', '--pull', 'never'), {
            fd: plan.fd,
            privateOperation: 'activate',
            redact,
            localSocket: options?.freshInstall,
          }),
        );
      },
      activate: async () => {
        if (!prepared) throw updateImageError();
        await requireStagedAppUpdateActivation(pinDirectory, appUrn, transactionId, prepared.binding);
        const { plan, binding } = prepared;
        await this.activatePlan(appUrn, prepared.effective, binding.imageIds, plan, freshCreateIssued, options?.freshInstall, redact);
      },
    };
  }

  /** Only explicit staged app/user values enter migration interpolation; the core process environment is never copied. */
  public async readAppUpdateMigrationInputs(appUrn: AppUrn, stage: AppUpdateStage, pendingIds: readonly string[]) {
    const state = await stage.read();
    const original = await this.readUpdateOverrides(appUrn);
    if (state.appUrn !== appUrn || !state.context || state.context.authoritySha256 !== updateAuthorityHash(original)) throw updateImageError();
    const selected = await stage.withOverrides(original, async (view) => {
      const environment = {
        ...(await readEnvironment(view.targetEnv)),
        ...(await readEnvironment(view.env)),
      };
      const sources = await this.appFilesManager.getAppMigrations(appUrn, view.target, pendingIds);
      return { environment, sources };
    });
    if (state.context.authoritySha256 !== updateAuthorityHash(await this.readUpdateOverrides(appUrn))) throw updateImageError();
    return selected;
  }

  public async prepareResumedAppUpdate(appUrn: AppUrn, stage: AppUpdateStage, docker: Pick<Dockerode, 'modem'>, options?: { freshInstall: true }) {
    const state = await stage.read();
    if (
      state.appUrn !== appUrn ||
      !state.pulledImages ||
      !state.context ||
      (state.context.purpose === 'fresh-install') !== (options?.freshInstall === true) ||
      !['target-ready', 'switching', 'prepared', 'activation-attempted'].includes(state.phase)
    )
      throw updateImageError();
    const original = await this.readUpdateOverrides(appUrn);
    if (updateAuthorityHash(original) !== state.context.authoritySha256) throw updateImageError();
    const project = appUrn.replace(':', '_');
    // Saved per-service IDs replace refs below. A retry never resolves a newer registry tag.
    const { effective, redact } = await stage.withOverrides(original, async (view) => {
      const effective = await readTargetCompose(project, view, { fresh: options?.freshInstall });
      const redact =
        isRecord(effective) && effective['x-orbis-umbrel'] ? umbrelRedactor(await readEnvironment(view.targetEnv), original.env) : undefined;
      return { effective, redact };
    });
    const { configuration, servicesToPull } = capturePullConfiguration(effective, project, appUrn, state.id, state.pulledImages.imageIds);
    const signal = AbortSignal.timeout(30_000);
    for (const [, service] of servicesToPull) {
      const inspected = await migrationEngineRequest(docker, `/images/${service.image}/json`, 'GET', {}, signal);
      if (
        !isRecord(inspected) ||
        Buffer.byteLength(JSON.stringify(inspected)) > 2 * 1024 * 1024 ||
        inspected.Id !== service.image ||
        typeof inspected.Os !== 'string' ||
        typeof inspected.Architecture !== 'string' ||
        !matchesPlatform(
          { Os: inspected.Os, Architecture: inspected.Architecture, Variant: inspected.Variant },
          typeof service.platform === 'string' ? service.platform : '',
        )
      )
        throw updateImageError();
    }
    const installed = this.appFilesManager.getAppPaths(appUrn).appInstalledDir;
    const freeze = (effective: Record<string, unknown>) => this.freezeInvocation({ effective, project, projectDirectory: installed });
    let frozen: Record<string, unknown> = { ...configuration, services: Object.fromEntries(servicesToPull) };
    let invocation = await freeze(frozen);
    // 261226e repaired only the main migrated router. A saved plan must match its exact original digest.
    for (const legacy of appUrn.endsWith(':migrated') ? [false, true] : [false]) {
      if (invocation.sha256 === state.pulledImages.activationSha256) break;
      const candidate = structuredClone(effective);
      if (!repairHopelessTls(candidate, appUrn, legacy)) continue;
      await invocation.release();
      const repaired = capturePullConfiguration(candidate, project, appUrn, state.id, state.pulledImages.imageIds);
      frozen = { ...configuration, services: Object.fromEntries(repaired.servicesToPull) };
      invocation = await freeze(frozen);
    }
    if (invocation.sha256 !== state.pulledImages.activationSha256) {
      await invocation.release();
      throw updateImageError();
    }
    const isCurrent = async () => updateAuthorityHash(await this.readUpdateOverrides(appUrn)) === state.context?.authoritySha256;
    let activationIssued = false;
    let createIssued = false;
    return {
      inputsSha256: state.context.authoritySha256,
      binding: structuredClone(state.pulledImages),
      isCurrent,
      release: invocation.release,
      freshConfiguration: async () => {
        if (!options?.freshInstall || !(await isCurrent())) throw updateImageError();
        return structuredClone(frozen);
      },
      createFresh: async (selected: AppUpdateStage) => {
        if (!options?.freshInstall || createIssued || selected !== stage || !(await isCurrent())) throw updateImageError();
        const current = await stage.verifyFreshInstall();
        if (
          current.phase !== 'prepared' ||
          current.freshInstall?.phase !== 'allocating' ||
          current.freshInstall.createAttempted ||
          (current.freshInstall.seed !== undefined && current.freshInstall.seed !== 'ready')
        )
          throw updateImageError();
        await stage.freshCreationAttempted();
        createIssued = true;
        await this.starting(appUrn, () =>
          this.runCompose(frozenArgs(invocation.args, 'create', '--no-build', '--pull', 'never'), {
            fd: invocation.fd,
            privateOperation: 'activate',
            redact,
            localSocket: true,
          }),
        );
      },
      activate: async () => {
        if (activationIssued) throw updateImageError();
        activationIssued = true;
        if (!(await isCurrent())) throw updateImageError();
        await requireStagedAppUpdateActivation(this.imagePinDirectory(), appUrn, state.id, state.pulledImages as PulledUpdateImages);
        await this.activatePlan(
          appUrn,
          frozen,
          state.pulledImages?.imageIds ?? {},
          invocation,
          options?.freshInstall === true,
          options?.freshInstall,
          redact,
        );
      },
    };
  }

  /** Only exposes a retained completion intent after positive absence of the active app barrier. SQL still has to confirm it. */
  public async readCompletedOrdinaryAppUpdate(appUrn: AppUrn, requestId: string) {
    if (await this.readAppImageUpdateGuard(appUrn)) return;
    return readOrdinaryUpdateResult(this.imagePinDirectory(), appUrn, requestId);
  }

  public getBaseComposeArgsApp = async (appUrn: AppUrn, options?: AppComposeOptions) => {
    let isCustomConfig = false;

    const appEnv = await this.appFilesManager.getAppEnv(appUrn);
    const args: string[] = ['--env-file', appEnv.path];

    const { app, info } = await this.appsService.getApp(appUrn);
    const userConfigEnabled = app?.userConfigEnabled ?? true;

    const userEnvFile = await this.appFilesManager.getUserEnv(appUrn);
    if (userEnvFile.content && userConfigEnabled) {
      isCustomConfig = true;
      args.push('--env-file', userEnvFile.path);
    }

    args.push('--project-name', appUrn.replace(':', '_'));

    const composeFile = await this.appFilesManager.getGeneratedDockerComposeYaml(appUrn);
    args.push('-f', composeFile.path);

    const userComposeFile = await this.appFilesManager.getUserComposeFile(appUrn);
    if (userComposeFile.content && userConfigEnabled) {
      isCustomConfig = true;
      args.push('--file', userComposeFile.path);
    }

    const guard = await requireAppImagePinUpdate(this.imagePinDirectory(), appUrn, options?.imagePinUpdate);
    if (options?.imagePins === 'explicit-update' && !guard) throw new Error('Explicit image replacement needs a retained app update transaction.');
    const retained = options?.imagePins === 'explicit-update' ? null : await this.readAppImagePins(appUrn, options?.imagePinUpdate);
    if (options?.requiredImages && (!retained || canonicalJson(retained.pins.services) !== canonicalJson(options.requiredImages)))
      throw new Error('The images from before the update could not be verified.');
    if (retained) args.push('--file', retained.path);
    const checkTls =
      appUrn.endsWith(':migrated') ||
      /\.tls\.certresolver/i.test(composeFile.content ?? '') ||
      (userConfigEnabled && /\.tls\.certresolver/i.test(userComposeFile.content ?? ''));
    const redact = info?.catalog_format === 'umbrel' ? umbrelRedactor(dotenv.parse(appEnv.content), userEnvFile.content) : undefined;
    return { args, isCustomConfig, checkTls, redact, retainedImages: Boolean(retained), projectDirectory: path.dirname(composeFile.path) };
  };

  private async checkPorts(appUrn: AppUrn, effective: unknown) {
    if (!process.env.ORBIS_HOST_SOCKET) return;
    const ports = publishedPorts(effective);
    if (!ports.length) return;
    const live = (await listeners()) ?? (await listeners());
    if (!live) return;
    const { holder } = portConflict(appUrn, ports, live.listeners);
    if (holder) throw new PortBusy(await portReason(holder, async (urn) => (await this.appFilesManager.getInstalledAppInfo(urn))?.name));
  }

  private activatePlan(
    appUrn: AppUrn,
    effective: Record<string, unknown>,
    imageIds: Record<string, string>,
    plan: { args: string[]; fd: number },
    fresh: boolean,
    localSocket?: true,
    redact?: (text: string) => string,
  ) {
    const helpers = hasHelpers(effective);
    const active = fresh ? effective['x-orbis-fresh-active-services'] : undefined;
    const activation = activationArgs(plan.args, imageIds, helpers, fresh ? { active } : undefined);
    return this.starting(appUrn, async () => {
      await this.checkPorts(appUrn, effective);
      if (effective['x-orbis-umbrel']) await this.appFilesManager.prepareSharedFolders(appUrn);
      const run = (args: string[]) =>
        this.runCompose(args, { fd: plan.fd, privateOperation: 'activate', localSocket, redact }).then(
          () => undefined,
          (error: Error) => error,
        );
      let failure = await run(activation);
      if (helpers && (await helpersSettled(appUrn, { active, composeFailed: Boolean(failure) }))) return;
      if (!failure && !helpers) return;
      if (!failure || failure.message === CANNOT_START) {
        const settled = await settles(appUrn).catch(() => false);
        if (settled === 'running') return;
        if (settled) {
          failure = await run(activation.map((arg) => (arg === '--force-recreate' ? '--no-recreate' : arg)));
          if (!failure || (await settles(appUrn).catch(() => false)) === 'running') return;
        }
      }
      throw failure ?? new Error(CANNOT_START);
    });
  }

  /** What the containers of the last failed start printed. Read before a rollback or an undo removes them. */
  public takeFailureLog(appUrn: AppUrn) {
    const log = this.failureLogs.get(appUrn);
    this.failureLogs.delete(appUrn);
    return log;
  }

  private async starting<T>(appUrn: AppUrn, start: () => Promise<T>, signal?: AbortSignal) {
    const since = Math.floor(Date.now() / 1000);
    this.failureLogs.delete(appUrn);
    try {
      return await start();
    } catch (error) {
      if (signal?.aborted) throw error;
      const failed = await readFailedContainers(appUrn, since).catch(() => undefined);
      const message = error instanceof Error ? error.message : CANNOT_START;
      const conflict = /^Port (\d+) is already in use\.$/.exec(message);
      if (conflict) {
        const binding = error instanceof Error && typeof error.cause === 'string' ? refusedBinding(error.cause) : undefined;
        const holder = (await listeners())?.listeners.find(
          (l) =>
            !own(appUrn, l) && l.port === Number(conflict[1]) && (!binding || overlaps(l, { ...binding, protocol: binding.protocol ?? l.protocol })),
        );
        const reason = holder ? await portReason(holder, async (urn) => (await this.appFilesManager.getInstalledAppInfo(urn))?.name) : message;
        const text = [failed?.text, binding?.detail].filter(Boolean).join('\n');
        throw new Error(await this.filteredFailure(appUrn, reason, text));
      }
      const reason = message === CANNOT_START && failed?.reason ? `${message} ${failed.reason}` : message;
      throw new Error(await this.filteredFailure(appUrn, reason, failed?.text));
    }
  }

  /** An app can start and give up a moment later. Says which container did, and keeps what it printed. */
  public async gaveUp(appUrn: AppUrn, since: number) {
    const failed = await readFailedContainers(appUrn, since).catch(() => undefined);
    if (failed?.text && /(?:address already in use|EADDRINUSE)/i.test(failed.text) && /(?:[: ]53\b)/.test(failed.text)) {
      const holder = (await listeners())?.listeners.find((l) => l.port === 53 && !own(appUrn, l));
      const why = holder
        ? await portReason(holder, async (urn) => (await this.appFilesManager.getInstalledAppInfo(urn))?.name)
        : 'Port 53 is already in use.';
      return new Error(await this.filteredFailure(appUrn, `${why} Choose a DNS app with port mapping instead of host networking.`, failed.text));
    }
    if (failed?.reason) return new Error(await this.filteredFailure(appUrn, `${CANNOT_START} ${failed.reason}`, failed.text));
  }

  private async filteredFailure(appUrn: AppUrn, reason: string, text?: string) {
    try {
      const [app, user] = await Promise.all([this.appFilesManager.getAppEnv(appUrn), this.appFilesManager.getUserEnv(appUrn)]);
      const values = [dotenv.parse(app.content), dotenv.parse(user.content ?? '')];
      const log = text && failureLog(text, ...values);
      if (log) this.failureLogs.set(appUrn, log);
      return failureReason(reason, ...values) ?? CANNOT_START;
    } catch {
      return /^Port \d+ is already in use\.$/.test(reason) ? reason : CANNOT_START;
    }
  }

  public async composeApp(
    appUrn: AppUrn,
    command: string,
    options?: AppComposeOptions,
  ): Promise<{ success: boolean; stdout: string; stderr: string }> {
    const base = await this.getBaseComposeArgsApp(appUrn, options);
    const { args, isCustomConfig, retainedImages } = base;
    const operation = command.split(' ').filter(Boolean);
    if (retainedImages) {
      if (operation[0] === 'pull' || operation[0] === 'build' || operation[0] === 'run' || operation.some((part) => part === '--build'))
        throw new Error('Explicitly update this app before replacing its retained images.');
      for (let index = operation.length - 1; index >= 0; index--) {
        if (operation[index] === '--pull' || operation[index] === '--rmi') operation.splice(index, 2);
        else if (operation[index]?.startsWith('--pull=') || operation[index]?.startsWith('--rmi=')) operation.splice(index, 1);
      }
      if (operation[0] === 'up' || operation[0] === 'create') {
        if (!operation.includes('--no-build')) operation.push('--no-build');
        operation.push('--pull', 'never');
      }
    }
    const checkTls = base.checkTls && (operation[0] === 'up' || operation[0] === 'create');
    const checkPorts = process.env.ORBIS_HOST_SOCKET && ['up', 'create', 'start', 'restart'].includes(operation[0] ?? '');
    let effective: unknown;
    if (checkTls || checkPorts) {
      options?.signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(1300);
      const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      effective = await readEffectiveAppCompose(args, signal).catch(() => undefined);
      options?.signal?.throwIfAborted();
      if (checkPorts) await this.checkPorts(appUrn, effective);
    }
    const frozen =
      checkTls && repairHopelessTls(effective, appUrn)
        ? await this.freezeInvocation({ effective, project: appUrn.replace(':', '_'), projectDirectory: base.projectDirectory })
        : undefined;
    try {
      const run = () =>
        this.runCompose([...(frozen?.args ?? args), ...operation], {
          fd: frozen?.fd,
          signal: options?.signal,
          isCustomConfig,
          redact: base.redact,
          appEnvironment: true,
        });
      if (operation[0] === 'up')
        return await this.starting(appUrn, run, options?.signal).catch(async (error: unknown) => {
          const gone = error instanceof Error && /no such image/i.test(error.message);
          if (!gone || !retainedImages || options?.requiredImages || options?.imagePinUpdate) throw error;
          // The app came from another server, or somebody cleaned up Docker. Its Compose file still says what to download.
          this.logger.info(`The images of ${appUrn} are not on this server any more, so they are downloaded again.`);
          await removeAppImagePins(this.imagePinDirectory(), appUrn);
          return this.composeApp(appUrn, command, options);
        });
      return await run().catch(async (error: unknown) => {
        if (options?.signal?.aborted || !(error instanceof Error)) throw error;
        throw new Error(await this.filteredFailure(appUrn, error.message));
      });
    } finally {
      await frozen?.release();
    }
  }

  private async runCompose(
    rawArgs: string[],
    options: {
      fd?: number;
      signal?: AbortSignal;
      isCustomConfig?: boolean;
      privateOperation?: 'pull' | 'activate';
      pullEnvironment?: { file: string; user: string | null };
      appEnvironment?: true;
      redact?: (text: string) => string;
      localSocket?: true;
      hear?: (text: string) => void;
    },
  ): Promise<{ success: boolean; stdout: string; stderr: string }> {
    const args = rawArgs.filter(Boolean);
    this.logger.info(
      options.privateOperation ? `Running frozen app update ${options.privateOperation}` : `Running docker compose with args ${args.join(' ')}`,
    );
    options.signal?.throwIfAborted();
    const scoped = options.appEnvironment || options.fd !== undefined || options.privateOperation;
    const env = scoped ? appComposeEnvironment(Boolean(options.localSocket || (options.fd !== undefined && !options.privateOperation))) : undefined;
    const spawnOptions: SpawnOptions = options.fd === undefined ? {} : { stdio: ['pipe', 'pipe', 'pipe', options.fd] };
    const cmd = env
      ? spawn('docker-compose', args, { ...spawnOptions, env })
      : options.fd === undefined
        ? spawn('docker-compose', args)
        : spawn('docker-compose', args, spawnOptions);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      let escalation: ReturnType<typeof setTimeout> | undefined;
      const abort = () => {
        cmd.kill('SIGTERM');
        escalation = setTimeout(() => cmd.kill('SIGKILL'), 5000);
        escalation.unref();
      };
      const cleanup = () => {
        options.signal?.removeEventListener('abort', abort);
        if (escalation) clearTimeout(escalation);
      };
      const receive = (output: Buffer[]) => (data: unknown) => {
        const chunk = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
        if (options.privateOperation) {
          if (output === stderr) {
            output.splice(0, output.length, Buffer.concat([...output, chunk]).subarray(-16 * 1024));
            options.hear?.(chunk.toString());
          }
          return;
        }
        if (!options.redact && !args.includes('config')) this.logger.debug(`docker-compose: ${chunk.toString().trim()}`);
        output.push(chunk);
      };
      cmd.stdout?.on('data', receive(stdout));
      cmd.stderr?.on('data', receive(stderr));
      cmd.once('error', (error) => {
        cleanup();
        reject(error);
      });
      cmd.once('close', (code) => {
        cleanup();
        if (options.signal?.aborted) reject(options.signal.reason);
        else resolve(code);
      });
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.signal?.aborted) abort();
    });

    if (exitCode !== 0) {
      if (options.privateOperation) {
        // Only what Docker itself says. Everything else could show settings of the app.
        const output = Buffer.concat(stderr).toString();
        const safe = options.redact?.(output) ?? output;
        const reason = dockerRefusal(safe);
        if (reason?.startsWith('Port ')) throw new Error(reason, { cause: refusedBinding(safe)?.detail });
        const what = options.privateOperation === 'pull' ? 'The app could not be downloaded.' : CANNOT_START;
        if (options.pullEnvironment && reason) {
          const values = await readEnvironment(options.pullEnvironment.file).catch(() => undefined);
          throw new Error(values ? failureReason(`${what} ${reason}`, values, dotenv.parse(options.pullEnvironment.user ?? '')) : what);
        }
        throw new Error(reason ? `${what} ${reason}` : what);
      }
      this.logger.info(`Docker-compose exited with code ${exitCode}`);
      if (options.isCustomConfig) this.logger.warn('User-config detected, please make sure your configuration is correct before opening an issue');
      const output = Buffer.concat(stderr).toString();
      const message = composeFailure(output);
      const detail = message.startsWith('Port ') ? refusedBinding(output)?.detail : undefined;
      throw new Error(options.redact?.(message) ?? message, { cause: detail && (options.redact?.(detail) ?? detail) });
    }
    return { success: true, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() };
  }

  public async getLogsSnapshot(lines: number, appUrn?: AppUrn, signal?: AbortSignal) {
    const maximum = 256 * 1024;
    if (!appUrn) {
      const text = await readOrbisLogs(lines);
      return { text: text.slice(-maximum), truncated: text.length > maximum };
    }
    const { args, redact } = await this.getBaseComposeArgsApp(appUrn);
    return new Promise<{ text: string; truncated: boolean }>((resolve, reject) => {
      const child = spawn('docker-compose', [...args, 'logs', '--no-color', '--timestamps', '--tail', String(lines)], {
        env: appComposeEnvironment(false),
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10_000,
        signal,
        killSignal: 'SIGKILL',
      });
      const chunks: Buffer[] = [];
      let bytes = 0;
      let truncated = false;
      const append = (chunk: Buffer) => {
        chunks.push(chunk);
        bytes += chunk.length;
        truncated ||= bytes > maximum;
        while (chunks[0] && bytes - chunks[0].length >= maximum) bytes -= chunks.shift()?.length ?? 0;
      };
      child.stdout.on('data', append);
      child.stderr.on('data', append);
      child.once('error', reject);
      child.once('close', (code) => {
        if (code !== 0) return reject(new ServiceUnavailableException('The logs could not be read.'));
        const text = Buffer.concat(chunks).subarray(-maximum).toString('utf8');
        const lines = truncated && redact && !text.includes('\n') ? '' : truncated ? text.slice(text.indexOf('\n') + 1) : text;
        resolve({ text: redact?.(lines) ?? lines, truncated });
      });
    });
  }

  public getLogsStream = async (maxLines: number, appUrn?: AppUrn) => {
    try {
      if (!appUrn) return await followOrbisLogs(maxLines);
      const { args, redact } = await this.getBaseComposeArgsApp(appUrn);

      args.push('logs', '--follow', '-n', maxLines.toString());

      const logs = spawn('docker-compose', args, {
        env: appComposeEnvironment(false),
        stdio: 'pipe',
      });
      logs.on('error', () => {
        logs.kill('SIGINT');
      });
      if (!logs.stdout) throw new Error('App log stream is unavailable.');

      const output = redact ? redactLogStream(logs.stdout, redact) : logs.stdout;
      return {
        on: output.on.bind(output),
        kill: () => logs.kill('SIGINT'),
      };
    } catch (error) {
      this.logger.error('Error getting log stream', error);
      throw new InternalServerErrorException('Error getting log stream');
    }
  };
}
