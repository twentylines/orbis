declare module 'tar-stream' {
  import type { Readable, Writable } from 'node:stream';
  export function extract(): Writable & {
    on(
      event: 'entry',
      listener: (header: { name: string; type: string; size: number; mtime: Date }, body: Readable, next: (error?: Error) => void) => void,
    ): Writable;
  };
}
