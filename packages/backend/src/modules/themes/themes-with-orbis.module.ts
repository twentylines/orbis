import { Module } from '@nestjs/common';
import { HostUpdatesModule } from '../host-updates/host-updates.module';
import { ThemesModule } from './themes.module';
import { ThemesWithOrbisService } from './themes-with-orbis.service';

@Module({ imports: [HostUpdatesModule, ThemesModule], providers: [ThemesWithOrbisService] })
export class ThemesWithOrbisModule {}
