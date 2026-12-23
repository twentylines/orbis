import { checked } from '@/lib/checked';
import { requestJson } from '@/lib/dashboard-json';
import { accountSecuritySchema } from '@runtipi/common/schemas/account-security';

export const accountSecurityKey = (ownerId: number) => ['account-security', ownerId];
export async function readAccountSecurity(signal: AbortSignal) {
  const value = await requestJson('/api/account-security', {
    signal,
    timeout: 20_000,
    refused: ({ status }) =>
      new Error(
        status === 401 || status === 403
          ? 'Check your current account password and authentication code, if enabled.'
          : 'Account security could not be loaded or saved. Retry before continuing.',
      ),
  });
  return checked(accountSecuritySchema, value, 'The account security response could not be verified.');
}
