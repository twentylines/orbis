import crypto from 'node:crypto';
import type { Request, Response } from 'express';

export const LOOK_COOKIE = 'orbis-look';
const maximumAge = 400 * 24 * 60 * 60 * 1000;

const sign = (account: string, secret: string) => crypto.createHmac('sha256', `orbis-look:${secret}`).update(account).digest('base64url');

/**
 * Remembers whose look this browser shows once nobody is signed in. It opens nothing but the files of that theme. The same
 * browser may reach this server with and without HTTPS, and a Secure cookie of one would keep the other from storing its own.
 */
export function rememberLook(request: Request, response: Response, secret: string) {
  if (request.authMethod !== 'session' || !request.dashboardSessionId || request.agent || !request.user?.id) return;
  const account = String(request.user.id);
  response.cookie(LOOK_COOKIE, `${account}.${sign(account, secret)}`, {
    httpOnly: true,
    sameSite: 'strict',
    path: '/api/themes',
    maxAge: maximumAge,
  });
}

export function rememberedAccount(request: Request, secret: string): number | null {
  const [, account, signature] = /^([1-9]\d{0,14})\.([\w-]{43})$/.exec(String(request.cookies?.[LOOK_COOKIE] ?? '')) ?? [];
  if (!account || !signature) return null;
  return crypto.timingSafeEqual(Buffer.from(sign(account, secret)), Buffer.from(signature)) ? Number(account) : null;
}
