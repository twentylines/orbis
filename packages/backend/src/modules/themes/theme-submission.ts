import { DeskRefusal, maximumLetter } from './theme-desk';
import { writeZip } from './theme-files';
import { letterSize, type Publish, readLetter } from './theme-publication';

export const attachmentLimit = 25 * 1024 * 1024;
export const tooLarge = 'GitHub accepts ZIP files up to 25 MB. Make the pictures or sounds smaller and try again.';
const letterName = 'letter.json';
const packageName = 'theme.orbis';

export function githubRepository(url: URL) {
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
  const raw = url.hostname === 'raw.githubusercontent.com' && /^\/([\w-]+)\/([\w.-]+)\/.+\/catalogue\.json$/.exec(url.pathname);
  if (raw) return `${raw[1]}/${raw[2]}`;
  const pages = /^([\w-]+)\.github\.io$/.exec(url.hostname);
  const project = /^\/([\w.-]+)\/catalogue\.json$/.exec(url.pathname);
  return pages && project ? `${pages[1]}/${project[1]}` : null;
}

export function submissionZip(letter: string, bytes?: Buffer) {
  const files: [string, Buffer][] = [[letterName, Buffer.from(letter)]];
  if (bytes) files.push([packageName, bytes]);
  return writeZip(files).bytes;
}

const overhead = submissionZip('', Buffer.alloc(0)).length;
export const submissionSize = (statement: Publish) => overhead + letterSize(statement) + statement.bytes;

export function unpackSubmission(zip: Buffer) {
  if (zip.length > attachmentLimit) throw new DeskRefusal(tooLarge);
  const invalid = new DeskRefusal('Attach the original ZIP from Orbis without changing or repacking it.');
  let offset = 0;
  const take = (name: string, maximum: number) => {
    const start = offset + 30 + name.length;
    if (start > zip.length) throw invalid;
    const size = zip.readUInt32LE(offset + 18);
    if (!size || size > maximum || start + size > zip.length) throw invalid;
    offset = start + size;
    return zip.subarray(start, offset);
  };
  const letter = take(letterName, maximumLetter).toString();
  const read = readLetter(letter);
  if (!read) throw new DeskRefusal('The signature is not right. Save a new ZIP from Orbis.');
  const bytes = read.statement.action === 'publish' ? take(packageName, attachmentLimit) : undefined;
  if (!submissionZip(letter, bytes).equals(zip)) throw invalid;
  return { read, bytes: bytes ?? null };
}

export const gistPart = 6 * 1024 * 1024;
export const gistName = (index: number) => `orbis-theme.zip.${index + 1}.base64`;
export const gistBody = (login: string, gist: string, revision: string, digest: string, parts: number) =>
  `### Theme ZIP\n\nhttps://gist.github.com/${login}/${gist}/${revision}\n\nParts: ${parts}\nSHA256: ${digest}`;
