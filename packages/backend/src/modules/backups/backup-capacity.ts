import fs from 'node:fs';
import { HttpException, HttpStatus } from '@nestjs/common';
import { fullBackupLimits } from '../system-backups/backup-limits';

export async function requireAppBackupCapacity(directory: string, bytes: bigint, entries = 1) {
  const stats = await fs.promises.statfs(directory, { bigint: true });
  const requiredBytes = BigInt(fullBackupLimits.reserveBytes) + bytes + BigInt(entries) * stats.bsize;
  const requiredInodes = BigInt(fullBackupLimits.reserveInodes + entries);
  if (stats.bsize <= 0n || stats.bavail * stats.bsize < requiredBytes || (stats.files > 0n && stats.ffree < requiredInodes)) {
    throw new HttpException('There is not enough free storage for this app backup.', HttpStatus.INSUFFICIENT_STORAGE);
  }
}
