import { type CanActivate, type ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import type { Request } from 'express';

/** Checking changes nothing, so an AI app that an operator let in may do it too. */
@Injectable()
export class ThemeAuthorGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    if (request.authMethod !== 'session' || request.user?.operator !== true)
      throw new ForbiddenException('Sign in to Orbis as an operator to check a theme.');
    return true;
  }
}

/** What other people see is decided by a person at the dashboard, never by an AI app itself. */
@Injectable()
export class ThemeManagerGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    if (request.authMethod !== 'session' || !request.dashboardSessionId || request.user?.operator !== true)
      throw new ForbiddenException('Only an operator who is signed in to Orbis can do this.');
    return true;
  }
}

@Injectable()
export class ThemeLocalGuard extends ThemeManagerGuard {
  override canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    if (request.authMethod === 'session' && request.user?.operator === true && request.agent?.fullControl) return true;
    return super.canActivate(context);
  }
}

/** Only an AI app that a person allowed to publish asks. A person decides and publishes without asking anybody. */
@Injectable()
export class ThemeRequestGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    if (request.authMethod !== 'session' || request.user?.operator !== true || !request.agent?.rights.includes('publish-themes'))
      throw new ForbiddenException('A person has to allow this AI app to publish themes first.');
    return true;
  }
}
