import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { INTERNAL_FORWARD_AUTH_URL } from '@/common/constants';

const PATIENCE = 10_000;
const MAXIMUM_BODY = 8192;
const LEADS_BACK = 'The forward auth URL leads back to Orbis.';
/** Only this Orbis knows it. The proxy passes nothing but cookies on when it asks about a visitor. */
const MARK = `orbis-forward-auth=${randomUUID()}`;
const probed = new Set<string>();
const PASSED_ON = ['cookie', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-method', 'x-forwarded-port', 'x-forwarded-proto', 'x-forwarded-uri'];
const NOT_RETURNED = new Set([
  'connection',
  'content-encoding',
  'content-length',
  'keep-alive',
  'location',
  'set-cookie',
  'transfer-encoding',
  'upgrade',
]);

export const isExternalForwardAuth = (url: string) => URL.canParse(url) && new URL(url).host !== new URL(INTERNAL_FORWARD_AUTH_URL).host;

const ask = (url: string, headers: Record<string, string>) =>
  fetch(url, {
    headers: { ...headers, cookie: headers.cookie ? `${headers.cookie}; ${MARK}` : MARK },
    redirect: 'manual',
    signal: AbortSignal.timeout(PATIENCE),
  });

/** Whatever name leads to Orbis, it does not decide about visitors in place of another service. */
export function refuseOwnQuestions(req: Request, res: Response, next: NextFunction) {
  if (req.headers.cookie?.includes(MARK)) return void res.status(508).send(LEADS_BACK);
  next();
}

export const isBeingChecked = (host: string) => probed.has(host.toLowerCase());

/** Lets another service decide about a visitor of an app. Without an answer nobody gets in. */
export async function askForwardAuth(url: string, req: Request, res: Response) {
  const visited = String(req.headers['x-forwarded-host']).toLowerCase();
  if (probed.has(visited) || visited === new URL(url).host) return res.status(508).send(LEADS_BACK);
  const headers: Record<string, string> = {};
  for (const name of PASSED_ON) {
    const value = req.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }
  let answer: globalThis.Response;
  let body: Buffer;
  try {
    answer = await ask(url, headers);
    body = Buffer.from(await answer.arrayBuffer());
  } catch {
    return res.status(503).send('The sign-in service of this server does not answer.');
  }
  for (const [name, value] of answer.headers) if (!NOT_RETURNED.has(name)) res.setHeader(name, value);
  const cookies = answer.headers.getSetCookie();
  if (cookies.length) res.setHeader('set-cookie', cookies);
  const location = answer.headers.get('location');
  if (location && URL.canParse(location, url)) res.setHeader('location', new URL(location, url).toString());
  return res.status(answer.status).send(answer.ok || body.length > MAXIMUM_BODY ? undefined : body);
}

/** Why this address cannot decide who may use an app, or nothing. */
export async function forwardAuthProblem(url: string, domain: string) {
  const { host } = new URL(url);
  probed.add(host);
  try {
    const answer = await ask(url, {
      'x-forwarded-for': '127.0.0.1',
      'x-forwarded-host': `orbis-check.${domain}`,
      'x-forwarded-method': 'GET',
      'x-forwarded-proto': 'https',
      'x-forwarded-uri': '/',
    });
    await answer.body?.cancel();
    if (answer.status === 508) return 'This forward auth URL leads back to Orbis. Use the address of your sign-in service.';
    if (answer.ok)
      return 'This forward auth URL lets everybody in without signing in. Use the address for forward auth from your sign-in service, not its sign-in page.';
    return answer.status >= 500 ? `The forward auth URL answered with error ${answer.status}.` : undefined;
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : undefined;
    const why = cause && ('code' in cause ? cause.code : cause.message);
    return `The forward auth URL does not answer${why ? ` (${why})` : ''}. Check the address and that the service is running.`;
  } finally {
    probed.delete(host);
  }
}
