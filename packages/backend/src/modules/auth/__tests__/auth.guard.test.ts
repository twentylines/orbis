import { LoggerService } from '@/core/logger/logger.service';
import { ForbiddenException, UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { AuthGuard } from '../auth.guard';

const createContext = (request: {
  method: string;
  protocol?: string;
  url: string;
  body: Record<string, string>;
  headers?: Record<string, string>;
  user?: { id: number };
  authMethod?: 'session' | 'forward-auth' | 'cli';
}) =>
  ({
    switchToHttp: () => ({
      getRequest: () => request,
    }),
  }) as ExecutionContext;

describe('AuthGuard', () => {
  it('logs the request without including the request body for authenticated requests', async () => {
    const logger = mock<LoggerService>();
    const guard = new AuthGuard(logger);

    await expect(
      guard.canActivate(
        createContext({
          method: 'POST',
          protocol: 'http',
          url: '/auth/reset-password?token=fixture-query-secret',
          body: { newPassword: 'super-secret', totpCode: '123456' },
          headers: {
            host: 'example.com',
            origin: 'http://example.com',
          },
          user: { id: 1 },
          authMethod: 'session',
        }),
      ),
    ).resolves.toBe(true);

    expect(logger.debug).toHaveBeenCalledWith('HTTP request', 'POST', '/auth/reset-password');
    expect(logger.debug).toHaveBeenCalledTimes(1);
  });

  it('rejects unauthenticated requests', async () => {
    const logger = mock<LoggerService>();
    const guard = new AuthGuard(logger);

    await expect(
      guard.canActivate(
        createContext({
          method: 'GET',
          url: '/apps',
          body: {},
        }),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  const sessionRequest = (protocol: string | undefined, headers: Record<string, string>) =>
    new AuthGuard(mock<LoggerService>()).canActivate(
      createContext({ method: 'POST', protocol, url: '/apps', body: {}, headers, user: { id: 1 }, authMethod: 'session' }),
    );

  it.each([
    ['another host case', { host: 'Example.COM', origin: 'https://example.com' }],
    [
      'the forwarded proto and host',
      { host: 'internal:3000', origin: 'https://example.com', 'x-forwarded-host': 'example.com', 'x-forwarded-proto': 'https' },
    ],
    ['a default port', { host: 'example.com:443', origin: 'https://example.com' }],
  ])('accepts an unsafe session request whose origin matches through %s', async (_name, headers) => {
    await expect(sessionRequest('https', headers)).resolves.toBe(true);
  });

  it.each([
    ['origin', 'http', { host: 'example.com', origin: 'https://evil.com' }],
    ['port', 'http', { host: 'example.com', origin: 'http://example.com:8443' }],
    ['scheme', undefined, { host: 'example.com', origin: 'http://example.com', 'x-forwarded-proto': 'https' }],
  ])('rejects an unsafe session request with a different %s', async (_name, protocol, headers) => {
    await expect(sessionRequest(protocol, headers)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('includes a Cloudflare Tunnel hint when Cloudflare headers are present on invalid origins', async () => {
    const headers = { host: 'example.com', origin: 'https://example.com', 'cf-ray': '8f1234567890abcd-ZRH' };
    await expect(sessionRequest('http', headers)).rejects.toThrow('Cloudflare headers were detected');
  });
});
