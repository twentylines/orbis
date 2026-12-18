const fail = () => new Error('The reset safety archive could not be written.');

export function resetSafetyTarHeader(name: string, bytes: number) {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9./_-]{0,99}$/.test(name) ||
    name.split('/').some((part) => !part || part === '.' || part === '..') ||
    !Number.isSafeInteger(bytes) ||
    bytes < 0
  )
    throw fail();
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'ascii');
  header.write('0000600\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  if (bytes <= 0o77777777777) header.write(`${bytes.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  else {
    let size = BigInt(bytes);
    for (let at = 135; at >= 124; at--) {
      header[at] = Number(size & 255n);
      size >>= 8n;
    }
    header[124] = (header[124] ?? 0) | 0x80;
  }
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(32, 148, 156);
  header[156] = 48;
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}
