import { AssistantAttachmentsController } from './assistant-attachments.controller';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { AssistantOverview } from './assistant-overview';
import { ThemesModule } from '../themes/themes.module';
import { ClusterModule } from '../cluster/cluster.module';
import { DockerModule } from '../docker/docker.module';
import { EncryptionModule } from '@/core/encryption/encryption.module';
import { MarketplaceModule } from '../marketplace/marketplace.module';
import { AssistantToolsController } from './assistant-tools.controller';
import { UserModule } from '../user/user.module';
import { TasksModule } from '../tasks/tasks.module';
import { SSEModule } from '@/core/sse/sse.module';
import { Module } from '@nestjs/common';
import { AgentAccessModule } from '../agent-access/agent-access.module';
import { AuthModule } from '../auth/auth.module';
import { AssistantController } from './assistant.controller';
import { AssistantService } from './assistant.service';

@Module({
  imports: [
    ThemesModule,
    ClusterModule,
    DockerModule,
    EncryptionModule,
    MarketplaceModule,
    TasksModule,
    UserModule,
    AuthModule,
    AgentAccessModule,
    SSEModule,
  ],
  controllers: [AssistantAttachmentsController, AssistantController, AssistantToolsController],
  providers: [AssistantService, AssistantOverview, { provide: APP_INTERCEPTOR, useExisting: AssistantOverview }],
  exports: [AssistantService],
})
export class AssistantModule {}
