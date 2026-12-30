import { randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import {
  BadRequestException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  NotFoundException,
  Param,
  PayloadTooLargeException,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { assistantUploads } from '@runtipi/common/schemas/assistant';
import type { Request, Response } from 'express';
import { CacheService } from '@/core/cache/cache.service';
import { requirePerson } from '../agent-access/agent-access.controller';
import { AuthGuard, getRequestOrigin } from '../auth/auth.guard';
import { readForwardAuthAccount } from '../auth/browser-session';
import { AssistantService } from './assistant.service';
import { byteRange, fileName } from './assistant-attachments';

const person = (req: Request) => {
  if (req.agent) throw new ForbiddenException();
  return requirePerson(req, 'use files');
};
const cookie = (id: string) => `orbis-file-${id}`;

@ApiExcludeController()
@Controller('assistant/files')
export class AssistantAttachmentsController {
  constructor(
    private readonly assistant: AssistantService,
    private readonly cache: CacheService,
  ) {}

  @Post()
  @UseGuards(AuthGuard)
  async upload(@Req() req: Request) {
    const user = person(req);
    if (!(await this.assistant.isEnabled())) throw new ForbiddenException();
    if (!req.is('application/octet-stream')) throw new BadRequestException('Send the file as binary data.');
    if (Number(req.headers['content-length']) > assistantUploads.bytes) throw new PayloadTooLargeException('This file is too large.');
    return this.assistant.files.store(user, fileName(req.query.name), req.iterator({ destroyOnReturn: false }));
  }

  @Delete(':id')
  @UseGuards(AuthGuard)
  async discard(@Req() req: Request, @Param('id') id: string) {
    await this.assistant.files.discard(person(req), id);
    return { removed: true };
  }

  @Get(':id/picture')
  @UseGuards(AuthGuard)
  picture(@Req() req: Request, @Res() res: Response, @Param('id') id: string) {
    return this.send(req, res, id, person(req), true);
  }

  @Post(':id/open')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(AuthGuard)
  async open(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Param('id') id: string) {
    const user = person(req);
    const origin = getRequestOrigin(req);
    if (!origin || !req.dashboardSessionId) throw new ForbiddenException();
    await this.assistant.files.find(user, id);
    const proof = randomBytes(32).toString('base64url');
    const url = this.assistant.files.link(user, id, origin, { session: req.dashboardSessionId, proof });
    res.cookie(cookie(id), proof, {
      httpOnly: true,
      secure: origin.startsWith('https:'),
      sameSite: 'strict',
      maxAge: 600000,
      path: url.split('?')[0],
    });
    return { url };
  }

  @Get(':id/download')
  async download(@Req() req: Request, @Res() res: Response, @Param('id') id: string) {
    const user = await this.assistant.files.redeem(
      id,
      getRequestOrigin(req),
      req.query.ticket,
      req.cookies?.[cookie(id)],
      (session, user) => readForwardAuthAccount(this.cache, session) === user,
    );
    return this.send(req, res, id, user, false);
  }

  private async send(req: Request, res: Response, id: string, user: number, picture: boolean) {
    const { file, handle, mime } = await this.assistant.files.open(user, id);
    try {
      if (picture && (!mime || file.kind !== 'image')) throw new NotFoundException('This file is not a picture.');
      res.set({
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Accept-Ranges': 'bytes',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      });
      const range = byteRange(req.headers.range, file.size);
      if (!range) return res.status(416).set('Content-Range', `bytes */${file.size}`).end();
      if (req.headers.range) res.status(206).set('Content-Range', `bytes ${range.start}-${range.end}/${file.size}`);
      if (!picture) {
        const ascii = file.name.replace(/[^a-zA-Z0-9 ._-]/g, '_');
        const encoded = encodeURIComponent(file.name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
        res.set('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`);
      }
      res.set('Content-Type', picture && mime ? mime : 'application/octet-stream');
      res.set('Content-Length', String(range.end - range.start + 1));
      if (!file.size || req.method === 'HEAD') return res.end();
      await pipeline(handle.createReadStream({ ...range, autoClose: false }), res);
    } finally {
      await handle.close();
    }
  }
}
