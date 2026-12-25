import { checked } from '@/lib/checked';
import { readBoundedText, sendJson } from '@/lib/dashboard-json';
import { type } from 'arktype';
import type { AuthenticationResponseJSON, PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';

export type ResetChoice = 'keep' | 'remove' | 'erase';
function resetScope(choice: ResetChoice) {
  return choice === 'erase' ? { accounts: 'remove', eraseApps: true } : { accounts: choice };
}
export async function resetProofMethod(
  usePassword: boolean,
  browserReason: string | null,
  list: () => Promise<{ available: boolean; credentials: unknown[] }>,
  timeoutMs = 4000,
): Promise<'password' | 'passkey'> {
  if (usePassword || browserReason) return 'password';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      list(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
    return result?.available && Array.isArray(result.credentials) && result.credentials.length ? 'passkey' : 'password';
  } catch {
    return 'password';
  } finally {
    clearTimeout(timer);
  }
}
const acceptedSchema = type({ '+': 'reject', id: 'string.uuid', state: "'resetting'" });
const passkeySchema = type({
  challengeId: /^[-a-f0-9]{36}$/,
  options: { challenge: 'string' },
  expiresAt: 'number',
  requiresTotp: 'boolean',
});
export type AcceptedReset = typeof acceptedSchema.infer;
type RecoveryProof = { method: 'sentinel'; recoveryToken: string; totpCode?: never };
type PasswordProof = { method: 'password'; password: string; totpCode?: string };
type PasskeyProof = { method: 'passkey'; challengeId: string; response: AuthenticationResponseJSON; totpCode?: string };
export function resetPhrase(accounts: ResetChoice | null) {
  return accounts === 'erase' ? 'ERASE DATA' : accounts === 'remove' ? 'REMOVE ACCOUNTS' : 'RESET ORBIS';
}
export function validResetConfirmation(value: string, accounts: ResetChoice | null) {
  return !!accounts && value.trim().toUpperCase() === resetPhrase(accounts);
}
export function resetPayload(accounts: ResetChoice, confirmation: string, proof: PasswordProof | PasskeyProof | RecoveryProof) {
  if (
    !['keep', 'remove', 'erase'].includes(accounts) ||
    (accounts === 'erase' && proof.method === 'sentinel') ||
    !validResetConfirmation(confirmation, accounts)
  )
    throw new Error(`Type ${resetPhrase(accounts)} to confirm.`);
  if (proof.method === 'password' && (!proof.password || proof.password.length > 1024)) throw new Error('Enter your current account password.');
  if (proof.totpCode !== undefined && !/^\d{6}$/.test(proof.totpCode)) throw new Error('Enter the six-digit authentication code.');
  return { ...proof, ...resetScope(accounts), confirmation: confirmation.trim().toUpperCase() };
}
function resetConflict(text: string) {
  try {
    const { message } = JSON.parse(text);
    if (
      message === 'Finish pending app operations before erasing data.' ||
      message === 'Review the interrupted installation in Apps before erasing data.' ||
      message === 'Installed apps changed. Review this reset again.'
    )
      return message;
  } catch {
    // Unknown or proxy-generated replies must not be shown as trusted instructions.
  }
  return 'Server state changed or needs recovery. Check its status before retrying.';
}

const refusals: Record<number, string> = {
  400: 'Reset was not confirmed. Check your password and authentication code, then try again.',
  401: 'Sign in with an operator account before resetting Orbis.',
  403: 'Sign in with an operator account before resetting Orbis.',
  429: 'Wait a minute before trying again.',
};
async function request(path: '' | '/recover' | '/passkey-options', body: unknown, signal: AbortSignal) {
  const response = await sendJson(`/api/system-reset${path}`, { body, signal, timeout: 40_000 });
  const text = await readBoundedText(response, 16_384).catch(() => {
    throw new Error('Reset status is unavailable. Check server status before retrying.');
  });
  if (!response.ok)
    throw Object.assign(
      new Error(
        response.status === 409
          ? resetConflict(text)
          : (refusals[response.status] ?? 'Reset could not start because the server reported an error. Check server status before retrying.'),
      ),
      { status: response.status },
    );
  return JSON.parse(text) as unknown;
}
export async function submitReset(
  accounts: ResetChoice,
  confirmation: string,
  proof: PasswordProof | PasskeyProof | RecoveryProof,
  signal: AbortSignal,
  recovery = false,
): Promise<AcceptedReset> {
  return acceptedSchema.assert(await request(recovery ? '/recover' : '', resetPayload(accounts, confirmation, proof), signal));
}
export async function resetPasskeyOptions(accounts: ResetChoice, signal: AbortSignal) {
  const unverified = 'The passkey request could not be verified. Try again.';
  const value = checked(passkeySchema, await request('/passkey-options', resetScope(accounts), signal), unverified);
  if (value.expiresAt <= Date.now()) throw new Error(unverified);
  return value as typeof value & { options: PublicKeyCredentialRequestOptionsJSON };
}
