import { SSEModule } from '@/core/sse/sse.module';
import { Module } from '@nestjs/common';
import { AgentAccessModule } from '../agent-access/agent-access.module';
import { AuthModule } from '../auth/auth.module';
import { AssistantController } from './assistant.controller';
import { AssistantService } from './assistant.service';

@Module({
  imports: [AuthModule, AgentAccessModule, SSEModule],
  controllers: [AssistantController],
  providers: [AssistantService],
  exports: [AssistantService],
})
export class AssistantModule {}
