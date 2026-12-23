import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Injectable } from '@nestjs/common';
import { ConfigurationService } from '@/core/config/configuration.service';
import {
  isStableOrbisReleaseTag,
  orbisReleaseChannelStatus,
  type OrbisReleaseChannel,
  type OrbisReleaseChannelStatus,
} from '@runtipi/common/schemas/orbis-release-channel';

export type StoredReleaseChannel = { version: 1; channel: OrbisReleaseChannel; revision: string };
const initial: StoredReleaseChannel = { version: 1, channel: 'stable', revision: 'initial' };

async function readRecord(file: string): Promise<StoredReleaseChannel | null> {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 4096 || stat.mode & 0o022) return null;
    const { channel, revision } = JSON.parse(await handle.readFile('utf8'));
    if ((channel !== 'stable' && channel !== 'nightly') || typeof revision !== 'string') return null;
    return { version: 1, channel, revision };
  } finally {
    await handle.close();
  }
}

@Injectable()
export class OrbisReleaseChannelsService {
  constructor(private readonly config: ConfigurationService) {}

  /** Host reads the same files the same way. A damaged one counts as never chosen, so it cannot stand in the way of an update. */
  async read(): Promise<StoredReleaseChannel> {
    const state = path.join(this.config.get('directories').dataDir, 'state');
    for (const file of ['orbis-update-policy/channel.json', 'orbis-release-channel.json']) {
      const record = await readRecord(path.join(state, file)).catch(() => null);
      if (record) return record;
    }
    return initial;
  }

  async status(): Promise<OrbisReleaseChannelStatus> {
    const record = await this.read();
    const installedVersion = process.env.ORBIS_VERSION || null;
    return {
      ...orbisReleaseChannelStatus,
      current: record.channel,
      revision: record.revision,
      installedVersion,
      requiresStableInstall: record.channel === 'nightly' && (!installedVersion || !isStableOrbisReleaseTag(installedVersion)),
    };
  }
}
