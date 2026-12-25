import { BadRequestException, createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import type { AppInstallation } from './app-lifecycle.service';

export const INSTALLATION_HEADER = 'x-orbis-installation';

/** Which installation of the app a request is meant for. A request that does not say it is meant for the one that is there. */
export const MeantInstallation = createParamDecorator((_data: unknown, context: ExecutionContext): AppInstallation | undefined => {
  const given = context.switchToHttp().getRequest<Request>().headers[INSTALLATION_HEADER];
  if (given === undefined) return undefined;
  const [, id, createdAt] = /^(\d{1,15})-(\d{1,15})$/.exec(String(given)) ?? [];
  if (!id || !createdAt) throw new BadRequestException('Invalid installation.');
  return { id: Number(id), createdAt: Number(createdAt) };
});
