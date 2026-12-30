import { TranslatableError } from '@/common/error/translatable-error';
import { readHostSocket } from '@/modules/system/host-socket';
import { HttpStatus } from '@nestjs/common';

const socket = () => process.env.ORBIS_HOST_SOCKET;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

/** Only servers that Orbis Setup made show a code on their own screen. */
export const setupCodeNeeded = () =>
  readHostSocket(
    socket(),
    '/v1/setup-code',
    (value) => (value as { needed?: unknown }).needed === true,
    () => false,
  ).catch(() => false);

export async function checkSetupCode(code = '') {
  const free = { accepted: true, wait: 0 };
  const answer = await readHostSocket(
    socket(),
    '/v1/setup-code',
    (value) => {
      const { accepted, wait } = value as { accepted?: unknown; wait?: unknown };
      return { accepted: accepted === true, wait: Number(wait) || 0 };
    },
    (reason) => (reason ? free : null),
    { code },
  ).catch((error) => (missing(error) ? free : null));
  if (!answer) throw new TranslatableError('AUTH_ERROR_SETUP_CODE_UNCHECKED', {}, HttpStatus.SERVICE_UNAVAILABLE);
  if (answer.accepted) return;
  if (!answer.wait) throw new TranslatableError('AUTH_ERROR_SETUP_CODE_WRONG', {}, HttpStatus.FORBIDDEN);
  throw new TranslatableError('AUTH_ERROR_SETUP_CODE_WAIT', { minutes: String(Math.ceil(answer.wait / 60)) }, HttpStatus.TOO_MANY_REQUESTS);
}
