import crypto from 'node:crypto';
import { castAppUrn, extractAppUrn } from '@/common/helpers/app-helpers';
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
  Header,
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
import {
  BROWSER_SESSION_RESPONSE_HEADER,
  BROWSER_SESSION_TRANSPORT,
  BROWSER_SESSION_TRANSPORT_HEADER,
  readForwardAuthAccount,
} from './browser-session';
import { askForwardAuth, isBeingChecked, isExternalForwardAuth } from './external-forward-auth';
import { nativeDownloadPath, nativeDownloadRequiresOperator, nativeDownloadTickets } from './native-download-ticket';
import { PasskeyService, PASSKEY_COOKIE, PASSKEY_TTL } from './passkey.service';
import { SignedInDevicesService } from './signed-in-devices.service';
import { KNOWN_DEVICE_AGE, KNOWN_DEVICE_COOKIE, plainAddress, SignInGuard, type Visitor } from './sign-in-guard';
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

function requireUserId(req: Request) {
  if (!req.user?.id) throw new TranslatableError('SYSTEM_ERROR_YOU_MUST_BE_LOGGED_IN');
  return req.user.id;
}

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly logger: LoggerService,
    private readonly cache: CacheService,
    private readonly passkeys: PasskeyService,
    private readonly config: ConfigurationService,
    private readonly guard: SignInGuard,
    @Optional() private readonly platformAccess?: PlatformAccessService,
    @Optional() private readonly devices?: SignedInDevicesService,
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

  private browserSessionOrigin(req: Request) {
    const origin = getRequestOrigin(req);
    if (!origin || req.headers.origin !== origin || req.headers[BROWSER_SESSION_TRANSPORT_HEADER] !== BROWSER_SESSION_TRANSPORT)
      throw new UnauthorizedException('Refresh Orbis and sign in again.');
    return origin;
  }

  private visitor(req: Request): Visitor {
    return { address: plainAddress(req.ip), agent: req.headers['user-agent'], cookie: req.cookies?.[KNOWN_DEVICE_COOKIE] };
  }

  private rememberDevice(res: Response, sessionId: string, req: Request, origin: string) {
    const account = Number(this.cache.get(`session:${sessionId}`));
    if (Number.isSafeInteger(account) && account > 0) this.keepDevice(res, this.guard.remember(this.visitor(req), account), origin);
  }

  private async guarded<T>(attempt: Parameters<AuthService['accountOf']>[0], req: Request, res: Response, origin: string, check: () => Promise<T>) {
    const visitor = this.visitor(req);
    try {
      return await this.guard.watch(visitor, await this.authService.accountOf(attempt), check);
    } catch (error) {
      const mark = this.guard.mark(visitor);
      if (mark) this.keepDevice(res, mark, origin);
      throw error;
    }
  }

  private keepDevice(res: Response, value: string, origin: string) {
    res.cookie(KNOWN_DEVICE_COOKIE, value, {
      httpOnly: true,
      secure: origin.startsWith('https://'),
      sameSite: 'strict',
      path: '/api/auth',
      maxAge: KNOWN_DEVICE_AGE,
    });
  }

  private async publishBrowserSession(res: Response, sessionId: string, req: Request, origin: string) {
    const days = await this.devices?.daysFor(sessionId);
    const domain = this.authService.getCookieDomain(this.getRequestHost(req));
    res.clearCookie(SESSION_COOKIE_NAME);
    if (domain) res.clearCookie(SESSION_COOKIE_NAME, { domain });
    this.rememberDevice(res, sessionId, req, origin);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader(BROWSER_SESSION_RESPONSE_HEADER, this.authService.bindBrowserSession(sessionId, origin, this.visitor(req), days));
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

    if (readForwardAuthAccount(this.cache, forwardAuthSession.sessionId) === undefined) {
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

  /** Whether this device may try to sign in at all. */
  @Get('/lock')
  @Header('Cache-Control', 'no-store')
  @ApiExcludeEndpoint()
  lock(@Req() req: Request) {
    return this.guard.lockOf(this.visitor(req));
  }

  @Post('/login')
  @Throttle({ default: { ttl: AUTH_THROTTLE_TTL, limit: AUTH_THROTTLE_LIMIT } })
  @ApiResponse({ type: LoginDto })
  async login(@Body() body: LoginBody, @Res({ passthrough: true }) res: Response, @Req() req: Request) {
    const origin = this.browserSessionOrigin(req);
    const result = await this.guarded(body, req, res, origin, () => this.authService.login(body));
    return this.finishLogin(result, res, req, origin, body.redirectUrl);
  }

  private async finishLogin(
    {
      sessionId,
      totpSessionId,
    }: Awaited<ReturnType<AuthService['login']>> | (Awaited<ReturnType<AuthService['verifyTotp']>> & { totpSessionId?: undefined }),
    res: Response,
    req: Request,
    origin: string,
    target?: string,
  ) {
    if (totpSessionId) {
      res.setHeader('Cache-Control', 'no-store');
      return { success: true, totpSessionId };
    }

    try {
      this.guard.refuseInLockdown();
    } catch (error) {
      await this.authService.logout(sessionId);
      throw error;
    }
    await this.publishBrowserSession(res, sessionId, req, origin);

    const redirectUrl = target ? ((await this.createForwardAuthRedirectUrl(sessionId, req, target)) ?? undefined) : undefined;

    return LoginDto.parse(redirectUrl ? { success: true, redirectUrl } : { success: true }, { reportOnly: true });
  }

  @Get('sign-in')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(AuthGuard)
  signIn(@Req() request: Request) {
    if (request.authMethod !== 'session' || !request.user?.operator) throw new ForbiddenException();
    return this.passkeys.signIn(request.user.id);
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
    await this.guard.admit(this.visitor(req));
    const { id, options } = await this.passkeys.loginOptions(req, body);
    res.setHeader('Cache-Control', 'no-store');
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
      const origin = this.browserSessionOrigin(req);
      await this.guard.admit(this.visitor(req));
      const result = await this.passkeys.verifyLogin(req, body);
      const redirectUrl = (body as { redirectUrl?: unknown }).redirectUrl;
      return this.finishLogin(result, res, req, origin, typeof redirectUrl === 'string' ? redirectUrl : undefined);
    } finally {
      res.clearCookie(PASSKEY_COOKIE, { path: '/api/auth/passkeys' });
    }
  }

  @Post('/verify-totp')
  @Throttle({ default: { ttl: AUTH_THROTTLE_TTL, limit: AUTH_THROTTLE_LIMIT } })
  @ApiResponse({ type: LoginDto })
  async verifyTotp(@Body() body: VerifyTotpBody, @Res({ passthrough: true }) res: Response, @Req() req: Request) {
    const origin = this.browserSessionOrigin(req);
    const result = await this.guarded(body, req, res, origin, () => this.authService.verifyTotp(body));
    return this.finishLogin(result, res, req, origin, body.redirectUrl);
  }

  @Post('/register')
  @ApiResponse({ type: RegisterDto })
  async register(@Body() body: RegisterBody, @Res({ passthrough: true }) res: Response, @Req() req: Request) {
    const origin = this.browserSessionOrigin(req);
    const { sessionId } = await this.authService.register(body);
    await this.guard.clear();

    await this.publishBrowserSession(res, sessionId, req, origin);

    return RegisterDto.parse({ success: true }, { reportOnly: true });
  }

  @Post('/logout')
  async logout(@Res() res: Response, @Req() req: Request) {
    const domain = this.authService.getCookieDomain(this.getRequestHost(req));
    res.clearCookie(SESSION_COOKIE_NAME);
    if (domain) {
      res.clearCookie(SESSION_COOKIE_NAME, { domain });
      res.clearCookie(FORWARD_AUTH_COOKIE_NAME, { domain });
    }
    const sessionId = req.authMethod === 'session' ? req.dashboardSessionId : undefined;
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
    const sessionId = req.dashboardSessionId;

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
    const userId = requireUserId(req);

    await this.authService.changeUsername({ userId, ...body });

    res.clearCookie(SESSION_COOKIE_NAME);
    return res.status(204).send();
  }

  @Patch('/password')
  @UseGuards(AuthGuard)
  async changePassword(@Body() body: ChangePasswordBody, @Req() req: Request, @Res() res: Response) {
    const userId = requireUserId(req);

    await this.authService.changePassword({ userId, ...body });

    res.clearCookie(SESSION_COOKIE_NAME);
    return res.status(204).send();
  }

  @Patch('/totp/get-uri')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: GetTotpUriDto })
  async getTotpUri(@Body() body: GetTotpUriBody, @Req() req: Request) {
    const userId = requireUserId(req);

    const res = await this.authService.getTotpUri({ userId, ...body });
    return GetTotpUriDto.parse(res, { reportOnly: true });
  }

  @Patch('/totp/setup')
  @UseGuards(AuthGuard)
  async setupTotp(@Body() body: SetupTotpBody, @Req() req: Request) {
    const userId = requireUserId(req);

    await this.authService.setupTotp({ userId, totpCode: body.code });
  }

  @Patch('/totp/disable')
  @UseGuards(AuthGuard)
  async disableTotp(@Body() body: DisableTotpBody, @Req() req: Request) {
    const userId = requireUserId(req);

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
    await this.guard.clear();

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
    const { forwardAuthUrl } = this.config.get('userSettings');
    // A browser never sends the cookie of another sign-in service to a Tailscale name, so Orbis decides there itself.
    if (tailnet && isBeingChecked(target.host)) return res.status(508).send();
    if (!tailnet && isExternalForwardAuth(forwardAuthUrl)) return askForwardAuth(forwardAuthUrl, req, res);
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

    const [name, ...domain] = target.hostname.split('.');
    // Private addresses of apps can share the name of the server.
    const app = privateRoute ? extractAppUrn(castAppUrn(privateRoute.urn)).appName : name;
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
