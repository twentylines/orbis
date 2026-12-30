import { sha256Hex, IMAGE_ID } from '@/common/values';
import { BadRequestException, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { lt, valid } from 'semver';
import isEmail from 'validator/lib/isEmail.js';
import { isPublishedOrbisReleaseTag, isStableOrbisReleaseTag } from '@runtipi/common/schemas/orbis-release-channel';
import { DatabaseService } from '@/core/database/database.service';
import { HostUpdatesService, UpdateBackupFailed, type HostUpdatePlan } from './host-updates.service';
import { fetchPublishedReleaseManifest, type PublishedReleaseManifest } from './published-release-manifest';
import { OrbisReleaseChannelsService } from '../system/orbis-release-channels.service';
import { OrbisReleaseService } from '../system/orbis-release.service';

// Bump this contract when persisted non-database state becomes incompatible.
const DATA_CONTRACT = 'orbis.data.v1';
type Review = HostUpdatePlan & {
  expiresAt: number;
  migrationFingerprint: string;
  compatibility: string;
  forced: boolean;
  warnings: string[];
  returnToStable: boolean;
  operation: 'update' | 'downgrade';
};
type StoredReview = Review & { riskFingerprint: string; hostBinding: string };
const FORCE_WARNING =
  'Forcing a downgrade can make current data unreadable, prevent sign-in, or reset settings. Review recovery options before continuing.';

function stateFingerprint(value: unknown) {
  return sha256Hex(JSON.stringify(value));
}

function incompatibleDowngrade(message: string) {
  return new BadRequestException({ statusCode: 400, error: 'Bad Request', message, canForce: true });
}

export function migrationFingerprint(rows: Array<{ created_at: unknown; hash: unknown }>): string {
  if (!rows.length || rows.length > 4096) throw new BadRequestException('The installed database migration history is unavailable.');
  let previous = 0;
  const ledger = rows.map((row) => {
    const createdAt = Number(row.created_at);
    if (!Number.isSafeInteger(createdAt) || createdAt <= previous || typeof row.hash !== 'string' || !/^[a-f0-9]{64}$/.test(row.hash)) {
      throw new BadRequestException('The installed database migration history is invalid.');
    }
    previous = createdAt;
    return { createdAt, hash: row.hash };
  });
  return `sha256:${sha256Hex(JSON.stringify(ledger))}`;
}

function manifestCompatibility(value: PublishedReleaseManifest, runtime: string, downgrading: boolean, forced: boolean) {
  const migrations = value.migrationFingerprint;
  const verified = value.dataCompatibility === DATA_CONTRACT && typeof migrations === 'string' && IMAGE_ID.test(migrations);
  const warnings: string[] = [];
  const refuse = (message: string, warning: string) => {
    if (!forced) throw incompatibleDowngrade(message);
    warnings.push(warning);
  };
  if (downgrading && value.runtipiCompatibility !== runtime.replace(/^v/, ''))
    refuse(
      `This release is built on Runtipi ${value.runtipiCompatibility}, which may not read data from the installed one.`,
      'This release is built on another version of Runtipi. Installed apps may need attention after this downgrade.',
    );
  if (downgrading && !verified)
    refuse(
      'This release does not say which data it can read.',
      'This release has no verified compatible data contract. Its ability to read current data and settings is unknown.',
    );
  return {
    digest: value.digest,
    migrations: verified ? migrations : null,
    usernames: value.accountIdentifierCompatibility === 'orbis.account-identifier.v1',
    warnings,
  };
}

@Injectable()
export class OrbisDowngradeService {
  private readonly reviews = new Map<string, StoredReview>();
  constructor(
    private readonly host: HostUpdatesService,
    private readonly database: DatabaseService,
    private readonly channels: OrbisReleaseChannelsService,
    private readonly releases: OrbisReleaseService,
  ) {}

  private async fingerprint() {
    const result = await this.database.db.execute<{ created_at: string; hash: string }>(
      sql`SELECT created_at, hash FROM drizzle.__drizzle_migrations ORDER BY id`,
    );
    return migrationFingerprint(result.rows);
  }

  async releaseCompatibility(tag: unknown) {
    const runtime = process.env.TIPI_VERSION;
    if (!runtime || !valid(runtime)) throw new BadRequestException('The installed compatibility base is unavailable.');
    const manifest = await fetchPublishedReleaseManifest(tag);
    const currentRuntipiVersion = runtime.replace(/^v/, '');
    const targetRuntipiVersion = manifest.runtipiCompatibility;
    const crossesRuntipiBoundary = currentRuntipiVersion !== targetRuntipiVersion;
    const host = await this.host.status();
    return {
      tag: manifest.tag,
      currentRuntipiVersion,
      targetRuntipiVersion,
      crossesRuntipiBoundary,
      hostUpdateSupported: host.available,
      warning: crossesRuntipiBoundary ? `This release moves Runtipi from ${currentRuntipiVersion} to ${targetRuntipiVersion}.` : null,
    };
  }

  private async check(tag: unknown, forced: boolean) {
    const installed = process.env.ORBIS_VERSION;
    const runtime = process.env.TIPI_VERSION;
    if (!isPublishedOrbisReleaseTag(tag) || !valid(tag) || !installed || !valid(installed) || tag === installed) {
      throw new BadRequestException('Choose an older published Orbis version.');
    }
    const channel = await this.channels.read();
    const downgrading = lt(tag, installed);
    const latest = await this.releases.latest('stable');
    if (channel.channel !== 'nightly' || !isStableOrbisReleaseTag(tag) || latest?.tag !== tag || !latest.imageManifestUrl)
      throw new BadRequestException('Review the latest published Stable release before leaving Preview.');
    if (!downgrading && forced) throw new BadRequestException('A Stable update does not require a forced downgrade.');
    if (!runtime) throw new BadRequestException('The installed compatibility base is unavailable.');
    const status = await this.host.status();
    if (!status.available) throw new BadRequestException(status.reason || 'Orbis Host is not answering.');
    if (status.currentTag !== installed) throw new BadRequestException('Another Orbis version is being installed.');
    if (['queued', 'running', 'recovering', 'interrupted'].includes(status.job?.state ?? '')) {
      throw new BadRequestException('Finish or recover the current host update before downgrading.');
    }
    const published = await fetchPublishedReleaseManifest(tag);
    const manifest = manifestCompatibility(published, runtime, downgrading, forced);
    const warnings = forced ? [FORCE_WARNING, ...manifest.warnings] : [];
    const fingerprint = await this.fingerprint();
    if (downgrading && fingerprint !== manifest.migrations) {
      if (!forced) throw incompatibleDowngrade('This release cannot read the installed database schema. No data or services were changed.');
      warnings.push('The target database schema does not match the installed schema. Data may be unreadable or damaged after this downgrade.');
    }
    const accountState: unknown[] = [];
    if (downgrading && !manifest.usernames) {
      const accounts = await this.database.db.execute<{ id: number; username: unknown }>(sql`SELECT id, username FROM "user" ORDER BY id LIMIT 4097`);
      if (accounts.rows.length > 4096 || accounts.rows.some(({ username }) => typeof username !== 'string' || !isEmail(username))) {
        if (!forced) {
          throw incompatibleDowngrade(
            'This release requires email sign-in. Change username-only account identifiers to email addresses in Settings → Security before downgrading.',
          );
        }
        warnings.push('This release requires email sign-in. Current account identifiers may prevent sign-in after the downgrade.');
      }
      accountState.push(...accounts.rows);
    }
    return {
      installed,
      tag,
      manifest,
      fingerprint,
      warnings,
      operation: downgrading ? ('downgrade' as const) : ('update' as const),
      riskFingerprint: stateFingerprint({ published, fingerprint, accountState, warnings, channel }),
      hostBinding: stateFingerprint({ tag: status.currentTag, digest: status.currentDigest ?? null }),
    };
  }

  async planStable(forced = false): Promise<Review> {
    if (typeof forced !== 'boolean') throw new BadRequestException('Choose whether to force this downgrade.');
    const latest = await this.releases.latest('stable');
    if (!latest?.imageManifestUrl) throw new BadRequestException('No verified Stable release is available for this server yet.');
    const { tag } = latest;
    const checked = await this.check(tag, forced);
    const plan = await this.host.plan(checked.tag, checked.operation === 'downgrade', true);
    if (plan.currentTag !== checked.installed || plan.targetTag !== checked.tag || plan.targetDigest !== checked.manifest.digest) {
      throw new BadRequestException('The checked release changed. Create a new downgrade review.');
    }
    const review = {
      ...plan,
      expiresAt: Date.now() + 15 * 60_000,
      migrationFingerprint: checked.fingerprint,
      compatibility: forced ? 'Data compatibility checks are overridden. Current data or settings may stop working.' : 'Your apps and data stay.',
      forced,
      warnings: checked.warnings,
      returnToStable: true,
      operation: checked.operation,
    };
    if (checked.operation === 'update') review.compatibility = 'Installs the reviewed Stable release. The channel changes once it is running.';
    if (checked.operation === 'downgrade')
      review.warnings.push('Automatic Orbis and system updates are paused for a downgrade. Your schedules and per-app rules are retained.');
    for (const [id, previous] of this.reviews) if (previous.expiresAt < Date.now()) this.reviews.delete(id);
    if (this.reviews.size >= 16) this.reviews.delete(this.reviews.keys().next().value as string);
    this.reviews.set(plan.planId, { ...review, riskFingerprint: checked.riskFingerprint, hostBinding: checked.hostBinding });
    return review;
  }

  async apply(planId: unknown, forced = false, skipBackup = false) {
    if (typeof forced !== 'boolean') throw new BadRequestException('Confirm whether to force this downgrade.');
    const review = typeof planId === 'string' ? this.reviews.get(planId) : undefined;
    if (!review || review.expiresAt < Date.now()) throw new BadRequestException('Create a new downgrade review before continuing.');
    if (review.forced !== forced) throw new BadRequestException('Confirm the same force choice shown in the installation review.');
    const checked = await this.check(review.targetTag, forced);
    if (
      checked.installed !== review.currentTag ||
      checked.manifest.digest !== review.targetDigest ||
      checked.fingerprint !== review.migrationFingerprint ||
      checked.riskFingerprint !== review.riskFingerprint ||
      checked.hostBinding !== review.hostBinding
    ) {
      throw new BadRequestException('The installation changed. Create a new downgrade review.');
    }
    if (this.reviews.get(review.planId) !== review || review.expiresAt <= Date.now()) throw new BadRequestException('Review this version again.');
    this.reviews.delete(review.planId);
    try {
      const result = await this.host.apply(review.planId, review.operation === 'downgrade', true, skipBackup);
      if (result.backupId) this.reviews.set(review.planId, review);
      return result;
    } catch (error) {
      if (error instanceof UpdateBackupFailed) this.reviews.set(review.planId, review);
      throw error;
    }
  }
}
