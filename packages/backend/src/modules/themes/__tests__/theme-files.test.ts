import { execFileSync } from 'node:child_process';
import { limits } from '@runtipi/common/schemas/theme/registry';
import { describe, expect, it } from 'vitest';
import { collectFiles, PackageProblem, readPackage, writePackage } from '../theme-files';
import { asZip, folder, png, zip } from './theme-package.fixture';

const problem = async (bytes: Buffer) => {
  const error = await readPackage(bytes).then(
    () => null,
    (reason) => reason,
  );
  expect(error).toBeInstanceOf(PackageProblem);
  expect(error.findings[0].fix).toBeTruthy();
  return error.findings[0].message as string;
};

describe('theme packages', () => {
  it('reads back exactly what it wrote, and writes the same bytes for the same files', async () => {
    const files = folder();
    const { bytes, places } = writePackage(files);
    expect(await readPackage(bytes)).toEqual(new Map([...files].sort()));
    expect(writePackage(new Map([...files].reverse())).bytes).toEqual(bytes);
    const place = places.get('assets/hills.png');
    expect(bytes.subarray(place?.at, (place?.at ?? 0) + (place?.bytes ?? 0))).toEqual(png());
  });

  it('reads stored files in place and checks their contents before returning them', async () => {
    const { bytes, places } = writePackage(folder());
    const padded = Buffer.concat([Buffer.alloc(17), bytes]).subarray(17);
    const files = await readPackage(padded, true);
    for (const [name, contents] of files) {
      expect(contents.buffer).toBe(padded.buffer);
      expect(contents.byteOffset - padded.byteOffset).toBe(places.get(name)?.at);
    }
    padded.writeUInt8(0, places.get('assets/hills.png')?.at);
    await expect(readPackage(padded, true)).rejects.toThrow('damaged');
    await expect(readPackage(asZip(folder()), true)).rejects.toThrow('Orbis did not pack');
    const changed = zip([
      { name: 'files.json', data: JSON.stringify({ version: 1, files: { 'theme.json': { bytes: 2, sha256: '0'.repeat(64) } } }) },
      { name: 'theme.json', data: '{}' },
    ]);
    await expect(readPackage(changed, true)).rejects.toThrow('changed after');
  });

  it('writes a zip that other programs accept', () => {
    const { bytes } = writePackage(folder());
    const script = 'import sys,io,zipfile; z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); assert z.testzip() is None; print(*z.namelist())';
    expect(execFileSync('python3', ['-I', '-c', script], { input: bytes }).toString().trim()).toBe(
      'files.json assets/hills.png theme.css theme.json',
    );
  });

  it('accepts a folder that was packed by hand, and leaves out what computers add', async () => {
    const files = new Map([...folder()].map(([name, data]) => [`my-theme/${name}`, data]));
    const read = await readPackage(
      asZip(files, [
        { name: 'my-theme/', mode: 0o040755 },
        { name: 'my-theme/.DS_Store', data: 'x' },
        { name: '__MACOSX/my-theme/._theme.json', data: 'x' },
      ]),
    );
    expect([...read.keys()].sort()).toEqual(['assets/hills.png', 'theme.css', 'theme.json']);
  });

  it.each([
    ['a path out of the folder', '../theme.json'],
    ['a path from the root', '/etc/passwd'],
    ['a path that climbs in the middle', 'assets/../../state/settings.json'],
    ['a Windows path', 'assets\\..\\theme.json'],
    ['a drive', 'C:/theme.json'],
    ['a control character', 'assets/a\u0000.png'],
    ['an empty step', 'assets//a.png'],
  ])('refuses %s', async (_what, name) => {
    await problem(asZip(folder(), [{ name, data: 'x' }]));
    expect(() => collectFiles([...folder(), [name, Buffer.from('x')]])).toThrow(PackageProblem);
  });

  it('refuses links, devices, passwords and names that are there twice', async () => {
    expect(await problem(asZip(folder(), [{ name: 'assets/a.png', data: '/etc/shadow', mode: 0o120777 }]))).toBe('This is a link, not a file.');
    expect(await problem(asZip(folder(), [{ name: 'assets/a.png', mode: 0o020666 }]))).toBe('This is a link, not a file.');
    expect(await problem(asZip(folder(), [{ name: 'assets/a.png', data: 'x', deflate: true, flags: 0x801 }]))).toBe('The package has a password.');
    expect(await problem(asZip(folder(), [{ name: 'theme.json', data: '{}' }]))).toBe('This file is there twice.');
  });

  it('stops before a small file becomes a huge one', async () => {
    const full = Buffer.alloc(limits.fileBytes);
    const bomb = zip(Array.from({ length: 6 }, (_, at) => ({ name: `assets/${at}.png`, data: full, deflate: true })));
    expect(bomb.length).toBeLessThan(100_000);
    expect(await problem(bomb)).toBe('The folder is larger than 32 MB.');
    expect(await problem(zip([{ name: 'theme.json', data: full, deflate: true, claimed: 10 }]))).toBe('This package is damaged.');
    expect(await problem(zip(Array.from({ length: 1001 }, (_, at) => ({ name: `assets/${at}` }))))).toBe('The package has more than 256 files.');
  });

  it('notices a damaged, cut or changed package', async () => {
    const { bytes, places } = writePackage(folder());
    const flipped = Buffer.from(bytes);
    flipped.writeUInt8(1, (places.get('assets/hills.png')?.at ?? 0) + 30);
    expect(await problem(flipped)).toBe('This package is damaged.');
    for (const length of [0, 3, 4, 100, bytes.length - 1]) await problem(bytes.subarray(0, length));
    expect(await problem(Buffer.from('<html>'))).toBe('This is not a theme package.');

    const listed = await readPackage(bytes);
    const list = { version: 1, files: { 'theme.json': { bytes: 1, sha256: 'a'.repeat(64) } } };
    expect(await problem(asZip(listed, [{ name: 'files.json', data: JSON.stringify(list) }]))).toBe(
      'This file was changed after the package was made.',
    );
    const missing = { version: 1, files: { 'assets/gone.png': { bytes: 1, sha256: 'a'.repeat(64) } } };
    expect(await problem(asZip(listed, [{ name: 'files.json', data: JSON.stringify(missing) }]))).toBe('This file is missing from the package.');
    expect(await problem(asZip(listed, [{ name: 'files.json', data: '[' }]))).toBe('This package is damaged.');
  });

  it('never fails in another way on random bytes', async () => {
    const { bytes } = writePackage(folder());
    let seed = 7;
    const random = (below: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % below;
    };
    for (let round = 0; round < 300; round++) {
      const changed = Buffer.from(bytes);
      for (let count = 0; count <= random(6); count++) changed[random(changed.length)] = random(256);
      await readPackage(changed).catch((error) => expect(error).toBeInstanceOf(PackageProblem));
    }
  });
});
