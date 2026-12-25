import { isRecord } from '@/common/values';
import { AuthGuard } from '@/modules/auth/auth.guard';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  Headers,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { AnyFilesInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { createFormat, resolveTemplate, viewText } from '@runtipi/common/schemas/template-view';
import { referenceText } from '@runtipi/common/schemas/theme/reference';
import { data as valueShapes, lists as listShapes } from '@runtipi/common/schemas/theme/registry';
import { sampleScope } from '@runtipi/common/schemas/widget-preview';
import { isWidgetSource, sourceInfo, type WidgetContent, widgetSources } from '@runtipi/common/schemas/widgets';
import { type } from 'arktype';
import type { Request, Response } from 'express';
import { OwnSourcesService } from './own-sources.service';
import { checkWidget, contentOf, type WidgetFiles, widgetFolderLimits, WidgetLibraryService } from './widget-library.service';
import { WidgetPlacesService } from './widget-places.service';
import { WidgetSourcesService } from './widget-sources.service';
import { WidgetApproverGuard, WidgetAuthorGuard } from './widgets.guard';

const textFiles = type({ files: type({ '[string]': 'string' }), 'replaces?': 'string', 'onlyNew?': 'boolean' }).onUndeclaredKey('reject');
const approval = type({ digest: /^[a-f0-9]{64}$/, 'app?': 'string <= 200', 'place?': 'string <= 200', 'secret?': 'string <= 2000' }).onUndeclaredKey(
  'reject',
);
/** A folder is sent as one form field per file, named after its path. That also carries pictures. */
const folder = AnyFilesInterceptor({
  limits: { fileSize: widgetFolderLimits.bytes, files: widgetFolderLimits.files, parts: widgetFolderLimits.files, fields: 0, fieldNameSize: 200 },
});
type Upload = { fieldname: string; buffer: Buffer };

function person(request: Request) {
  if (!request.user?.id) throw new UnauthorizedException();
  return { id: request.user.id, operator: request.user.operator === true };
}
const versionOf = (request: Request, version?: string) => {
  if (version !== 'draft') return 'active' as const;
  if (!person(request).operator) throw new ForbiddenException('Only operators can look at drafts.');
  return 'draft' as const;
};

/** What a widget says with made-up values, in each of its sizes. */
export const previewText = (content: WidgetContent) =>
  Object.fromEntries(
    content.manifest.sizes.map((size) => [
      size,
      viewText(resolveTemplate(content.nodes, sampleScope(content.manifest, size, Date.now()), createFormat({ hour12: false, locale: 'en' }))),
    ]),
  );

@Controller('widgets')
@UseGuards(AuthGuard)
export class WidgetsController {
  constructor(
    private readonly library: WidgetLibraryService,
    private readonly sources: WidgetSourcesService,
    private readonly own: OwnSourcesService,
    private readonly places: WidgetPlacesService,
  ) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(@Req() request: Request) {
    const { operator } = person(request);
    return { widgets: await this.library.list(operator), manage: operator };
  }

  @Get('sources')
  @Header('Cache-Control', 'private, no-store')
  describeSources() {
    const values: Record<string, object> = valueShapes;
    const lists: Record<string, object> = listShapes;
    const pick = (from: Record<string, object>, names: readonly string[]) =>
      Object.fromEntries(names.flatMap((name) => (Object.hasOwn(from, name) ? [[name, from[name]]] : [])));
    return {
      sources: Object.keys(widgetSources)
        .filter(isWidgetSource)
        .map((name) => {
          const { label, every, operator, names } = sourceInfo(name);
          return { name, label, every, operatorsOnly: Boolean(operator), values: pick(values, names), lists: pick(lists, names) };
        }),
    };
  }

  @Get('reference')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  reference() {
    return referenceText();
  }

  @Get('sources/:name')
  @Header('Cache-Control', 'private, no-store')
  readSource(@Req() request: Request, @Param('name') name: string) {
    const viewer = person(request);
    if (!isWidgetSource(name) || name === 'viewer') throw new NotFoundException('Orbis has no such widget source.');
    if (sourceInfo(name).operator && !viewer.operator) throw new ForbiddenException('Only operators can see this.');
    return this.sources.read(name, viewer);
  }

  @Get('places')
  @Header('Cache-Control', 'private, no-store')
  readPlaces(@Req() request: Request) {
    return this.places.read(person(request).id);
  }

  @Put('places/:place')
  savePlace(@Req() request: Request, @Param('place') place: string, @Body() body: unknown, @Headers('if-match') loaded?: string) {
    return this.places.save(person(request).id, place, body, loaded);
  }

  @Post('check')
  @UseGuards(WidgetAuthorGuard)
  @UseInterceptors(folder)
  async check(@Body() body: unknown, @UploadedFiles() uploads?: Upload[]) {
    const checked = checkWidget(await this.files(body, uploads));
    const content = contentOf(checked);
    return { ok: checked.ok, messages: checked.messages, content, ...(content ? { preview: previewText(content) } : {}) };
  }

  @Post('drafts')
  @UseGuards(WidgetAuthorGuard)
  @UseInterceptors(folder)
  async saveDraft(@Req() request: Request, @Body() body: unknown, @UploadedFiles() uploads?: Upload[]) {
    const replaces = isRecord(body) && typeof body.replaces === 'string' ? body.replaces : undefined;
    const onlyNew = isRecord(body) && body.onlyNew === true;
    return this.library.saveDraft(await this.files(body, uploads), request.dashboardSessionId ? 'person' : 'ai', replaces, onlyNew);
  }

  @Get('drafts/:id')
  @UseGuards(WidgetAuthorGuard)
  @Header('Cache-Control', 'private, no-store')
  review(@Param('id') id: string) {
    return this.library.review(id, (name) => this.own.appsNamed(name));
  }

  @Delete('drafts/:id')
  @UseGuards(WidgetAuthorGuard)
  async discard(@Param('id') id: string) {
    await this.library.discardDraft(id);
    return { discarded: true };
  }

  @Post('drafts/:id/approve')
  @UseGuards(WidgetApproverGuard)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async approve(@Param('id') id: string, @Body() body: unknown) {
    const choice = approval(body);
    if (choice instanceof type.errors) throw new BadRequestException('Look at the draft again, then approve it.');
    const { digest, ...rest } = choice;
    await this.library.approve(id, digest, rest, (name) => this.own.appsNamed(name));
    return { approved: true };
  }

  @Get('own/:id')
  @Header('Cache-Control', 'private, no-store')
  content(@Param('id') id: string) {
    return this.library.content(id);
  }

  @Get('own/:id/data')
  @Header('Cache-Control', 'private, no-store')
  async ownData(@Param('id') id: string, @Query('approval') approval?: string) {
    return { reading: await this.own.read(id, approval) };
  }

  @Get('own/:id/files')
  @UseGuards(WidgetAuthorGuard)
  @Header('Cache-Control', 'private, no-store')
  async readFiles(@Req() request: Request, @Param('id') id: string, @Query('version') version?: string) {
    const { files, digest } = await this.library.files(id, versionOf(request, version));
    return { digest, files: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, bytes.toString('base64')])) };
  }

  @Get('own/:id/files/:digest/*file')
  async asset(
    @Req() request: Request,
    @Res() response: Response,
    @Param('id') id: string,
    @Param('digest') digest: string,
    @Param('file') file: string | string[],
  ) {
    const found = await this.library.asset(id, digest, [file].flat().join('/'), person(request).operator);
    response.set({
      'Content-Type': found.type,
      'Content-Disposition': 'attachment',
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    response.send(found.bytes);
  }

  @Delete('own/:id')
  @UseGuards(WidgetApproverGuard)
  async remove(@Param('id') id: string) {
    await this.library.remove(id);
    this.own.forget(id);
    return { removed: true };
  }

  /** Text alone can come as JSON. Pictures that the widget already has stay then, because JSON cannot carry them. */
  private async files(body: unknown, uploads?: Upload[]): Promise<WidgetFiles> {
    if (uploads?.length) return Object.fromEntries(uploads.map(({ fieldname, buffer }) => [fieldname, buffer]));
    const given = textFiles(isRecord(body) ? body : {});
    if (given instanceof type.errors)
      throw new BadRequestException('Send the files of the widget as { "files": { "widget.json": "...", "template.html": "..." } }.');
    const files: WidgetFiles = Object.fromEntries(Object.entries(given.files).map(([name, text]) => [name, Buffer.from(text)]));
    return { ...(await this.library.assetsLike(files)), ...files };
  }
}
