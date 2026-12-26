import { SHA256 } from '@/common/values';
import { type } from 'arktype';
import { createPrivateKey, createPublicKey, type KeyObject, sign, verify } from 'node:crypto';
import { maximumPackage } from './theme-files';
import { publicKeySchema, themeIdSchema, versionSchema } from './theme-schemas';

/** Signed in front of the text, so a signature for anything else is worthless here. */
const signedAs = 'orbis-theme-publication-v1\n';
// The fixed beginning of every Ed25519 public key in SPKI form.
const ed25519 = Buffer.from('302a300506032b6570032100', 'hex');

export const publicKeyText = (key: KeyObject) => createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
export { publicKeySchema };
export function readPublicKey(text: string): KeyObject | null {
  const raw = Buffer.from(text, 'base64');
  return raw.length === 32 ? createPublicKey({ key: Buffer.concat([ed25519, raw]), format: 'der', type: 'spki' }) : null;
}

/** The private key of whoever publishes from this server, as it is kept on the disk. */
export const PUBLISHER = 'publisher.json';
const publisherSchema = type({ version: '1', key: 'string <= 200' }).onUndeclaredKey('reject');
export const readPublisher = (text: string) =>
  createPrivateKey({ key: Buffer.from(publisherSchema.assert(JSON.parse(text)).key, 'base64'), format: 'der', type: 'pkcs8' });

export const notesSchema = type('string <= 2000');
export const reasonSchema = type('0 < string <= 500');
/** `store` is the key of the store it was written for, so that no other store can use it. */
const publishSchema = type({
  action: "'publish'",
  store: publicKeySchema,
  id: themeIdSchema,
  version: versionSchema,
  sha256: SHA256,
  bytes: `0 < number.integer <= ${maximumPackage}`,
  notes: notesSchema,
}).onUndeclaredKey('reject');
const withdrawSchema = type({
  action: "'withdraw'",
  store: publicKeySchema,
  id: themeIdSchema,
  versions: versionSchema.array().atLeastLength(1).atMostLength(200),
  reason: reasonSchema,
}).onUndeclaredKey('reject');
const letterSchema = type({ signed: 'string', signature: 'string <= 200', key: publicKeySchema });

export type Publish = typeof publishSchema.infer;
export type Withdraw = typeof withdrawSchema.infer;

export function letterSize(statement: Publish) {
  return Buffer.byteLength(JSON.stringify({ signed: JSON.stringify(statement), signature: 'x'.repeat(88), key: 'x'.repeat(44) }));
}

export function writeLetter(statement: Publish | Withdraw, key: KeyObject) {
  const signed = JSON.stringify(statement);
  return JSON.stringify({ signed, signature: sign(null, Buffer.from(signedAs + signed), key).toString('base64'), key: publicKeyText(key) });
}

/** The statement and the key that signed it, or nothing. */
export function readLetter(letter: string): { statement: Publish | Withdraw; key: string } | null {
  try {
    const { signed, signature, key } = letterSchema.assert(JSON.parse(letter));
    const publicKey = readPublicKey(key);
    if (!publicKey || !verify(null, Buffer.from(signedAs + signed), publicKey, Buffer.from(signature, 'base64'))) return null;
    return { statement: publishSchema.or(withdrawSchema).assert(JSON.parse(signed)), key };
  } catch {
    return null;
  }
}
