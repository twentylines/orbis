import type { FileHandle } from 'node:fs/promises';
import { createInterface } from 'node:readline';

/** Passes every stored record to `read` and returns how many there were. */
export async function readHistoryLines(handle: FileHandle, limits: { records: number; lineBytes: number }, read: (value: unknown) => void) {
  const stream = handle.createReadStream({ encoding: 'utf8', autoClose: false });
  const reader = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
  let records = 0;
  try {
    for await (const line of reader) {
      if (!line) continue;
      if (++records > limits.records) throw new Error('History record count exceeds its bound');
      if (Buffer.byteLength(line) > limits.lineBytes) throw new Error('History record exceeds its bound');
      read(JSON.parse(line));
    }
  } finally {
    reader.close();
    stream.destroy();
  }
  return records;
}
