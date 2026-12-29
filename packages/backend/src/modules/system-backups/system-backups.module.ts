import { SetupRestoreController } from './setup-restore.controller';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { HostUpdatesModule } from '../host-updates/host-updates.module';
import { BackupImportsController } from './backup-imports.controller';
import { BackupImportsService } from './backup-imports.service';
import { BackupRestoresController } from './backup-restores.controller';
import { BackupRestoresService } from './backup-restores.service';
import { HistoryController } from './history.controller';
import { HistoryService } from './history.service';
import { HostBackups } from './host-backups';
import { SystemBackupsController } from './system-backups.controller';
import { SystemBackupsService } from './system-backups.service';

@Module({
  imports: [AuthModule, HostUpdatesModule],
  controllers: [SetupRestoreController, SystemBackupsController, BackupImportsController, BackupRestoresController, HistoryController],
  providers: [HostBackups, SystemBackupsService, BackupImportsService, BackupRestoresService, HistoryService],
  exports: [SystemBackupsService, BackupImportsService, HistoryService],
})
export class SystemBackupsModule {}
