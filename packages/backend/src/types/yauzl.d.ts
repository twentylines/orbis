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
  type ZipArchive = import('node:events').EventEmitter & {
    entryCount: number;
    eachEntry(): AsyncIterableIterator<ZipEntry>;
    readLocalFileHeaderPromise(entry: ZipEntry, options: { minimal: true }): Promise<{ fileDataStart: number }>;
    readLocalFileHeaderPromise(entry: ZipEntry): Promise<{
      fileName: Buffer;
      compressionMethod: number;
      generalPurposeBitFlag: number;
    }>;
    openReadStreamPromise(entry: ZipEntry): Promise<import('node:stream').Readable>;
    close(): void;
  };

  export function openPromise(file: string, options: { autoClose: boolean; strictFileNames: boolean }): Promise<ZipArchive>;
  export function fromBufferPromise(buffer: Buffer, options: { strictFileNames: boolean }): Promise<ZipArchive>;
}
