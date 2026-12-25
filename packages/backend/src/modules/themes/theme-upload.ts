import { isRecord } from '@/common/values';
import { type ArgumentsHost, BadRequestException, Catch, ConflictException, PayloadTooLargeException } from '@nestjs/common';
import { AnyFilesInterceptor } from '@nestjs/platform-express';
import { limits } from '@runtipi/common/schemas/theme/registry';
import { type } from 'arktype';
import type { Request, Response } from 'express';
import type { Readable } from 'node:stream';
import { collectFiles, LIST, maximumUpload, maximumParts, readPackage } from './theme-files';
import { RefusedTheme } from './theme-store.service';

@Catch(ConflictException, RefusedTheme)
export class ThemeUploadProblems {
  catch(error: ConflictException | RefusedTheme, host: ArgumentsHost) {
    host.switchToHttp().getResponse<Response>().status(error.getStatus()).json(error.getResponse());
  }
}

type Incoming = { fieldname: string; stream: Readable };
export type Upload = { fieldname: string; buffer: Buffer };
type Done = (error: Error | null, info?: { buffer: Buffer }) => void;

const received = new WeakMap<Request, number>();

/** Keeps files in memory like the usual storage does, but counts all of them together. */
const storage = {
  _handleFile(request: Request, { stream }: Incoming, done: Done) {
    const chunks: Buffer[] = [];
    let failed = false;
    stream.on('data', (chunk: Buffer) => {
      const total = (received.get(request) ?? 0) + chunk.length;
      received.set(request, total);
      if (total <= maximumUpload) return void chunks.push(chunk);
      chunks.length = 0;
      if (!failed)
        done(
          new PayloadTooLargeException(
            `The folder is larger than ${limits.folderBytes / 1024 / 1024} MB. Save pictures smaller, for example as webp.`,
          ),
        );
      failed = true;
    });
    stream.once('error', (error) => {
      if (!failed) done(error);
      failed = true;
    });
    stream.once('end', () => {
      if (!failed) done(null, { buffer: Buffer.concat(chunks) });
    });
  },
  _removeFile(_request: Request, _file: unknown, done: (error: Error | null) => void) {
    done(null);
  },
};

/** One package in the field "package", or one field per file of a folder, named after its path. */
export const ThemeUpload = AnyFilesInterceptor({
  storage,
  limits: { fileSize: maximumUpload, files: maximumParts, parts: maximumParts, fields: 0, fieldNameSize: 400 },
});

const textFiles = type({ files: type({ '[string]': 'string' }) }).onUndeclaredKey('reject');

/** The list of a package says nothing about files that somebody changed since. */
function ownFiles(sent: Parameters<typeof collectFiles>[0]) {
  const files = collectFiles(sent);
  files.delete(LIST);
  return files;
}

export async function sentFiles(body: unknown, uploads: Upload[] = []): Promise<Map<string, Uint8Array>> {
  const [first] = uploads;
  if (first?.fieldname === 'package' && uploads.length === 1) return readPackage(first.buffer);
  if (first) return ownFiles(uploads.map(({ fieldname, buffer }) => [fieldname, buffer] as const));
  const given = textFiles(isRecord(body) ? body : {});
  if (given instanceof type.errors) throw new BadRequestException('Choose an .orbis file, a .zip file or the folder of a theme.');
  return ownFiles(Object.entries(given.files).map(([path, text]) => [path, Buffer.from(text)] as const));
}
