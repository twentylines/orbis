import {
  type ArgumentsHost,
  Body,
  BadRequestException,
  Catch,
  Controller,
  type ExceptionFilter,
  Get,
  Header,
  HttpCode,
  HttpException,
  Param,
  Post,
  Req,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { isRecord } from '@/common/values';
import { AuthGuard } from '../auth/auth.guard';
import { HostUpdatesGuard } from '../host-updates/host-updates.guard';
import { requestFields } from '../host-transfer/receiver-request.types';
import { ClusterIngress } from './cluster-peer.controller';
import { ClusterPairingService } from './cluster-pairing.service';
import { ClusterTailnetService } from './cluster-tailnet.service';

function pairingInput(request: Request, body: unknown) {
  request.body = {};
  if (!isRecord(body)) throw new BadRequestException('Provide only the requested pairing details.');
  const input = { ...body };
  for (const key of Object.keys(body)) delete body[key];
  return input;
}

@Catch()
export class ClusterPairingExceptionFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    const status = error instanceof HttpException ? error.getStatus() : 503;
    response.status(status).json({
      statusCode: status,
      message: error instanceof HttpException && status < 500 ? error.message : 'Pairing was not confirmed. Check the server address and connection.',
    });
  }
}

@Controller('cluster/pairing/requests')
@UseFilters(ClusterPairingExceptionFilter)
@UseGuards(AuthGuard, HostUpdatesGuard)
export class ClusterPairingController {
  constructor(
    private readonly pairing: ClusterPairingService,
    private readonly ingress: ClusterIngress,
  ) {}

  private async actor(request: Request) {
    if (!request.agent?.privateLan) await this.ingress.address(request, true);
    return this.pairing.owner(request.user?.id ?? 0);
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  async list(@Req() request: Request) {
    return this.pairing.list(await this.actor(request));
  }

  @Get('tailnet')
  @Header('Cache-Control', 'no-store')
  async tailnet(@Req() request: Request) {
    await this.actor(request);
    return { version: 1, servers: await this.pairing.tailnet() };
  }

  @Post()
  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  async create(@Req() request: Request, @Body() body: unknown) {
    const input = pairingInput(request, body);
    return this.pairing.create(await this.actor(request), input);
  }

  @Post('incoming/:id/approve')
  @HttpCode(202)
  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  async approve(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const input = pairingInput(request, body);
    return this.pairing.decide(id, await this.actor(request), input, true);
  }

  @Post('incoming/:id/reject')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  async reject(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const input = pairingInput(request, body);
    return this.pairing.decide(id, await this.actor(request), input, false);
  }

  @Post('outgoing/:id/approve')
  @HttpCode(202)
  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  async confirm(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    return this.pairing.approve(id, await this.actor(request), body);
  }

  @Post('outgoing/:id/unlock')
  @HttpCode(202)
  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  async unlock(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const input = pairingInput(request, body);
    return this.pairing.unlock(id, await this.actor(request), input);
  }

  @Post(':direction/:id/cancel')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  async cancel(@Req() request: Request, @Param('direction') direction: string, @Param('id') id: string, @Body() body: unknown) {
    requestFields(body, []);
    if (direction !== 'incoming' && direction !== 'outgoing') throw new BadRequestException('Choose an incoming or outgoing request.');
    return this.pairing.cancel(id, await this.actor(request), direction === 'incoming');
  }
}

@Controller('cluster/pairing/peer')
@UseFilters(ClusterPairingExceptionFilter)
export class ClusterPairingPeerController {
  constructor(
    private readonly pairing: ClusterPairingService,
    private readonly ingress: ClusterIngress,
    private readonly tailnet: ClusterTailnetService,
  ) {}

  @Post('request')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  async request(@Req() request: Request, @Body() body: unknown) {
    return this.pairing.request(body, await this.ingress.address(request));
  }

  @Post('reveal')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  async reveal(@Req() request: Request, @Body() body: unknown) {
    return this.pairing.reveal(body, await this.ingress.address(request));
  }

  @Post('hello')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  async hello(@Req() request: Request, @Body() body: unknown) {
    requestFields(body, ['version']);
    await this.ingress.address(request);
    return this.tailnet.greet();
  }

  @Post('allow')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  async allow(@Req() request: Request, @Body() body: unknown) {
    return this.pairing.allow(body, await this.ingress.address(request));
  }

  @Post('recover')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  async recover(@Req() request: Request, @Body() body: unknown) {
    return this.pairing.recover(body, await this.ingress.address(request));
  }

  @Post(':action')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  async control(@Req() request: Request, @Param('action') action: string, @Body() body: unknown) {
    if (action !== 'status' && action !== 'cancel' && action !== 'confirm') throw new BadRequestException();
    return this.pairing.control(action, body, await this.ingress.address(request));
  }
}
