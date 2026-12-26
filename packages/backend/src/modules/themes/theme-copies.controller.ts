import type { Request } from 'express';
import { previewPicture } from '../desktop-preferences/wallpaper-search';
import { SHA256, UUID_V4 } from '@/common/values';
import { AuthGuard } from '@/modules/auth/auth.guard';
import { BadRequestException, Body, Controller, Get, Header, HttpCode, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { type } from 'arktype';
import { paletteChangeSchema } from '../desktop-preferences/own-colours.schema';
import { ThemeCopiesService } from './theme-copies.service';
import { ThemeLocalGuard } from './themes.guard';

const scheme = type('0 < string <= 60 | null');
const copySchema = type({
  'scheme?': scheme,
  'undoCopy?': UUID_V4,
  'as?': '0 < string <= 60',
  'name?': '0 < string <= 60',
  'image?': SHA256,
  'digest?': SHA256,
}).onUndeclaredKey('reject');
const coloursSchema = type({ colours: paletteChangeSchema, 'digest?': SHA256 }).onUndeclaredKey('reject');

@Controller('themes')
@UseGuards(AuthGuard)
export class ThemeCopiesController {
  constructor(private readonly copies: ThemeCopiesService) {}

  @Get(':id/colours')
  @Header('Cache-Control', 'private, no-store')
  colours(@Param('id') id: string, @Query('scheme') scheme?: string) {
    return this.copies.colours(id, scheme || null);
  }

  @Post(':id/copy')
  @UseGuards(ThemeLocalGuard)
  @HttpCode(200)
  copy(@Param('id') id: string, @Body() body: unknown, @Req() request: Request) {
    const given = copySchema(body ?? {});
    if (given instanceof type.errors) throw new BadRequestException('Name one of the colour schemes of this theme, or none.');
    const picture = given.image && request.user?.id ? previewPicture(request.user.id, given.image) : undefined;
    if (given.image && !picture) throw new BadRequestException('This wallpaper preview expired. Search again.');
    return this.copies.copy(id, given.scheme ?? null, given, picture);
  }

  @Put(':id/colours')
  @UseGuards(ThemeLocalGuard)
  recolour(@Param('id') id: string, @Body() body: unknown) {
    const given = coloursSchema(body);
    if (given instanceof type.errors) throw new BadRequestException(given.summary);
    return this.copies.recolour(id, given.colours, given.digest);
  }
}
