import { isRecord } from '@/common/values';
import { FORWARD_AUTH_COOKIE_NAME } from '@/common/constants';
import { CacheService } from '@/core/cache/cache.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { Injectable, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import jsonwebtoken from 'jsonwebtoken';
import { UserRepository } from '../user/user.repository';
import { forwardedAuthOrigin, forwardAuthSessionMatches, parseForwardAuthSession } from './forward-auth-target';
import { getRequestOrigin } from './auth.guard';
import { readBrowserSession, readForwardAuthAccount } from './browser-session';
import { agentTickets } from '../agent-access/agent-tickets';
import { nativeDownloadField, nativeDownloadRequestPath, nativeDownloadRequiresOperator, nativeDownloadTickets } from './native-download-ticket';

@Injectable()
export class AuthMiddleware implements NestMiddleware {
  constructor(
    private readonly cache: CacheService,
    private readonly config: ConfigurationService,
    private readonly userRepository: UserRepository,
  ) {}

  private isTraefikAuthRequest(req: Request) {
    return [req.path, req.originalUrl, req.url].some((url) => url?.split('?')[0]?.endsWith('/auth/traefik'));
  }

  private async useBackupDownloadTicket(req: Request, downloadPath: string) {
    const origin = getRequestOrigin(req);
    if (!origin) return;
    if (req.headers.origin === undefined) {
      try {
        if (!req.headers.referer || new URL(req.headers.referer).origin !== origin) return;
      } catch {
        return;
      }
    } else if (req.headers.origin !== origin) {
      return;
    }
    const grant = nativeDownloadTickets.consume(req.body[nativeDownloadField], origin, downloadPath);
    delete req.body[nativeDownloadField];
    if (!grant || this.cache.get(`session:${grant.sessionId}`) !== String(grant.userId)) return;
    const user = await this.userRepository.getUserDtoById(grant.userId);
    if (!user || (nativeDownloadRequiresOperator(downloadPath) && !user.operator)) return;
    req.user = user;
    req.authMethod = 'session';
    req.dashboardSessionId = grant.sessionId;
    req.nativeDownloadAuthorized = true;
  }

  async use(req: Request, _: Response, next: NextFunction) {
    const forwardAuthSessionId = req.cookies[FORWARD_AUTH_COOKIE_NAME];
    const bearerToken = req.headers.authorization;
    const isTraefikAuthRequest = this.isTraefikAuthRequest(req);

    const downloadPath = req.method === 'POST' ? nativeDownloadRequestPath(req.originalUrl) : undefined;
    if (downloadPath && isRecord(req.body) && Object.hasOwn(req.body, nativeDownloadField)) {
      await this.useBackupDownloadTicket(req, downloadPath);
      return next();
    }

    if (forwardAuthSessionId && isTraefikAuthRequest) {
      const forwardAuthSession = parseForwardAuthSession(this.cache.get(`forward-auth-session:${forwardAuthSessionId}`));
      const target = forwardedAuthOrigin(req.headers['x-forwarded-host'], req.headers['x-forwarded-proto']);
      const userId =
        forwardAuthSession && target && forwardAuthSessionMatches(forwardAuthSession, target)
          ? readForwardAuthAccount(this.cache, forwardAuthSession.sessionId)
          : undefined;

      if (userId !== undefined) {
        const user = await this.userRepository.getUserDtoById(userId);
        req.user = user;
        req.authMethod = 'forward-auth';
      }

      return next();
    }

    if (bearerToken && /^OrbisSession(?:\s|$)/i.test(bearerToken)) {
      if (!isTraefikAuthRequest) {
        const session = readBrowserSession(this.cache, bearerToken, getRequestOrigin(req));
        if (session) {
          const user = await this.userRepository.getUserDtoById(session.userId);
          if (user) {
            req.user = user;
            req.authMethod = 'session';
            req.dashboardSessionId = session.sessionId;
          }
        }
      }
      return next();
    }

    if (bearerToken?.startsWith('OrbisAgent ')) {
      const ticket = isTraefikAuthRequest ? undefined : agentTickets.consume(bearerToken, req.method, req.originalUrl);
      const user = ticket && (await this.userRepository.getUserDtoById(ticket.userId));
      if (user?.operator && ticket) {
        const { dashboard, ...agent } = ticket.agent;
        if (dashboard && this.cache.get(`session:${dashboard.sessionId}`) !== String(user.id)) return next();
        req.user = user;
        req.authMethod = 'session';
        if (dashboard) req.dashboardSessionId = dashboard.sessionId;
        req.agent = { ...agent, privateLan: dashboard?.privateLan };
      }
      return next();
    }

    if (bearerToken) {
      const token = /^Bearer ([A-Za-z0-9_.-]+)$/i.exec(bearerToken)?.[1];

      if (!token) {
        return next();
      }

      const cliSecret = this.config.get('cliSecret');
      if (!cliSecret) return next();

      try {
        const payload = jsonwebtoken.verify(token, cliSecret, { algorithms: ['HS256'] });
        if (typeof payload === 'object' && payload.sub === 'cli') {
          const user = await this.userRepository.getFirstOperator();
          if (user?.operator) {
            req.user = user;
            req.authMethod = 'cli';
          }
        }

        return next();
      } catch (_error) {
        return next();
      }
    }

    return next();
  }
}
