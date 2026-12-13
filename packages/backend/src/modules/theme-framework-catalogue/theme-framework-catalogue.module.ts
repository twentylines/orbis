import { Module } from '@nestjs/common';
import { ThemeFrameworkCatalogueController } from './theme-framework-catalogue.controller';
import { ThemeFrameworkCatalogueService } from './theme-framework-catalogue.service';
import { ThemeFrameworkInstallController } from './theme-framework-install.controller';
import { ThemeFrameworkInstallService } from './theme-framework-install.service';

@Module({
  controllers: [ThemeFrameworkCatalogueController, ThemeFrameworkInstallController],
  providers: [ThemeFrameworkCatalogueService, ThemeFrameworkInstallService],
  exports: [ThemeFrameworkInstallService],
})
export class ThemeFrameworkCatalogueModule {}
