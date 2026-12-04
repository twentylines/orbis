import crypto from 'node:crypto';
import { FORWARD_AUTH_COOKIE_NAME, SESSION_COOKIE_MAX_AGE, SESSION_COOKIE_NAME } from '@/common/constants';
import { TranslatableError } from '@/common/error/translatable-error';
import { CacheService } from '@/core/cache/cache.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Optional,
  Patch,
  Post,
  Put,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { AuthGuard, getRequestOrigin } from './auth.guard';
import { AuthService } from './auth.service';
import { BROWSER_SESSION_RESPONSE_HEADER, BROWSER_SESSION_TRANSPORT, BROWSER_SESSION_TRANSPORT_HEADER } from './browser-session';
import { nativeDownloadPath, nativeDownloadRequiresOperator, nativeDownloadTickets } from './native-download-ticket';
import { PasskeyService, PASSKEY_COOKIE, PASSKEY_TTL } from './passkey.service';
import {
  ChangePasswordBody,
  ChangeUsernameBody,
  DisableTotpBody,
  GetTotpUriBody,
  GetTotpUriDto,
  ForwardAuthBody,
  LoginBody,
  LoginDto,
  RegisterBody,
  RegisterDto,
  ResetPasswordBody,
  ResetPasswordDto,
  SetupTotpBody,
  VerifyTotpBody,
} from './dto/auth.dto';
import { ApiExcludeEndpoint, ApiResponse } from '@nestjs/swagger';
import { PlatformAccessService } from '../platform-access/platform-access.service';
import {
  forwardedAuthOrigin,
  forwardAuthSessionMatches,
  isTailnetHost,
  parseForwardAuthSession,
  parseForwardAuthUrl,
  type ForwardAuthSession,
} from './forward-auth-target';

const AUTH_THROTTLE_TTL = 60_000;
const AUTH_THROTTLE_LIMIT = 20;
const FORWARD_AUTH_SESSION_EXPIRATION = SESSION_COOKIE_MAX_AGE / 1000;
const FORWARD_AUTH_GRANT_EXPIRATION = 60;
const FORWARD_AUTH_GRANT_PARAM = 'runtipi_forward_auth';

const forwardAuthSessionKey = (id: string) => `forward-auth-session:${id}`;
const forwardAuthGrantKey = (id: string) => `forward-auth-grant:${id}`;
const forwardAuthSessionIndexKey = (sessionId: string, type: 'grant' | 'session', id: string) => `forward-auth-by-session:${sessionId}:${type}:${id}`;

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly logger: LoggerService,
    private readonly config: ConfigurationService,
    private readonly cache: CacheService,
    private readonly passkeys: PasskeyService,
    @Optional() private readonly platformAccess?: PlatformAccessService,
  ) {}

  @Post('native-download-ticket')
  @ApiExcludeEndpoint()
  @UseGuards(AuthGuard)
  @Throttle({ default: { limit: 10, ttl: AUTH_THROTTLE_TTL } })
  issueNativeDownloadTicket(@Req() request: Request, @Body() body: unknown, @Res({ passthrough: true }) response: Response) {
    const origin = getRequestOrigin(request);
    if (!origin || request.authMethod !== 'session' || !request.dashboardSessionId || !request.user) throw new ForbiddenException();
    const path = nativeDownloadPath(body);
    if (!path) throw new BadRequestException('Choose a valid backup download.');
    if (nativeDownloadRequiresOperator(path) && !request.user.operator) throw new ForbiddenException();
    const ticket = nativeDownloadTickets.issue({ origin, path, userId: request.user.id, sessionId: request.dashboardSessionId });
    if (!ticket) throw new ServiceUnavailableException('Downloads are busy. Try again shortly.');
    response.setHeader('Cache-Control', 'no-store');
    return { ticket };
  }

  private getRequestHost(req: Request) {
    const host = (req.headers['x-forwarded-host'] as string | undefined) ?? req.headers.host;
    return host?.split(',')[0]?.trim().split(':')[0]?.toLowerCase();
  }

  private async createForwardAuthRedirectUrl(sessionId: string, req: Request, redirectUrl: string) {
    const host = this.getRequestHost(req);
    const url = parseForwardAuthUrl(redirectUrl);
    if (!host || !url) return null;
    const forwardAuthSession: ForwardAuthSession = { sessionId, host: url.hostname };
    if (isTailnetHost(host) || isTailnetHost(url.hostname)) {
      if (url.protocol !== 'https:' || !isTailnetHost(url.hostname)) return null;
      const route = await this.platformAccess?.privateAppRoute(url.origin);
      if (!route?.requiresSignIn || route.dashboardOrigin !== getRequestOrigin(req)) return null;
      forwardAuthSession.origin = route.appOrigin;
      forwardAuthSession.appUrn = route.urn;
    } else if (!url.hostname.endsWith(`.${host}`)) {
      return null;
    }

    const grantId = crypto.randomUUID();
    const grantKey = forwardAuthGrantKey(grantId);
    this.cache.set(grantKey, JSON.stringify(forwardAuthSession), FORWARD_AUTH_GRANT_EXPIRATION);
    this.cache.set(forwardAuthSessionIndexKey(sessionId, 'grant', grantId), grantKey, FORWARD_AUTH_GRANT_EXPIRATION);

    url.searchParams.set(FORWARD_AUTH_GRANT_PARAM, grantId);
    this.logger.debug('Created forward-auth grant', { redirectHost: url.hostname });

    return url.toString();
  }

  private setForwardAuthCookie(res: Response, grant: ForwardAuthSession, target: URL) {
    const forwardAuthSessionId = crypto.randomUUID();
    const sessionKey = forwardAuthSessionKey(forwardAuthSessionId);
    this.cache.set(sessionKey, JSON.stringify(grant), FORWARD_AUTH_SESSION_EXPIRATION);
    this.cache.set(forwardAuthSessionIndexKey(grant.sessionId, 'session', forwardAuthSessionId), sessionKey, FORWARD_AUTH_SESSION_EXPIRATION);

    res.cookie(FORWARD_AUTH_COOKIE_NAME, forwardAuthSessionId, {
      httpOnly: true,
      secure: target.protocol === 'https:',
      sameSite: 'lax',
      maxAge: SESSION_COOKIE_MAX_AGE,
    });
  }

  private async setSessionCookie(res: Response, sessionId: string, req: Request, requireSecure = false) {
    const host = this.getRequestHost(req);
    if (req.headers[BROWSER_SESSION_TRANSPORT_HEADER] === BROWSER_SESSION_TRANSPORT) {
      const origin = getRequestOrigin(req);
      if (!origin || req.headers.origin !== origin || (requireSecure && !origin.startsWith('https://'))) {
        throw new UnauthorizedException();
      }
      const domain = this.authService.getCookieDomain(host);
      res.clearCookie(SESSION_COOKIE_NAME);
      if (domain) res.clearCookie(SESSION_COOKIE_NAME, { domain });
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader(BROWSER_SESSION_RESPONSE_HEADER, this.authService.bindBrowserSession(sessionId, origin));
      return;
    }
    const proto = req.headers['x-forwarded-proto'] as string | undefined;
    const secure = requireSecure || proto === 'https' || req.headers.origin?.startsWith('https://') === true;

    this.logger.debug('Setting session cookie', { host, proto, secure });

    if (this.config.get('userSettings').experimental.insecureCookie && !requireSecure) {
      this.logger.warn('WARNING: Using insecure cookies. This is not recommended for production environments.');
      res.cookie(SESSION_COOKIE_NAME, sessionId, { httpOnly: true, secure: false, sameSite: false, maxAge: SESSION_COOKIE_MAX_AGE });
    } else {
      const legacyDomain = this.authService.getCookieDomain(host);
      if (legacyDomain) {
        res.clearCookie(SESSION_COOKIE_NAME, { domain: legacyDomain });
      }

      res.cookie(SESSION_COOKIE_NAME, sessionId, {
        httpOnly: true,
        secure,
        sameSite: 'lax',
        maxAge: SESSION_COOKIE_MAX_AGE,
      });
    }
  }

  private consumeForwardAuthGrant(res: Response, redirectUrl: URL, appUrn?: string) {
    const grantId = redirectUrl.searchParams.get(FORWARD_AUTH_GRANT_PARAM);
    if (!grantId) {
      return null;
    }

    const forwardAuthSession = parseForwardAuthSession(this.cache.get(forwardAuthGrantKey(grantId)));
    if (!forwardAuthSession || !forwardAuthSessionMatches(forwardAuthSession, redirectUrl) || forwardAuthSession.appUrn !== appUrn) {
      return null;
    }
    this.cache.del(forwardAuthGrantKey(grantId));
    this.cache.del(forwardAuthSessionIndexKey(forwardAuthSession.sessionId, 'grant', grantId));

    const userId = this.cache.get(`session:${forwardAuthSession.sessionId}`);
    if (!userId || Number.isNaN(Number(userId))) {
      return null;
    }

    redirectUrl.searchParams.delete(FORWARD_AUTH_GRANT_PARAM);
    this.setForwardAuthCookie(res, forwardAuthSession, redirectUrl);

    return redirectUrl.toString();
  }

  private async revokeForwardAuthForSession(sessionId: string) {
    const entries = await this.cache.getByPrefix(`forward-auth-by-session:${sessionId}:`);

    for (const entry of entries) {
      this.cache.del(entry.key);
      if (entry.val) {
        this.cache.del(entry.val);
      }
    }
  }

  @Post('/login')
  @Throttle({ default: { ttl: AUTH_THROTTLE_TTL, limit: AUTH_THROTTLE_LIMIT } })
  @ApiResponse({ type: LoginDto })
  async login(@Body() body: LoginBody, @Res({ passthrough: true }) res: Response, @Req() req: Request) {
    return this.finishLogin(await this.authService.login(body), res, req, body.redirectUrl);
  }

  private async finishLogin(
    { sessionId, totpSessionId }: Awaited<ReturnType<AuthService['login']>>,
    res: Response,
    req: Request,
    target?: string,
    requireSecure = false,
  ) {
    if (totpSessionId) {
      return { success: true, totpSessionId };
    }

    await this.setSessionCookie(res, sessionId, req, requireSecure);

    const redirectUrl = target ? ((await this.createForwardAuthRedirectUrl(sessionId, req, target)) ?? undefined) : undefined;

    return LoginDto.parse(redirectUrl ? { success: true, redirectUrl } : { success: true }, { reportOnly: true });
  }

  @Get('/passkeys/availability')
  passkeyAvailability(@Req() req: Request) {
    return this.passkeys.availability(req);
  }

  @Get('/passkeys')
  @UseGuards(AuthGuard)
  listPasskeys(@Req() req: Request) {
    return this.passkeys.list(req);
  }

  @Get('/passkeys/policy')
  @UseGuards(AuthGuard)
  readPasskeyPolicy(@Req() req: Request) {
    return this.passkeys.readPolicy(req);
  }

  @Put('/passkeys/policy')
  @UseGuards(AuthGuard)
  @Throttle({ default: { ttl: AUTH_THROTTLE_TTL, limit: 10 } })
  updatePasskeyPolicy(@Req() req: Request, @Body() body: unknown) {
    return this.passkeys.updatePolicy(req, body);
  }

  @Post('/passkeys/register/options')
  @UseGuards(AuthGuard)
  @Throttle({ default: { ttl: AUTH_THROTTLE_TTL, limit: 10 } })
  registerPasskeyOptions(@Req() req: Request, @Body() body: unknown) {
    return this.passkeys.registrationOptions(req, body);
  }

  @Post('/passkeys/register/verify')
  @UseGuards(AuthGuard)
  @Throttle({ default: { ttl: AUTH_THROTTLE_TTL, limit: 10 } })
  registerPasskeyVerify(@Req() req: Request, @Body() body: unknown) {
    return this.passkeys.verifyRegistration(req, body);
  }

  @Post('/passkeys/remove')
  @UseGuards(AuthGuard)
  @Throttle({ default: { ttl: AUTH_THROTTLE_TTL, limit: 10 } })
  async removePasskey(@Req() req: Request, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const result = await this.passkeys.remove(req, body);
    res.clearCookie(SESSION_COOKIE_NAME);
    res.clearCookie(FORWARD_AUTH_COOKIE_NAME);
    return result;
  }

  @Post('/passkeys/login/options')
  @Throttle({ default: { ttl: AUTH_THROTTLE_TTL, limit: AUTH_THROTTLE_LIMIT } })
  async passkeyLoginOptions(@Req() req: Request, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const { id, options } = await this.passkeys.loginOptions(req, body);
    res.cookie(PASSKEY_COOKIE, id, {
      httpOnly: true,
      secure: req.headers.origin?.startsWith('https://') === true,
      sameSite: 'strict',
      path: '/api/auth/passkeys',
      maxAge: PASSKEY_TTL,
    });
    return { options };
  }

  @Post('/passkeys/login/verify')
  @Throttle({ default: { ttl: AUTH_THROTTLE_TTL, limit: AUTH_THROTTLE_LIMIT } })
  async passkeyLoginVerify(@Req() req: Request, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    try {
      const result = await this.passkeys.verifyLogin(req, body);
      const redirectUrl = (body as { redirectUrl?: unknown }).redirectUrl;
      return this.finishLogin(
        result,
        res,
        req,
        typeof redirectUrl === 'string' ? redirectUrl : undefined,
        req.headers.origin?.startsWith('https://') === true,
      );
    } finally {
      res.clearCookie(PASSKEY_COOKIE, { path: '/api/auth/passkeys' });
    }
  }

  @Post('/verify-totp')
  @Throttle({ default: { ttl: AUTH_THROTTLE_TTL, limit: AUTH_THROTTLE_LIMIT } })
  @ApiResponse({ type: LoginDto })
  async verifyTotp(@Body() body: VerifyTotpBody, @Res({ passthrough: true }) res: Response, @Req() req: Request) {
    const { sessionId } = await this.authService.verifyTotp(body);

    await this.setSessionCookie(res, sessionId, req);

    const redirectUrl = body.redirectUrl ? ((await this.createForwardAuthRedirectUrl(sessionId, req, body.redirectUrl)) ?? undefined) : undefined;

    return LoginDto.parse(redirectUrl ? { success: true, redirectUrl } : { success: true }, { reportOnly: true });
  }

  @Post('/register')
  @ApiResponse({ type: RegisterDto })
  async register(@Body() body: RegisterBody, @Res({ passthrough: true }) res: Response, @Req() req: Request) {
    const { sessionId } = await this.authService.register(body);

    await this.setSessionCookie(res, sessionId, req);

    return RegisterDto.parse({ success: true }, { reportOnly: true });
  }

  @Post('/logout')
  async logout(@Res() res: Response, @Req() req: Request) {
    const domain = this.authService.getCookieDomain(this.getRequestHost(req));
    res.clearCookie(SESSION_COOKIE_NAME);
    if (domain) {
      res.clearCookie(FORWARD_AUTH_COOKIE_NAME, { domain });
    }
    const sessionId = req.authMethod === 'session' ? (req.dashboardSessionId ?? req.cookies[SESSION_COOKIE_NAME]) : undefined;
    const forwardAuthSessionId = req.cookies[FORWARD_AUTH_COOKIE_NAME];

    if (forwardAuthSessionId) {
      this.cache.del(forwardAuthSessionKey(forwardAuthSessionId));
    }

    if (!sessionId) {
      return res.status(204).send();
    }

    await this.revokeForwardAuthForSession(sessionId);
    await this.authService.logout(sessionId);

    return res.status(204).send();
  }

  @Post('/forward-auth')
  @UseGuards(AuthGuard)
  async forwardAuth(@Body() body: ForwardAuthBody, @Req() req: Request, @Res() res: Response) {
    const sessionId = req.dashboardSessionId ?? req.cookies[SESSION_COOKIE_NAME];

    if (req.authMethod !== 'session' || !sessionId) {
      throw new UnauthorizedException();
    }

    const redirectUrl = await this.createForwardAuthRedirectUrl(sessionId, req, body.redirectUrl);
    if (!redirectUrl) {
      throw new UnauthorizedException();
    }

    return res.status(201).send({ redirectUrl });
  }

  @Patch('/username')
  @UseGuards(AuthGuard)
  async changeUsername(@Body() body: ChangeUsernameBody, @Req() req: Request, @Res() res: Response) {
    const userId = req.user?.id;

    if (!userId) {
      throw new TranslatableError('SYSTEM_ERROR_YOU_MUST_BE_LOGGED_IN');
    }

    await this.authService.changeUsername({ userId, ...body });

    res.clearCookie(SESSION_COOKIE_NAME);
    return res.status(204).send();
  }

  @Patch('/password')
  @UseGuards(AuthGuard)
  async changePassword(@Body() body: ChangePasswordBody, @Req() req: Request, @Res() res: Response) {
    const userId = req.user?.id;

    if (!userId) {
      throw new TranslatableError('SYSTEM_ERROR_YOU_MUST_BE_LOGGED_IN');
    }

    await this.authService.changePassword({ userId, ...body });

    res.clearCookie(SESSION_COOKIE_NAME);
    return res.status(204).send();
  }

  @Patch('/totp/get-uri')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: GetTotpUriDto })
  async getTotpUri(@Body() body: GetTotpUriBody, @Req() req: Request) {
    const userId = req.user?.id;

    if (!userId) {
      throw new TranslatableError('SYSTEM_ERROR_YOU_MUST_BE_LOGGED_IN');
    }

    const res = await this.authService.getTotpUri({ userId, ...body });
    return GetTotpUriDto.parse(res, { reportOnly: true });
  }

  @Patch('/totp/setup')
  @UseGuards(AuthGuard)
  async setupTotp(@Body() body: SetupTotpBody, @Req() req: Request) {
    const userId = req.user?.id;

    if (!userId) {
      throw new TranslatableError('SYSTEM_ERROR_YOU_MUST_BE_LOGGED_IN');
    }

    await this.authService.setupTotp({ userId, totpCode: body.code });
  }

  @Patch('/totp/disable')
  @UseGuards(AuthGuard)
  async disableTotp(@Body() body: DisableTotpBody, @Req() req: Request) {
    const userId = req.user?.id;

    if (!userId) {
      throw new TranslatableError('SYSTEM_ERROR_YOU_MUST_BE_LOGGED_IN');
    }

    await this.authService.disableTotp({ userId, ...body });
  }

  @Post('/reset-password')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: ResetPasswordDto })
  async resetPassword(@Body() body: ResetPasswordBody, @Req() req: Request) {
    if (req.authMethod !== 'cli') {
      throw new UnauthorizedException();
    }

    const { email } = await this.authService.changeOperatorPassword(body);

    return ResetPasswordDto.parse({ success: true, email }, { reportOnly: true });
  }

  @Get('/traefik')
  @SkipThrottle()
  async traefik(@Req() req: Request, @Res() res: Response) {
    const target = forwardedAuthOrigin(req.headers['x-forwarded-host'], req.headers['x-forwarded-proto']);
    const uri = req.headers['x-forwarded-uri'];
    if (!target || typeof uri !== 'string' || !uri.startsWith('/') || uri.startsWith('//') || /[^!-~]|\\/.test(uri)) {
      throw new UnauthorizedException();
    }
    const redirectUrl = new URL(uri, target);
    const tailnet = isTailnetHost(target.hostname);
    const privateRoute = tailnet ? await this.platformAccess?.privateAppRoute(target.origin) : null;
    if (tailnet && !privateRoute) throw new UnauthorizedException();
    if (tailnet) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
    }
    if (privateRoute?.requiresSignIn === false) {
      if (!redirectUrl.searchParams.has(FORWARD_AUTH_GRANT_PARAM)) return res.status(200).send();
      redirectUrl.searchParams.delete(FORWARD_AUTH_GRANT_PARAM);
      return res.status(302).redirect(redirectUrl.toString());
    }
    if (req.user && req.authMethod === 'forward-auth') {
      if (!privateRoute) return res.status(200).send();
      const cookie = req.cookies[FORWARD_AUTH_COOKIE_NAME];
      const session = cookie ? parseForwardAuthSession(this.cache.get(forwardAuthSessionKey(cookie))) : null;
      if (
        session &&
        session.appUrn === privateRoute.urn &&
        forwardAuthSessionMatches(session, target) &&
        this.cache.get(`session:${session.sessionId}`) === String(req.user.id)
      ) {
        return res.status(200).send();
      }
    }

    const grantRedirectUrl = this.consumeForwardAuthGrant(res, redirectUrl, privateRoute?.urn);
    if (grantRedirectUrl) {
      return res.status(302).redirect(grantRedirectUrl);
    }

    const [app, ...domain] = target.hostname.split('.');
    const dashboard = privateRoute?.dashboardOrigin ?? `${target.protocol}//${domain.join('.')}${target.port ? `:${target.port}` : ''}`;
    if (!app || !parseForwardAuthUrl(dashboard)) throw new UnauthorizedException();
    redirectUrl.searchParams.delete(FORWARD_AUTH_GRANT_PARAM);
    const loginUrl = new URL('/login', dashboard);
    loginUrl.searchParams.set('redirect_url', redirectUrl.toString());
    loginUrl.searchParams.set('app', app);

    this.logger.debug('Redirecting to login', { host: target.hostname, app });

    return res.status(302).redirect(loginUrl.toString());
  }
}
