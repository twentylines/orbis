import { SHA256 } from '@/common/values';
import { isWebAddress } from '@runtipi/common/schemas/theme/manifest';
import { parseOrbisVersion } from '@runtipi/common/schemas/orbis-release-channel';
import { type } from 'arktype';
import { type KeyObject, verify } from 'node:crypto';
import { maximumPackage } from './theme-files';
import { maximumPicture } from './theme-pictures';
import { notesSchema, publicKeySchema } from './theme-publication';
import { storeWithdrawalSchema, themeIdSchema, versionSchema } from './theme-schemas';

export const maximumCatalogue = 4 * 1024 * 1024;
const address = type('0 < string <= 500');
const webAddress = type('string <= 300').narrow(isWebAddress);
const count = type('0 <= number.integer <= 1000');
const pictureSchema = type({
  url: address,
  bytes: `0 < number.integer <= ${maximumPicture}`,
  sha256: SHA256,
  width: '0 < number.integer <= 8192',
  height: '0 < number.integer <= 8192',
});
export type StorePicture = typeof pictureSchema.infer;

export const releaseSchema = type({
  version: versionSchema,
  /** Version of the public names it was made with. */
  api: 'number.integer >= 1',
  'engine?': /^\d{1,4}\.\d{1,4}$/,
  /** The oldest Orbis it works with. */
  'orbis?': type('string').narrow((value) => parseOrbisVersion(value) !== null),
  date: /^\d{4}-\d{2}-\d{2}$/,
  'notes?': notesSchema,
  package: { url: address, bytes: `0 < number.integer <= ${maximumPackage}`, sha256: SHA256 },
});
export type Release = typeof releaseSchema.infer;

const entrySchema = type({
  id: themeIdSchema,
  kind: 'string',
  name: '0 < string <= 60',
  /** Only whoever holds this key can publish another version. */
  'publisher?': { name: '0 < string <= 80', 'url?': webAddress, 'key?': publicKeySchema },
  'licence?': 'string <= 60',
  'description?': 'string <= 500',
  'about?': 'string <= 8000',
  'category?': 'string <= 40',
  'keywords?': type('0 < string <= 40').array().atMostLength(20),
  'website?': webAddress,
  'source?': webAddress,
  'icon?': pictureSchema,
  'pictures?': pictureSchema.array().atMostLength(8),
  'contents?': {
    screens: type('string <= 40').array().atMostLength(40),
    icons: count,
    sounds: count,
    fonts: count,
    schemes: type('string <= 60').array().atMostLength(100),
    phone: 'boolean',
  },
  versions: releaseSchema.array().atLeastLength(1).atMostLength(200),
});
export type Entry = typeof entrySchema.infer;

export const catalogueSchema = type({
  version: '1',
  /** Counts up with every publication. An older one is never accepted again. */
  issue: 'number.integer >= 0',
  themes: entrySchema.array().atMostLength(5000),
  withdrawn: storeWithdrawalSchema.array().atMostLength(5000),
});
export type Catalogue = typeof catalogueSchema.infer;

/** Signed in front of the text, so a signature for anything else is worthless here. */
export const signedAs = 'orbis-theme-catalogue-v1\n';
const envelopeSchema = type({ signed: 'string', signature: 'string <= 200' });

/** Nothing if somebody else than the store wrote it. */
export function openCatalogue(bytes: Buffer, key: KeyObject): Catalogue | null {
  if (bytes.length > maximumCatalogue) return null;
  const { signed, signature } = envelopeSchema.assert(JSON.parse(bytes.toString()));
  if (!verify(null, Buffer.from(signedAs + signed), key, Buffer.from(signature, 'base64'))) return null;
  return catalogueSchema.assert(JSON.parse(signed));
}

export const reasonFor = ({ withdrawn }: Catalogue, id: string, version: string) =>
  withdrawn.find((entry) => entry.id === id && (entry.versions?.includes(version) ?? true))?.reason;
