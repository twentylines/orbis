import { ConfigurationService } from '@/core/config/configuration.service';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { orbisVersionOrder } from '@runtipi/common/schemas/orbis-release-channel';
import { evaluateThemeFrameworkCompatibility } from '@runtipi/common/schemas/theme-framework-compatibility';
import { frameworkIdSchema, type FrameworkAsset, type ThemeFrameworkDocument } from '@runtipi/common/schemas/theme-framework-contract';
import {
  frameworkSelectionUpdateSchema,
  frameworkSettingsMatch,
  frameworkSettingsUpdateSchema,
  frameworkThemePreferencesSchema,
  frameworkThemeVersionSchema,
  type FrameworkThemePreferences,
} from '@runtipi/common/schemas/theme-framework-preferences';
import { themeFrameworkApiVersion, themeFrameworkRuntimeAvailable } from '@runtipi/common/schemas/theme-framework-registry';
import { validateThemeFrameworkDocument } from '@runtipi/common/schemas/theme-framework-validation';
import { type } from 'arktype';
import { createHash, randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ThemeFrameworkCatalogueService } from './theme-framework-catalogue.service';

const MAX_MANIFEST = 512 * 1024;
const MAX_REGISTRY = 512 * 1024;
const MAX_PACKAGES = 12;
const MAX_BYTES = 256 * 1024 * 1024;
const temporaryId = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}';
const payloadKey = new RegExp(`^payload-${temporaryId}$`);
const registryScratch = new RegExp(`^\\.registry-${temporaryId}\\.tmp$`);
const digest = type('string').and(/^[a-f0-9]{64}$/);
const payloadSchema = type({
  key: type('string').and(payloadKey),
  version: frameworkThemeVersionSchema,
  manifestDigest: digest,
  packageDigest: digest,
  name: '0 < string <= 160',
  bytes: '1 <= number.integer <= 67633152',
}).onUndeclaredKey('reject');
const registrySchema = type({
  formatVersion: '1',
  installed: type({ id: frameworkIdSchema, current: payloadSchema, previous: payloadSchema.or('null') })
    .onUndeclaredKey('reject')
    .array()
    .atMostLength(MAX_PACKAGES),
  'appearance?': frameworkThemePreferencesSchema,
}).onUndeclaredKey('reject');

type Registry = typeof registrySchema.infer;
type Payload = typeof payloadSchema.infer;
type AccountFolder = { directory: string; identity: Stats; userId: number };
const empty = (): Registry => ({ formatVersion: 1, installed: [] });
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const storageError = () => new ServiceUnavailableException('Installed theme storage needs a review. Try again or remove and reinstall the package.');
const packageError = () => new NotFoundException('This installed theme version is unavailable.');
const assetName = (id: string) => `asset-${id}`;

function payloads(registry: Registry) {
  return registry.installed.flatMap(({ current, previous }) => (previous ? [current, previous] : [current]));
}

async function writePrivate(file: string, data: Buffer) {
  const handle = await fs.open(file, 'wx', 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function readPrivate(file: string, limit: number) {
  const handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1 || before.uid !== process.getuid?.() || before.mode & 0o077 || before.size > limit)
      throw storageError();
    const bytes = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = await handle.stat();
    if (length !== before.size || after.size !== length || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw storageError();
    return bytes.subarray(0, length);
  } finally {
    await handle.close();
  }
}

async function checkDirectory(directory: string, shared = false) {
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & (shared ? 0o002 : 0o077)) throw storageError();
  return info;
}

async function syncDirectory(directory: string) {
  const handle = await fs.open(directory, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function checkReference(id: string, version?: string) {
  if (!frameworkIdSchema.allows(id) || (version !== undefined && !frameworkThemeVersionSchema.allows(version)))
    throw new BadRequestException('Choose a valid theme version.');
}

const preferences = (registry: Registry): FrameworkThemePreferences =>
  registry.appearance ?? { revision: 0, selection: { kind: 'inherit' }, namespaces: [] };

function themeValues(document: ThemeFrameworkDocument, profile: FrameworkThemePreferences) {
  const values =
    profile.namespaces.find(({ id, settingsVersion }) => id === document.id && settingsVersion === document.settingsVersion)?.values ?? [];
  return frameworkSettingsMatch(document, values) ? values : null;
}

function checkHost(document: ThemeFrameworkDocument) {
  return evaluateThemeFrameworkCompatibility(document, { api: themeFrameworkApiVersion, release: process.env.ORBIS_VERSION ?? '' })
    .hostRequirementsMet;
}

function nextRevision(profile: FrameworkThemePreferences, expected = profile.revision) {
  if (profile.revision !== expected) throw new ConflictException('Theme preferences changed. Refresh before saving.');
  if (profile.revision === Number.MAX_SAFE_INTEGER) throw storageError();
  return profile.revision + 1;
}

function moveSelection(registry: Registry, document: ThemeFrameworkDocument) {
  const profile = preferences(registry);
  if (profile.selection.kind !== 'framework' || profile.selection.theme.id !== document.id) return registry.appearance;
  if (!checkHost(document) || themeValues(document, profile) === null)
    throw new ConflictException('This version cannot replace your active theme. Use Default or choose a compatible version.');
  return {
    ...profile,
    revision: nextRevision(profile),
    selection: { kind: 'framework' as const, theme: { id: document.id, version: document.version } },
  };
}

function installedVersion(registry: Registry, id: string, version: string) {
  const entry = registry.installed.find((item) => item.id === id && item.current.version === version);
  if (!entry) throw packageError();
  return entry.current;
}

@Injectable()
export class ThemeFrameworkInstallService {
  private readonly logger = new Logger(ThemeFrameworkInstallService.name);
  private busy = false;

  constructor(
    private readonly config: ConfigurationService,
    private readonly catalogue: ThemeFrameworkCatalogueService,
  ) {}

  private async folder(userId: number, create = false): Promise<AccountFolder> {
    if (!Number.isSafeInteger(userId) || userId < 1) throw new BadRequestException('Invalid account.');
    let directory = path.resolve(this.config.get('directories').dataDir);
    let identity = await checkDirectory(directory, true);
    for (const [index, name] of ['state', 'theme-packs', String(userId), '.framework'].entries()) {
      const parent = directory;
      directory = path.join(parent, name);
      if (create) {
        try {
          await fs.mkdir(directory, { mode: 0o700 });
          await syncDirectory(parent);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      }
      identity = await checkDirectory(directory, index === 0);
    }
    return { directory, identity, userId };
  }

  private async assertFolder(folder: AccountFolder) {
    const { identity } = await this.folder(folder.userId);
    if (identity.dev !== folder.identity.dev || identity.ino !== folder.identity.ino) throw storageError();
  }

  private async readRegistry(folder: AccountFolder): Promise<Registry> {
    try {
      const registry: unknown = JSON.parse((await readPrivate(path.join(folder.directory, 'registry.json'), MAX_REGISTRY)).toString('utf8'));
      if (!registrySchema.allows(registry)) throw storageError();
      const versions = payloads(registry);
      if (
        new Set(registry.installed.map(({ id }) => id)).size !== registry.installed.length ||
        new Set(versions.map(({ key }) => key)).size !== versions.length ||
        versions.reduce((size, entry) => size + entry.bytes, 0) > MAX_BYTES ||
        registry.installed.some(({ current, previous }) => current.version === previous?.version) ||
        new Set(preferences(registry).namespaces.map(({ id, settingsVersion }) => `${id}@${settingsVersion}`)).size !==
          preferences(registry).namespaces.length
      )
        throw storageError();
      return registry;
    } catch (error) {
      if (missing(error)) return empty();
      throw storageError();
    }
  }

  private async writeRegistry(folder: AccountFolder, registry: Registry) {
    const bytes = Buffer.from(`${JSON.stringify(registry)}\n`);
    if (bytes.length > MAX_REGISTRY) throw storageError();
    const temporary = path.join(folder.directory, `.registry-${randomUUID()}.tmp`);
    try {
      await this.assertFolder(folder);
      await writePrivate(temporary, bytes);
      await this.assertFolder(folder);
      await fs.rename(temporary, path.join(folder.directory, 'registry.json'));
      await syncDirectory(folder.directory);
    } finally {
      await this.cleanupFile(temporary);
    }
  }

  private async cleanupFile(file: string) {
    try {
      await fs.rm(file, { recursive: true, force: true });
    } catch {
      this.logger.warn('Theme package cleanup was deferred.');
    }
  }

  private async collect(folder: AccountFolder, registry: Registry) {
    try {
      await this.assertFolder(folder);
      const retained = new Set(payloads(registry).map(({ key }) => key));
      for (const entry of await fs.readdir(folder.directory, { withFileTypes: true })) {
        const file = path.join(folder.directory, entry.name);
        if (entry.isDirectory() && (payloadKey.test(entry.name) || /^\.stage-[A-Za-z0-9]{6}$/.test(entry.name)) && !retained.has(entry.name)) {
          await checkDirectory(file);
          await this.cleanupFile(file);
        } else if (entry.isFile() && registryScratch.test(entry.name)) {
          await this.cleanupFile(file);
        }
      }
    } catch {
      this.logger.warn('Theme package cleanup was deferred.');
    }
  }

  private summary(registry: Registry) {
    return {
      runtimeAvailable: themeFrameworkRuntimeAvailable,
      installed: registry.installed.map(({ id, current, previous }) => ({
        id,
        version: current.version,
        name: current.name,
        previousVersion: previous?.version ?? null,
      })),
    };
  }

  private async storage<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw storageError();
    }
  }

  private async mutateRegistry(userId: number, create: boolean, work: (folder: AccountFolder, registry: Registry) => Promise<Registry>) {
    if (this.busy) throw new ConflictException('A theme package change is already running. Try again shortly.');
    this.busy = true;
    try {
      return await this.storage(async () => {
        const folder = await this.folder(userId, create).catch((error: unknown) => {
          if (!create && missing(error)) return null;
          throw error;
        });
        const registry = folder ? await work(folder, await this.readRegistry(folder)) : empty();
        if (folder) await this.collect(folder, registry);
        return registry;
      });
    } finally {
      this.busy = false;
    }
  }

  private async change(userId: number, create: boolean, work: (folder: AccountFolder, registry: Registry) => Promise<Registry>) {
    return this.summary(await this.mutateRegistry(userId, create, work));
  }

  list(userId: number) {
    return this.storage(async () => {
      try {
        return this.summary(await this.readRegistry(await this.folder(userId)));
      } catch (error) {
        if (missing(error)) return this.summary(empty());
        throw error;
      }
    });
  }

  install(userId: number, id: string, version: string) {
    checkReference(id, version);
    return this.change(userId, true, async (folder, registry) => {
      const installed = registry.installed.find((entry) => entry.id === id);
      if (installed?.current.version === version) {
        await this.readPayload(folder, id, installed.current, true);
        return registry;
      }
      if (installed && orbisVersionOrder(version, installed.current.version) !== 1)
        throw new ConflictException('Use the retained version to roll back this theme.');
      if (!installed && registry.installed.length >= MAX_PACKAGES) throw new BadRequestException('Remove a theme before installing another.');
      const theme = await this.catalogue.findPackage(id, version);
      if (theme.requires.api !== themeFrameworkApiVersion) throw new ConflictException('This theme requires a different Orbis theme API.');
      if (installed?.previous?.version === version && installed.previous.packageDigest !== theme.package.sha256)
        throw new ConflictException('This theme version changed in the catalogue. Choose a new version.');
      await this.collect(folder, registry);
      await this.assertFolder(folder);
      const key = `payload-${randomUUID()}`;
      const stage = await fs.mkdtemp(path.join(folder.directory, '.stage-'));
      try {
        const document = await this.catalogue.inspectPackage(theme, (asset, data) =>
          this.storage(() => writePrivate(path.join(stage, assetName(asset.id)), data)),
        );
        const raw = Buffer.from(JSON.stringify(document));
        if (raw.length > MAX_MANIFEST) throw new BadRequestException('The saved theme manifest is too large.');
        const current = {
          key,
          version,
          manifestDigest: hash(raw),
          packageDigest: theme.package.sha256,
          name: document.name,
          bytes: raw.length + document.assets.reduce((bytes, asset) => bytes + asset.bytes, 0),
        };
        const appearance = moveSelection(registry, document);
        const next = {
          ...registry,
          installed: [...registry.installed.filter((entry) => entry.id !== id), { id, current, previous: installed?.current ?? null }],
          ...(appearance ? { appearance } : {}),
        };
        if (payloads(next).reduce((bytes, item) => bytes + item.bytes, 0) > MAX_BYTES)
          throw new BadRequestException('Theme storage is full. Remove a package and try again.');
        await writePrivate(path.join(stage, 'manifest.json'), raw);
        await syncDirectory(stage);
        await this.assertFolder(folder);
        await fs.rename(stage, path.join(folder.directory, key));
        await syncDirectory(folder.directory);
        await this.writeRegistry(folder, next);
        return next;
      } finally {
        await this.cleanupFile(stage);
      }
    });
  }

  rollback(userId: number, id: string, version: string) {
    checkReference(id, version);
    return this.change(userId, false, async (folder, registry) => {
      const installed = registry.installed.find((entry) => entry.id === id);
      if (installed?.current.version === version) return registry;
      if (installed?.previous?.version !== version) throw packageError();
      const { document } = await this.readPayload(folder, id, installed.previous, true);
      const appearance = moveSelection(registry, document);
      [installed.current, installed.previous] = [installed.previous, installed.current];
      if (appearance) registry.appearance = appearance;
      await this.writeRegistry(folder, registry);
      return registry;
    }).then((result) => {
      if (!result.installed.some((entry) => entry.id === id)) throw packageError();
      return result;
    });
  }

  remove(userId: number, id: string, version: string) {
    checkReference(id, version);
    return this.change(userId, false, async (folder, registry) => {
      const installed = registry.installed.find((entry) => entry.id === id);
      if (!installed) return registry;
      if (installed.current.version !== version) throw new ConflictException('This theme was updated. Refresh before removing it.');
      const next = { ...registry, installed: registry.installed.filter((entry) => entry.id !== id) };
      const profile = preferences(registry);
      if (profile.selection.kind === 'framework' && profile.selection.theme.id === id) {
        next.appearance = { ...profile, revision: nextRevision(profile), selection: { kind: 'default' } };
      }
      await this.writeRegistry(folder, next);
      return next;
    });
  }

  private async readPayload(folder: AccountFolder, id: string, payload: Payload, verifyAssets = false) {
    const directory = path.join(folder.directory, payload.key);
    await checkDirectory(directory);
    const raw = await readPrivate(path.join(directory, 'manifest.json'), MAX_MANIFEST);
    if (hash(raw) !== payload.manifestDigest) throw storageError();
    const parsed = validateThemeFrameworkDocument(JSON.parse(raw.toString('utf8')));
    if (!parsed.valid || parsed.document.id !== id || parsed.document.version !== payload.version) throw storageError();
    if (verifyAssets) {
      for (const asset of parsed.document.assets) await this.readAsset(directory, asset);
    }
    return { directory, document: parsed.document };
  }

  private async readAsset(directory: string, asset: FrameworkAsset) {
    const data = await readPrivate(path.join(directory, assetName(asset.id)), asset.bytes);
    if (data.length !== asset.bytes || hash(data) !== asset.sha256) throw storageError();
    return data;
  }

  private async installedPayload(userId: number, id: string, version: string) {
    checkReference(id, version);
    try {
      const folder = await this.folder(userId);
      const registry = await this.readRegistry(folder);
      const payload = await this.readPayload(folder, id, installedVersion(registry, id, version));
      return { ...payload, profile: preferences(registry) };
    } catch (error) {
      if (missing(error)) throw packageError();
      throw error;
    }
  }

  document(userId: number, id: string, version: string) {
    return this.storage(async () => (await this.installedPayload(userId, id, version)).document);
  }

  private settingsSnapshot(document: ThemeFrameworkDocument, profile: FrameworkThemePreferences) {
    const values = themeValues(document, profile);
    return { document, revision: profile.revision, values: values ?? [], settingsNeedReview: values === null };
  }

  settings(userId: number, id: string, version: string) {
    return this.storage(async () => {
      const { document, profile } = await this.installedPayload(userId, id, version);
      return this.settingsSnapshot(document, profile);
    });
  }

  async saveSettings(userId: number, id: string, version: string, input: unknown) {
    checkReference(id, version);
    if (!frameworkSettingsUpdateSchema.allows(input)) throw new BadRequestException('Choose valid settings and the displayed revision.');
    let document: ThemeFrameworkDocument | undefined;
    const registry = await this.mutateRegistry(userId, false, async (folder, current) => {
      const profile = preferences(current);
      const revision = nextRevision(profile, input.expectedRevision);
      ({ document } = await this.readPayload(folder, id, installedVersion(current, id, version)));
      if (!frameworkSettingsMatch(document, input.values)) throw new BadRequestException('These settings do not belong to this theme version.');
      const { settingsVersion } = document;
      const namespaces = profile.namespaces.filter((entry) => entry.id !== id || entry.settingsVersion !== settingsVersion);
      if (input.values.length) namespaces.push({ id, settingsVersion, values: input.values });
      const appearance = { ...profile, revision, namespaces };
      if (!frameworkThemePreferencesSchema.allows(appearance)) throw new BadRequestException('Saved theme settings have reached their limit.');
      const next = { ...current, appearance };
      await this.writeRegistry(folder, next);
      return next;
    });
    if (!document) throw packageError();
    return this.settingsSnapshot(document, preferences(registry));
  }

  async startupAppearance(userId: number): Promise<FrameworkThemePreferences['selection']['kind']> {
    try {
      return preferences(await this.readRegistry(await this.folder(userId))).selection.kind;
    } catch (error) {
      return missing(error) ? 'inherit' : 'default';
    }
  }

  async readAppearance(userId: number) {
    let folder: AccountFolder;
    let profile: FrameworkThemePreferences;
    let registry: Registry;
    try {
      folder = await this.folder(userId);
      registry = await this.readRegistry(folder);
      profile = preferences(registry);
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      return missing(error) ? { revision: 0, mode: 'inherit' as const } : { revision: null, mode: 'default' as const, reason: 'storage' as const };
    }
    const { revision, selection } = profile;
    if (selection.kind !== 'framework') return { revision, mode: selection.kind };
    if (!themeFrameworkRuntimeAvailable) return { revision, mode: 'default' as const, reason: 'renderer' as const };
    try {
      const { id, version } = selection.theme;
      const { document } = await this.readPayload(folder, id, installedVersion(registry, id, version));
      if (!checkHost(document)) return { revision, mode: 'default' as const, reason: 'compatibility' as const };
      const values = themeValues(document, profile);
      if (values === null) return { revision, mode: 'default' as const, reason: 'settings' as const };
      return { revision, mode: 'framework' as const, document, values };
    } catch {
      return { revision, mode: 'default' as const, reason: 'package' as const };
    }
  }

  async selectAppearance(userId: number, input: unknown) {
    if (!frameworkSelectionUpdateSchema.allows(input)) throw new BadRequestException('Choose a valid theme and the displayed revision.');
    const { selection } = input;
    if (selection.kind === 'framework' && !themeFrameworkRuntimeAvailable)
      throw new ServiceUnavailableException('Framework theme application is unavailable in this build.');
    await this.mutateRegistry(userId, true, async (folder, registry) => {
      const profile = preferences(registry);
      const revision = nextRevision(profile, input.expectedRevision);
      if (selection.kind === 'framework') {
        const { id, version } = selection.theme;
        const { document } = await this.readPayload(folder, id, installedVersion(registry, id, version), true);
        if (!checkHost(document) || themeValues(document, profile) === null)
          throw new ConflictException('Check this theme version and its saved settings before applying it.');
      }
      const next = { ...registry, appearance: { ...profile, revision, selection } };
      await this.writeRegistry(folder, next);
      return next;
    });
    return this.readAppearance(userId);
  }

  asset(userId: number, id: string, version: string, assetId: string) {
    if (!frameworkIdSchema.allows(assetId)) throw packageError();
    return this.storage(async () => {
      const { directory, document } = await this.installedPayload(userId, id, version);
      const asset = document.assets.find(({ id: candidate }) => candidate === assetId);
      if (!asset) throw packageError();
      return { data: await this.readAsset(directory, asset), mime: asset.mime, digest: asset.sha256 };
    });
  }
}
