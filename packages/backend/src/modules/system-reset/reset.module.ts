import { AppLifecycleModule } from '../app-lifecycle/app-lifecycle.module';
import { Module } from '@nestjs/common';
import { AssistantModule } from '../assistant/assistant.module';
import { AuthModule } from '../auth/auth.module';
import { ClusterModule } from '../cluster/cluster.module';
import { HostUpdatesModule } from '../host-updates/host-updates.module';
import { UserModule } from '../user/user.module';
import { ResetService } from './reset.service';
import { ResetController } from './reset.controller';

@Module({
  imports: [AppLifecycleModule, AssistantModule, AuthModule, ClusterModule, HostUpdatesModule, UserModule],
  providers: [ResetService],
  controllers: [ResetController],
  exports: [ResetService],
})
export class ResetModule {}
