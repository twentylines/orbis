import { type CanActivate, type ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import type { Request } from 'express';

/** Drafts change nothing for anybody, so an AI app that an operator let in may write them too. */
@Injectable()
export class WidgetAuthorGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    if (request.authMethod !== 'session' || request.user?.operator !== true)
      throw new ForbiddenException('Sign in to Orbis as an operator to work on widgets.');
    return true;
  }
}

@Injectable()
export class WidgetApproverGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    if (request.authMethod !== 'session' || (!request.dashboardSessionId && !request.agent?.fullControl) || request.user?.operator !== true)
      throw new ForbiddenException('Sign in to Orbis as an operator or use a Full Control connection.');
    return true;
  }
}
