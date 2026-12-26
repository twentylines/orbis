import { ClusterModule } from '../cluster/cluster.module';
import { McpOperations } from './mcp-operations';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { DockerModule } from '../docker/docker.module';
import { I18nModule } from '../i18n/i18n.module';
import { UserModule } from '../user/user.module';
import { AgentAccessController } from './agent-access.controller';
import { AgentKeysService } from './agent-keys.service';
import { McpController } from './mcp.controller';
import { LookHistory } from './look-history';
import { McpService } from './mcp.service';

@Module({
  imports: [ClusterModule, AuthModule, UserModule, DockerModule, I18nModule],
  controllers: [AgentAccessController, McpController],
  providers: [LookHistory, McpOperations, AgentKeysService, McpService],
  exports: [McpService],
})
export class AgentAccessModule {}
