import { PreconditionFailedException } from '@nestjs/common';
import { canonicalJson, sha256Hex } from './values';

/** One name for one exact state of something people edit. */
export const revisionOf = (value: unknown) => sha256Hex(canonicalJson(value)).slice(0, 32);

/** An editor says with If-Match which state it began with. One that does not say it saves as before. */
export function requireRevision(ifMatch: string | undefined, current: string) {
  const known = ifMatch?.trim().replace(/^"(.*)"$/, '$1');
  if (known && known !== '*' && known !== current)
    throw new PreconditionFailedException('This was changed and saved somewhere else in the meantime. Nothing was overwritten.');
}
