import { KeyedQueue } from '@/common/keyed-queue';
import { readPrivateFile, isMissing } from '@/common/read-private-file';
import { BadRequestException, ConflictException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import {
  accountSecuritySchema,
  accountSecurityUpdateSchema,
  defaultAccountSecurity,
  type AccountSecurity,
} from '@runtipi/common/schemas/account-security';
import { ConfigurationService } from '@/core/config/configuration.service';
import { type } from 'arktype';
import fs from 'node:fs/promises';
import path from 'node:path';
import { writePrivateFile } from '@/common/write-private-file';

@Injectable()
export class AccountSecurityService {
  private readonly writes = new KeyedQueue<number>();
  constructor(private readonly config: ConfigurationService) {}
  private file(ownerId: number) {
    if (!Number.isSafeInteger(ownerId) || ownerId <= 0) throw new BadRequestException('Choose a valid account.');
    return path.join(this.config.get('directories').dataDir, 'state', 'account-security', `${ownerId}.json`);
  }
  async read(ownerId: number): Promise<AccountSecurity> {
    try {
      const { bytes } = await readPrivateFile(this.file(ownerId), { maximum: 1024 });
      const value = accountSecuritySchema(JSON.parse(bytes.toString()));
      if (value instanceof type.errors) throw new Error('Unsupported policy');
      return { ...value, requireRestoreAuthentication: value.requireRestoreAuthentication ?? false };
    } catch (reason) {
      if (isMissing(reason)) return defaultAccountSecurity();
      throw new ServiceUnavailableException('Account security could not be verified. Check this account’s security settings before continuing.');
    }
  }
  async update(ownerId: number, body: unknown, authorizeRelaxation: () => Promise<unknown>) {
    const next = accountSecurityUpdateSchema(body);
    if (next instanceof type.errors) throw new BadRequestException('Review the account capture security setting.');
    return this.writes.run(ownerId, async () => {
      const current = await this.read(ownerId);
      if (current.revision !== next.expectedRevision) throw new ConflictException('This account security setting changed. Refresh before saving.');
      const restore = next.requireRestoreAuthentication ?? current.requireRestoreAuthentication ?? false;
      if ((current.requireCaptureAuthentication && !next.requireCaptureAuthentication) || (current.requireRestoreAuthentication && !restore))
        await authorizeRelaxation();
      if (current.requireCaptureAuthentication === next.requireCaptureAuthentication && current.requireRestoreAuthentication === restore)
        return current;
      const value = {
        version: 1 as const,
        revision: current.revision + 1,
        requireCaptureAuthentication: next.requireCaptureAuthentication,
        requireRestoreAuthentication: restore,
      };
      const file = this.file(ownerId);
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writePrivateFile(file, `${JSON.stringify(value)}\n`);
      return value;
    });
  }
}
