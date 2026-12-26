import { castAppUrn } from '@/common/helpers/app-helpers';
import { TranslatableError } from '@/common/error/translatable-error';
import { BadRequestException, Body, Controller, Delete, Get, NotFoundException, Param, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ApiResponse } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import { AppStoreService } from '../app-stores/app-store.service';
import { AuthGuard } from '../auth/auth.guard';
import {
  AllAppStoresDto,
  AppSourcesDto,
  AppStoreDto,
  CreateAppStoreBodyDto,
  PullDto,
  SearchAppsDto,
  SearchAppsQueryDto,
  UpdateAppStoreBodyDto,
  UpdateAppStoreDto,
} from './dto/marketplace.dto';
import { MarketplaceService } from './marketplace.service';

@Controller('marketplace')
export class MarketplaceController {
  constructor(
    private readonly marketplaceService: MarketplaceService,
    private readonly appStoreService: AppStoreService,
  ) {}

  @Get('apps/search')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: SearchAppsDto })
  async searchApps(@Query() query: SearchAppsQueryDto) {
    const { search, pageSize, cursor, category, storeId } = query;

    const size = pageSize ? Number(pageSize) : 24;
    if (Number.isNaN(size) || size <= 0) {
      throw new BadRequestException('Invalid pageSize');
    }
    const res = await this.marketplaceService.searchApps({ search, pageSize: size, cursor, category, storeId });

    return SearchAppsDto.parse(res, { reportOnly: true });
  }

  @Get('apps/:urn/sources')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: AppSourcesDto })
  async getAppSources(@Param('urn') urn: string) {
    return AppSourcesDto.parse({ sources: await this.marketplaceService.getAppSources(castAppUrn(urn)) }, { reportOnly: true });
  }

  @Get('apps/:urn/image')
  @SkipThrottle()
  async getImage(@Param('urn') urn: string, @Res() res: Response) {
    const { image, etag, contentType, remoteUrl } = await this.marketplaceService.getAppImage(castAppUrn(urn));

    if (!image && !remoteUrl) throw new NotFoundException('App image not found');

    res.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800, stale-if-error=604800');
    if (remoteUrl) return res.redirect(302, remoteUrl);

    res.set({
      'Content-Type': contentType ?? 'image/jpeg',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    if (etag) {
      res.set('ETag', etag);
      if (res.req.fresh) {
        res.removeHeader('Content-Type');
        return res.status(304).end();
      }
    }
    return res.send(image);
  }

  @Post('pull')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: PullDto })
  async pullAppStores() {
    const res = await this.appStoreService.pullRepositories();
    await this.marketplaceService.initialize({ refreshRepositories: false });
    if (!res.success) throw new TranslatableError('APP_STORE_REFRESH_ERROR', { stores: res.message });
    return PullDto.parse({ success: true }, { reportOnly: true });
  }

  @Post('create')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: AppStoreDto })
  async createAppStore(@Body() body: CreateAppStoreBodyDto) {
    const appStore = await this.appStoreService.createAppStore(body);
    await this.marketplaceService.initialize({ refreshRepositories: false });

    return AppStoreDto.parse(appStore, { reportOnly: true });
  }

  @Get('all')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: AllAppStoresDto })
  async getAllAppStores() {
    const appStores = await this.appStoreService.getAllAppStores();

    return AllAppStoresDto.parse({ appStores }, { reportOnly: true });
  }

  @Get('enabled')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: AllAppStoresDto })
  async getEnabledAppStores() {
    const appStores = await this.appStoreService.getEnabledAppStores();

    return AllAppStoresDto.parse({ appStores }, { reportOnly: true });
  }

  @Patch(':id')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: UpdateAppStoreDto })
  async updateAppStore(@Param('id') id: string, @Body() body: UpdateAppStoreBodyDto) {
    await this.appStoreService.updateAppStore(id, body);
    await this.marketplaceService.initialize({ refreshRepositories: false });

    return UpdateAppStoreDto.parse({ success: true }, { reportOnly: true });
  }

  @Delete(':id')
  @UseGuards(AuthGuard)
  async deleteAppStore(@Param('id') id: string) {
    await this.appStoreService.deleteAppStore(id);
    await this.marketplaceService.initialize({ refreshRepositories: false });

    return { success: true };
  }
}
