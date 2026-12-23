import { AppLifecycleModule } from '../app-lifecycle/app-lifecycle.module';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ClusterModule } from '../cluster/cluster.module';
import { HostUpdatesModule } from '../host-updates/host-updates.module';
import { UserModule } from '../user/user.module';
import { ResetService } from './reset.service';
import { ResetController } from './reset.controller';

@Module({
  imports: [AppLifecycleModule, AuthModule, ClusterModule, HostUpdatesModule, UserModule],
  providers: [ResetService],
  controllers: [ResetController],
  exports: [ResetService],
})
export class ResetModule {}
