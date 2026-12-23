import { Body, Controller, HttpCode, Post, Req, Res, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import { backupOperator } from '../system-backups/backup-access';
import { TransferIngress } from './transfer-ingress';
import { assertPrivateCertificateInspection, inspectPublicCertificate } from './transfer-certificate-inspection';

@Controller('system-backups/transfers')
export class HostTransferController {
  constructor(private readonly ingress: TransferIngress) {}

  @Post('certificates/fingerprint')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  @Throttle({ default: { limit: 4, ttl: 60_000 } })
  async certificateFingerprint(@Req() request: Request, @Body() body: unknown, @Res({ passthrough: true }) response: Response) {
    backupOperator(request);
    const forwarded = request.headers['x-forwarded-for'] !== undefined || request.headers['x-forwarded-proto'] !== undefined;
    const proxies = forwarded ? await this.ingress.addresses(request.socket.remoteAddress ?? '') : [];
    assertPrivateCertificateInspection(request, proxies);
    response.setHeader('Cache-Control', 'no-store');
    return inspectPublicCertificate(body);
  }
}
