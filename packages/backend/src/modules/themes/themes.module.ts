import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ThemeCatalogueService } from './theme-catalogue.service';
import { ThemeStoreService } from './theme-store.service';
import { ThemesController } from './themes.controller';

@Module({
  imports: [AuthModule],
  controllers: [ThemesController],
  providers: [ThemeStoreService, ThemeCatalogueService],
  exports: [ThemeStoreService],
})
export class ThemesModule {}
