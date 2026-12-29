import { Controller, Get, Query, ServiceUnavailableException, UseGuards, HttpException } from '@nestjs/common';
import { AuthGuard } from '../auth/auth.guard';
import { AppReleaseNotesService } from './app-release-notes.service';

@Controller('system')
export class AppReleaseNotesController {
  constructor(private readonly notes: AppReleaseNotesService) {}

  @UseGuards(AuthGuard)
  @Get('/app-release-notes')
  async read(@Query('source') source: unknown, @Query('version') version: unknown) {
    try {
      return await this.notes.read(source, version);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException('The changelog could not be read from GitHub. Try again later.');
    }
  }
}
