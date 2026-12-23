import { readBoundedJson, sendJson } from '@/lib/dashboard-json';
import { type } from 'arktype';

const time = type('string').narrow((value) => Number.isFinite(Date.parse(value)));
const invitation = type({ code: '/^[A-F0-9]{24}$/', expiresAt: time });
const connection = type({
  pendingId: '/^[a-f0-9]{64}$/',
  id: '/^[a-f0-9-]{36}$/',
  name: type('string').narrow((value) => /^(?=.*\S)\P{Cc}{1,64}$/u.test(value)),
  origin: 'string',
  totpRequired: 'boolean',
  expiresAt: time,
});
const pairResult = type({ paired: 'true', id: '/^[a-f0-9-]{36}$/', name: 'string', 'certificateSha256?': '/^[a-f0-9]{64}$/' });
export type ClusterInvitation = typeof invitation.infer;
export type ClusterPairRequest = {
  password: string;
  totpCode?: string;
  url: string;
  code: string;
  name?: string;
  peerCertificatePem?: string;
  peerCertificateSha256?: string;
  confirmPeerCertificate?: true;
};
export type ClusterPairResult = typeof pairResult.infer;
export type ClusterPairConnection = typeof connection.infer;

const responseLimit = 16 * 1024;
const safeMessages = new Set([
  'Provide only the requested pairing details.',
  'Use HTTPS for account pairing.',
  'Secure pairing needs a private HTTPS connection and trusted proxy setup on this server.',
  'The other server needs private HTTPS and trusted proxy setup before pairing.',
  'Update both servers and generate a new pairing code.',
  'Pairing code or authorization expired. Generate a new code on the other server.',
  'The other server could not authorize pairing. Check its password and authentication code.',
  'Pairing was not confirmed. Check cluster status on both servers before reconnecting.',
  'Cluster changed. Connect to the other server again.',
  'The pairing code could not be saved. Check server storage permissions and free space.',
  'Too many pairing attempts. Wait five minutes and generate a new code.',
  'Confirm pairing with your account password and authentication code if enabled.',
  'An operator account is required for pairing.',
  'This server already belongs to a cluster. Leave it before pairing.',
  'Create a cluster on its admin server first.',
  'A cluster supports up to 12 paired servers.',
  'This address is already paired.',
  'Enter the 24-character pairing code from the joining server.',
  'Use HTTPS, or explicitly allow HTTP on a trusted private LAN. Enter the server origin without a path.',
  'Pairing currently supports private LAN or VPN addresses. Loopback, link-local and public targets are refused.',
  'A confirmed peer certificate requires HTTPS.',
  'Upload one current public peer certificate and confirm its SHA-256 fingerprint on that server. Never upload a private key.',
  'The server name could not be resolved in time.',
  'The server name could not be resolved.',
  'The server address did not resolve.',
  'This server does not support the cluster protocol or is the admin server itself.',
  'Cluster membership changed while pairing. Leave the cluster on the joining server and try again.',
  'The paired server returned an invalid response.',
  'Cannot reach the paired server. Use a hostname matching its HTTPS certificate and check certificate trust and connection.',
]);
const genericMessage = 'The cluster pairing request did not finish. Check the server address and try again.';

export class ClusterPairingError extends Error {
  constructor(
    public readonly status: number,
    message = genericMessage,
  ) {
    super(message);
    this.name = 'ClusterPairingError';
  }
}

async function post(path: '/invite' | '/pairing/connect' | '/pairing/complete', body: object): Promise<unknown> {
  const fallback = path === '/invite' ? 'The pairing code could not be created. Try again and check this server’s status.' : genericMessage;
  let response: Response;
  try {
    response = await sendJson(`/api/cluster${path}`, { body, timeout: 20_000 });
  } catch {
    throw new ClusterPairingError(0, fallback);
  }
  if (response.redirected) throw new ClusterPairingError(response.status, fallback);
  let result: unknown;
  try {
    result = await readBoundedJson(response, responseLimit);
  } catch {
    throw new ClusterPairingError(response.status, fallback);
  }
  if (!response.ok) {
    const message = result && typeof result === 'object' && !Array.isArray(result) ? (result as { message?: unknown }).message : undefined;
    if (response.status === 429) throw new ClusterPairingError(429, 'Too many pairing attempts. Wait five minutes and generate a new code.');
    if (response.status === 403 && typeof message === 'string' && message.startsWith('Invalid request origin.'))
      throw new ClusterPairingError(403, 'This request was blocked by the server address check. Check your reverse proxy settings.');
    if (path === '/invite' && response.status === 400 && message === 'Confirm pairing with your account password and authentication code if enabled.')
      throw new ClusterPairingError(400, 'Update this server and reload this page before creating a pairing code.');
    if (path !== '/invite' && response.status === 400 && message === 'AUTH_ERROR_INVALID_PASSWORD')
      throw new ClusterPairingError(400, 'Check your account password and try again.');
    if (path !== '/invite' && response.status === 400 && message === 'AUTH_ERROR_TOTP_INVALID_CODE')
      throw new ClusterPairingError(400, 'Enter a current six-digit authentication code and try again.');
    throw new ClusterPairingError(
      response.status,
      typeof message === 'string' && safeMessages.has(message)
        ? message
        : response.status === 401
          ? path === '/invite'
            ? 'Sign in with an operator account to create a pairing code.'
            : 'Confirm your account password and authentication code, then try again.'
          : response.status === 403
            ? 'Use an operator browser session on this server to manage pairing.'
            : path === '/invite'
              ? 'The pairing code could not be created. Try again and check this server’s status.'
              : genericMessage,
    );
  }
  return result;
}

export async function createClusterInvitation(): Promise<ClusterInvitation> {
  const result = invitation(await post('/invite', {}));
  if (result instanceof type.errors) throw new ClusterPairingError(200);
  return result;
}

function requireSecureBrowser() {
  if (typeof location !== 'undefined' && location.protocol !== 'https:') throw new ClusterPairingError(400, 'Use HTTPS for account pairing.');
}
export async function connectClusterServer(body: ClusterPairRequest): Promise<ClusterPairConnection> {
  requireSecureBrowser();
  if (!body.url.startsWith('https://')) throw new ClusterPairingError(400, 'Use HTTPS for account pairing.');
  const result = connection(await post('/pairing/connect', body));
  if (result instanceof type.errors || result.origin !== body.url) throw new ClusterPairingError(200);
  const remaining = Date.parse(result.expiresAt) - Date.now();
  if (remaining <= 0 || remaining > 120_000) throw new ClusterPairingError(200);
  return result;
}
export async function completeClusterPairing(body: { pendingId: string; password: string; totpCode?: string }) {
  requireSecureBrowser();
  const result = pairResult(await post('/pairing/complete', body));
  if (result instanceof type.errors) throw new ClusterPairingError(200);
  return result;
}

export type ClusterPairingAccess = { available: true } | { available: false; message: string };
export async function clusterPairingAccess(): Promise<ClusterPairingAccess> {
  if (typeof location !== 'undefined' && location.protocol !== 'https:') return { available: false, message: 'Use HTTPS for account pairing.' };
  try {
    const response = await sendJson('/api/cluster/pairing/access', { timeout: 10_000 });
    if (!response.ok || response.redirected) throw new Error('Unavailable');
    const result = (await readBoundedJson(response, responseLimit)) as { available?: unknown; message?: unknown } | null;
    if (result?.available === true) return { available: true };
    if (result?.available === false && result.message === 'Secure pairing needs a private HTTPS connection and trusted proxy setup on this server.')
      return { available: false, message: result.message };
  } catch {
    /* Access failures do not expose a server or proxy response body. */
  }
  throw new ClusterPairingError(0, 'Secure pairing could not be checked. Update this server or refresh the connection.');
}
