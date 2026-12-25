import { AuthGuard } from '@/modules/auth/auth.guard';
import {
  type ArgumentsHost,
  BadRequestException,
  Catch,
  Controller,
  Delete,
  type ExceptionFilter,
  Get,
  Header,
  Param,
  PayloadTooLargeException,
  Put,
  Req,
  Res,
  UnauthorizedException,
  UploadedFile,
  UseFilters,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { harmless } from './harmless';
import { maximumSound } from './sound-file';
import { type OwnSound, ThemeSoundsService } from './theme-sounds.service';

function person(request: Request) {
  if (!request.user?.id) throw new UnauthorizedException();
  return request.user.id;
}
const shown = ({ digest, ...sound }: OwnSound) => ({ ...sound, url: `/api/themes/sounds/files/${digest}` });

@Catch(PayloadTooLargeException)
class TooLarge implements ExceptionFilter {
  catch(_error: unknown, host: ArgumentsHost) {
    const message = `This file is larger than ${maximumSound / 1024 / 1024} MB. Use a smaller one, for example an MP3.`;
    host.switchToHttp().getResponse<Response>().status(413).json({ statusCode: 413, message });
  }
}

/** The sounds an account chose for itself. Everybody only reaches their own. */
@Controller('themes/sounds')
@UseGuards(AuthGuard)
export class ThemeSoundsController {
  constructor(private readonly sounds: ThemeSoundsService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(@Req() request: Request) {
    const own = await this.sounds.list(person(request));
    return { sounds: Object.fromEntries(Object.entries(own).map(([event, sound]) => [event, shown(sound)])) };
  }

  @Get('files/:digest')
  async file(@Req() request: Request, @Res() response: Response, @Param('digest') digest: string) {
    const { bytes, type } = await this.sounds.read(person(request), digest);
    response.set({ ...harmless, 'Content-Type': type, 'Cache-Control': 'private, no-cache' });
    response.send(bytes);
  }

  @Put(':event')
  @UseFilters(TooLarge)
  @UseInterceptors(FileInterceptor('sound', { limits: { fileSize: maximumSound, files: 1, fields: 0, parts: 2 }, defParamCharset: 'utf8' }))
  async put(@Req() request: Request, @Param('event') event: string, @UploadedFile() file?: { buffer: Buffer; originalname: string }) {
    if (!file?.buffer) throw new BadRequestException('Choose a WAV, MP3 or OGG file.');
    return { sound: shown(await this.sounds.put(person(request), event, file.originalname, file.buffer)) };
  }

  @Delete(':event')
  async remove(@Req() request: Request, @Param('event') event: string) {
    await this.sounds.remove(person(request), event);
    return { removed: true };
  }
}
