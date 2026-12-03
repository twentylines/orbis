declare module 'yauzl' {
  type ZipEntry = {
    fileName: string;
    externalFileAttributes: number;
    uncompressedSize: number;
    compressionMethod: number;
    generalPurposeBitFlag: number;
    crc32: number;
    isEncrypted(): boolean;
  };

  export function openPromise(
    file: string,
    options: { autoClose: boolean; strictFileNames: boolean },
  ): Promise<
    import('node:events').EventEmitter & {
      entryCount: number;
      eachEntry(): AsyncIterableIterator<ZipEntry>;
      readLocalFileHeaderPromise(entry: ZipEntry): Promise<{
        fileName: Buffer;
        compressionMethod: number;
        generalPurposeBitFlag: number;
      }>;
      openReadStreamPromise(entry: ZipEntry): Promise<import('node:stream').Readable>;
      close(): void;
    }
  >;
}
