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

/** Only a person signed in through the dashboard decides what runs and which address Orbis asks, never an AI app itself. */
@Injectable()
export class WidgetApproverGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    if (request.authMethod !== 'session' || !request.dashboardSessionId || request.user?.operator !== true)
      throw new ForbiddenException('A person has to do this. Sign in to Orbis in a browser as an operator.');
    return true;
  }
}
