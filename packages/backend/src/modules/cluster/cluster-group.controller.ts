import { Body, Controller, Param, Put, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import type { ClusterChange, ClusterAssistantAccess } from '@runtipi/common/schemas/cluster';
import { AuthGuard } from '../auth/auth.guard';
import { requirePerson } from '../agent-access/agent-access.controller';
import { HostUpdatesGuard } from '../host-updates/host-updates.guard';
import { ClusterGroupService } from './cluster-group.service';

@Controller('cluster')
@UseGuards(AuthGuard, HostUpdatesGuard)
export class ClusterGroupController {
  constructor(private readonly group: ClusterGroupService) {}

  @Put('arrangement')
  change(@Req() request: Request, @Body() body: ClusterChange) {
    return this.group.change(requirePerson(request, 'change the group'), body);
  }

  @Put('separate')
  separate(@Req() request: Request, @Body() body: { separate?: unknown }) {
    return this.group.separate(requirePerson(request, 'change what the servers share'), body?.separate);
  }

  @Put('address')
  address(@Req() request: Request, @Body() body: Record<string, unknown>) {
    return this.group.address(requirePerson(request, 'set this server address'), body);
  }

  @Put('servers/:id/assistant')
  access(@Req() request: Request, @Param('id') id: string, @Body() body: ClusterAssistantAccess) {
    return this.group.access(requirePerson(request, 'allow the assistant'), id, body?.assistantFrom);
  }
}
