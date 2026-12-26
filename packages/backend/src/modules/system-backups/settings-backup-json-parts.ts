import { deferredSchema } from '@/common/deferred-schema';
import { sha256Hex, isRecord } from '@/common/values';
import { createPrivateFile } from '@/common/write-private-file';
import { readPrivateFile, requirePrivateDirectory } from '@/common/read-private-file';
import path from 'node:path';
import { type } from 'arktype';
import { settingsSchema } from '@/app.dto';
import { backupMetadataBytes } from './backup-crypto';
import { validateSettingsPreferencePatch } from './settings-backup-preferences';

const maximum = 1024 * 1024;
const fail = () => new Error('The settings backup contents could not be verified. No settings were restored.');
const serverSchema = deferredSchema(() => settingsSchema.omit('themeBase', 'themeColor').partial().onDeepUndeclaredKey('reject'));

export function settingsJsonPayload(kind: 'settings' | 'dashboard', value: unknown) {
  if (kind !== 'settings' && kind !== 'dashboard') throw fail();
  const keys = kind === 'settings' ? ['version', 'desktop', 'server'] : ['version', 'desktop'];
  if (!isRecord(value) || Object.keys(value).sort().join('\0') !== keys.sort().join('\0') || value.version !== 1) throw fail();
  const desktop = validateSettingsPreferencePatch(kind, value.desktop);
  if (kind === 'settings') {
    const server = serverSchema(value.server);
    if (server instanceof type.errors) throw fail();
    return { version: 1 as const, desktop, server };
  }
  return { version: 1 as const, desktop };
}

export async function writeSettingsJsonPart(options: {
  kind: 'settings' | 'dashboard';
  value: unknown;
  destination: string;
  passphrase: string;
  signal: AbortSignal;
}) {
  options.signal.throwIfAborted();
  const value = settingsJsonPayload(options.kind, structuredClone(options.value));
  const plaintext = Buffer.from(JSON.stringify(value));
  let ciphertext: Buffer;
  try {
    ciphertext = await backupMetadataBytes(plaintext, options.passphrase, false, maximum);
  } finally {
    plaintext.fill(0);
  }
  if (path.resolve(options.destination) !== options.destination) throw fail();
  await requirePrivateDirectory(path.dirname(options.destination), fail);
  options.signal.throwIfAborted();
  await createPrivateFile(options.destination, ciphertext);
  return { kind: options.kind, id: null, file: options.destination, bytes: ciphertext.length, sha256: sha256Hex(ciphertext) };
}

export async function readSettingsJsonPart(options: {
  kind: 'settings' | 'dashboard';
  file: string;
  bytes: number;
  sha256: string;
  passphrase: string;
  signal: AbortSignal;
}) {
  options.signal.throwIfAborted();
  if (!Number.isSafeInteger(options.bytes) || options.bytes < 52 || options.bytes > maximum + 52 || !/^[a-f0-9]{64}$/.test(options.sha256))
    throw fail();
  let plaintext: Buffer | undefined;
  try {
    const { bytes: ciphertext } = await readPrivateFile(options.file, { maximum: options.bytes, exact: true, fail });
    if (ciphertext.length !== options.bytes || sha256Hex(ciphertext) !== options.sha256) throw fail();
    plaintext = await backupMetadataBytes(ciphertext, options.passphrase, true, maximum);
    options.signal.throwIfAborted();
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext));
    if (!Buffer.from(JSON.stringify(value)).equals(plaintext)) throw fail();
    return settingsJsonPayload(options.kind, value);
  } finally {
    plaintext?.fill(0);
  }
}
