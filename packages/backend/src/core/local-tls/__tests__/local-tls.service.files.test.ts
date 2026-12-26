import { execFile } from 'node:child_process';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { promisify } from 'node:util';
import { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { LocalTlsService } from '../local-tls.service';
import { SystemService } from '@/modules/system/system.service';

vi.mock('@/common/constants', async (original) => {
  const constants = await original<typeof import('@/common/constants')>();
  const temporary = process.env.TMPDIR;
  if (!temporary || !path.isAbsolute(temporary)) throw new Error('Real TLS tests need a project-scoped TMPDIR');
  return { ...constants, DATA_DIR: temporary };
});

const openssl = promisify(execFile);
const DAY = 86_400_000;

describe('LocalTlsService with real OpenSSL material', { timeout: 30_000 }, () => {
  let dataDir: string;
  let folder: string;
  let service: LocalTlsService;
  const logger = mock<LoggerService>();
  const read = (name: string) => fs.readFile(path.join(folder, name), 'utf8');
  const cert = async (name: string) => new X509Certificate(await read(name));

  beforeEach(async () => {
    vi.clearAllMocks();
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-tls-'));
    folder = path.join(dataDir, 'traefik', 'tls');
    await fs.mkdir(folder, { recursive: true });

    const configuration = mock<ConfigurationService>();
    configuration.get.mockReturnValue({ dataDir } as never);
    service = new LocalTlsService(configuration, new FilesystemService(logger), logger);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  async function legacy(days = 365) {
    await openssl('openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      String(days),
      '-subj',
      '/CN=old.lan',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-keyout',
      path.join(folder, 'key.pem'),
      '-out',
      path.join(folder, 'cert.pem'),
    ]);
    return read('cert.pem');
  }

  it('creates constrained certificates, verifies the chain, restricts keys, and reuses unchanged material', async () => {
    await service.ensure('tipi.lan');
    const root = await cert('ca.pem');
    const leaf = await cert('cert.pem');
    expect(root.ca).toBe(true);
    expect(leaf.ca).toBe(false);
    expect(leaf.subjectAltName).toBe('DNS:tipi.lan, DNS:*.tipi.lan');
    expect(leaf.keyUsage).toContain('1.3.6.1.5.5.7.3.1');
    expect(Date.parse(leaf.validTo)).toBeLessThanOrEqual(Date.parse(root.validTo));
    expect(Date.parse(root.validTo) - Date.parse(root.validFrom)).toBe(3650 * DAY);
    const { stdout } = await openssl('openssl', ['x509', '-text', '-noout', '-in', path.join(folder, 'ca.pem')]);
    expect(stdout).toContain('Certificate Sign, CRL Sign');
    await openssl('openssl', ['verify', '-purpose', 'sslserver', '-CAfile', path.join(folder, 'ca.pem'), path.join(folder, 'cert.pem')]);
    for (const name of ['ca-key.pem', 'key.pem']) {
      expect((await fs.stat(path.join(folder, name))).mode & 0o777).toBe(0o600);
    }
    await service.ensure('tipi.lan');
    expect((await cert('cert.pem')).fingerprint256).toBe(leaf.fingerprint256);
    expect((await cert('ca.pem')).fingerprint256).toBe(root.fingerprint256);
  });

  it('covers the old name too while the new one is tried', async () => {
    await service.ensure('tipi.lan');
    await service.ensure('new.lan', 'tipi.lan');
    expect((await cert('cert.pem')).subjectAltName).toBe('DNS:new.lan, DNS:*.new.lan, DNS:tipi.lan, DNS:*.tipi.lan');
  });

  it('preserves legacy trust without a marker, even when changing domains', async () => {
    const original = await legacy();
    await service.ensure('new.lan');
    expect(await read('ca.pem')).toBe(original);
    expect((await cert('cert.pem')).subjectAltName).toBe('DNS:new.lan, DNS:*.new.lan');
    await service.ensure('another.lan');
    expect(await read('ca.pem')).toBe(original);
  });

  it('renews an expiring leaf without rotating its root', async () => {
    await service.ensure('tipi.lan');
    const root = await read('ca.pem');
    const request = path.join(folder, 'expiring.csr');
    const expiringLeaf = path.join(folder, 'expiring.pem');
    await openssl('openssl', [
      'req',
      '-new',
      '-key',
      path.join(folder, 'key.pem'),
      '-subj',
      '/CN=tipi.lan',
      '-addext',
      'basicConstraints=critical,CA:FALSE',
      '-addext',
      'keyUsage=critical,digitalSignature,keyEncipherment',
      '-addext',
      'extendedKeyUsage=serverAuth',
      '-addext',
      'subjectAltName=DNS:tipi.lan,DNS:*.tipi.lan',
      '-out',
      request,
    ]);
    await openssl('openssl', [
      'x509',
      '-req',
      '-in',
      request,
      '-copy_extensions',
      'copy',
      '-CA',
      path.join(folder, 'ca.pem'),
      '-CAkey',
      path.join(folder, 'ca-key.pem'),
      '-set_serial',
      '123',
      '-days',
      '1',
      '-out',
      expiringLeaf,
    ]);
    await openssl('openssl', [
      'verify',
      '-purpose',
      'sslserver',
      '-verify_hostname',
      'tipi.lan',
      '-CAfile',
      path.join(folder, 'ca.pem'),
      expiringLeaf,
    ]);
    const expiring = await cert('expiring.pem');
    expect(Date.parse(expiring.validTo) - Date.parse(expiring.validFrom)).toBe(DAY);
    await fs.rename(expiringLeaf, path.join(folder, 'cert.pem'));
    const leaf = await read('cert.pem');
    await service.ensure('tipi.lan');
    expect(await read('ca.pem')).toBe(root);
    expect(await read('cert.pem')).not.toBe(leaf);
    expect(Date.parse((await cert('cert.pem')).validTo)).toBeGreaterThan(Date.now() + 360 * DAY);
  });

  it('caps short-lived migrated certificates and rotates expired roots', async () => {
    const original = await legacy(2);
    await service.ensure('tipi.lan');
    expect(await read('ca.pem')).toBe(original);
    const root = await cert('ca.pem');
    const leaf = await cert('cert.pem');
    expect(Date.parse(leaf.validTo)).toBeLessThanOrEqual(Date.parse(root.validTo));
    expect(Date.parse(leaf.validTo) - Date.parse(leaf.validFrom)).toBe(DAY);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3 * DAY);
    await service.ensure('tipi.lan');
    expect(await read('ca.pem')).not.toBe(original);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('install it on clients'));
  });

  it('retains legacy material when a staged signing key becomes invalid', async () => {
    const original = await legacy();
    const key = await read('key.pem');
    const chmod = fs.chmod.bind(fs);
    vi.spyOn(fs, 'chmod').mockImplementation(async (file, mode) => {
      await chmod(file, mode);
      if (String(file).endsWith('/key.pem')) {
        await fs.writeFile(path.join(path.dirname(String(file)), 'ca-key.pem'), 'invalid signing key');
      }
    });
    await expect(service.ensure('tipi.lan')).rejects.toThrow();
    expect(await read('cert.pem')).toBe(original);
    expect(await read('key.pem')).toBe(key);
    await expect(fs.stat(path.join(folder, 'ca.pem'))).rejects.toThrow();
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('certificate ready'));
  });

  it('retains trusted legacy files when staging storage fails', async () => {
    const original = await legacy();
    const key = await read('key.pem');
    vi.spyOn(fs, 'copyFile').mockRejectedValueOnce(new Error('storage failure'));

    await expect(service.ensure('new.lan')).rejects.toThrow('storage failure');
    expect(await read('cert.pem')).toBe(original);
    expect(await read('key.pem')).toBe(key);
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('certificate ready'));
  });

  it('ends with matching pairs of the same root wherever the installation is cut', async () => {
    const original = await legacy();
    const start = path.join(dataDir, 'start');
    await fs.cp(folder, start, { recursive: true });
    const real = { rename: fs.rename.bind(fs), copyFile: fs.copyFile.bind(fs), rm: fs.rm.bind(fs) };
    let cuts = 0;
    for (let finished = false; !finished; cuts++) {
      await real.rm(folder, { recursive: true });
      await fs.cp(start, folder, { recursive: true });
      let left = cuts;
      const cut =
        <A extends unknown[], R>(work: (...args: A) => Promise<R>) =>
        async (...args: A) => {
          if (left-- <= 0) throw new Error('power cut');
          return work(...args);
        };
      const spies = [
        vi.spyOn(fs, 'rename').mockImplementation(cut(real.rename)),
        vi.spyOn(fs, 'copyFile').mockImplementation(cut(real.copyFile)),
        vi.spyOn(fs, 'rm').mockImplementation(cut(real.rm)),
      ];
      finished = await service.ensure('new.lan', 'old.lan').then(
        () => true,
        () => false,
      );
      for (const spy of spies) spy.mockRestore();
      await service.ensure('new.lan');
      expect(await read('ca.pem')).toBe(original);
      expect((await cert('cert.pem')).checkPrivateKey(createPrivateKey(await read('key.pem')))).toBe(true);
      expect((await cert('ca.pem')).checkPrivateKey(createPrivateKey(await read('ca-key.pem')))).toBe(true);
      expect((await cert('cert.pem')).subjectAltName).toContain('DNS:new.lan');
      expect((await fs.stat(path.join(folder, 'key.pem'))).mode & 0o777).toBe(0o600);
      expect((await fs.readdir(folder)).filter((name) => name.includes('local-tls'))).toEqual([]);
    }
    expect(cuts).toBeGreaterThan(12);
  });

  it.each(['ca.pem', 'cert.pem'])('preserves installed material when reading %s fails transiently', async (name) => {
    await service.ensure('tipi.lan');
    const names = ['ca.pem', 'ca-key.pem', 'cert.pem', 'key.pem'];
    const originals = await Promise.all(names.map(read));
    const readFile = fs.readFile.bind(fs);
    const failure = Object.assign(new Error('transient read failure'), { code: 'EIO' });
    let failed = false;

    vi.spyOn(fs, 'readFile').mockImplementation(async (...args) => {
      if (!failed && String(args[0]) === path.join(folder, name)) {
        failed = true;
        throw failure;
      }
      return readFile(...args);
    });

    await expect(service.ensure('tipi.lan')).rejects.toBe(failure);
    expect(await Promise.all(names.map(read))).toEqual(originals);
  });

  it('preserves installed material when OpenSSL cannot be started during validation', async () => {
    await service.ensure('tipi.lan');
    const names = ['ca.pem', 'ca-key.pem', 'cert.pem', 'key.pem'];
    const originals = await Promise.all(names.map(read));
    vi.stubEnv('PATH', dataDir);

    await expect(service.ensure('tipi.lan')).rejects.toMatchObject({ code: 'ENOENT', syscall: 'spawn openssl' });
    expect(await Promise.all(names.map(read))).toEqual(originals);
  });

  it('preserves installed material when OpenSSL exits 2 because it cannot load the root verification target', async () => {
    await service.ensure('tipi.lan');
    const names = ['ca.pem', 'ca-key.pem', 'cert.pem', 'key.pem'];
    const originals = await Promise.all(names.map(read));
    const { stdout } = await openssl('sh', ['-c', 'command -v openssl']);
    const bin = path.join(dataDir, 'bin');
    await fs.mkdir(bin);
    await fs.writeFile(
      path.join(bin, 'openssl'),
      [
        '#!/bin/sh',
        'if [ "$1" = verify ]; then',
        '  echo "Could not open file or uri for loading certificate file" >&2',
        '  echo "Unable to load certificate file" >&2',
        '  exit 2',
        'fi',
        'exec "$LOCAL_TLS_OPENSSL" "$@"',
      ].join('\n'),
      { mode: 0o700 },
    );
    vi.stubEnv('LOCAL_TLS_OPENSSL', stdout.trim());
    vi.stubEnv('PATH', bin);
    logger.warn.mockClear();
    logger.info.mockClear();

    await expect(service.ensure('new.lan')).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining('Unable to load certificate file'),
    });
    expect(await Promise.all(names.map(read))).toEqual(originals);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('replaces a root rejected by OpenSSL for an unknown critical extension', async () => {
    await legacy();
    const extensions = path.join(dataDir, 'root.cnf');
    await fs.writeFile(extensions, 'basicConstraints=critical,CA:TRUE\n1.2.3.4=critical,DER:01:01:FF');
    await openssl('openssl', [
      'x509',
      '-in',
      path.join(folder, 'cert.pem'),
      '-signkey',
      path.join(folder, 'key.pem'),
      '-extfile',
      extensions,
      '-out',
      path.join(folder, 'rejected.pem'),
    ]);
    await fs.rename(path.join(folder, 'rejected.pem'), path.join(folder, 'cert.pem'));
    const rejected = await read('cert.pem');

    await service.ensure('tipi.lan');
    expect(await read('ca.pem')).not.toBe(rejected);
    await openssl('openssl', ['verify', '-purpose', 'sslserver', '-CAfile', path.join(folder, 'ca.pem'), path.join(folder, 'cert.pem')]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('install it on clients'));
  });

  const names = ['ca.pem', 'ca-key.pem', 'cert.pem', 'key.pem'];
  const leftByEarlier = async () => {
    const stage = path.join(folder, '.local-tls-earlier');
    await fs.mkdir(stage);
    for (const name of await fs.readdir(folder))
      if (names.includes(name)) await fs.copyFile(path.join(folder, name), path.join(stage, `${name}.backup`));
  };
  const works = async (root: string) => {
    expect(await read('ca.pem')).toBe(root);
    expect((await cert('cert.pem')).checkPrivateKey(createPrivateKey(await read('key.pem')))).toBe(true);
    expect((await cert('cert.pem')).subjectAltName).toBe('DNS:new.lan, DNS:*.new.lan');
    expect((await fs.readdir(folder)).filter((name) => name.startsWith('.'))).toEqual([]);
  };

  it.each([0, 1, 2, 3, 4])('goes on with the same root after an earlier version replaced %i files and was cut off', async (replaced) => {
    const original = await legacy();
    const later = path.join(dataDir, 'later');
    await fs.cp(folder, later, { recursive: true });
    await leftByEarlier();
    const real = folder;
    const made = mock<ConfigurationService>();
    made.get.mockReturnValue({ dataDir: path.join(dataDir, 'made') } as never);
    await fs.mkdir(path.join(dataDir, 'made', 'traefik'), { recursive: true });
    await fs.rename(later, path.join(dataDir, 'made', 'traefik', 'tls'));
    await new LocalTlsService(made, new FilesystemService(logger), logger).ensure('new.lan');
    for (const name of names.slice(0, replaced)) await fs.copyFile(path.join(dataDir, 'made', 'traefik', 'tls', name), path.join(real, name));
    await service.ensure('new.lan');
    await works(original);
  });

  it('never replaces a root that works by the one an earlier version put aside', async () => {
    await legacy();
    await leftByEarlier();
    for (const name of ['cert.pem', 'key.pem']) await fs.rm(path.join(folder, name));
    const stage = path.join(folder, '.local-tls-earlier');
    await fs.rename(stage, path.join(dataDir, 'aside'));
    await service.ensure('new.lan');
    const trusted = await read('ca.pem');
    await fs.rename(path.join(dataDir, 'aside'), stage);
    await service.ensure('new.lan');
    await works(trusted);
    expect(await fs.readdir(path.join(folder, 'kept.local-tls-earlier'))).toEqual(['cert.pem.backup', 'key.pem.backup']);
  });

  it('brings the root back that an earlier version put aside if none is left that works', async () => {
    const original = await legacy();
    await leftByEarlier();
    for (const name of ['cert.pem', 'key.pem']) await fs.writeFile(path.join(folder, name), '');
    await service.ensure('new.lan');
    await works(original);
  });

  it('is not blocked by originals that were only half copied, and deletes none of them', async () => {
    const original = await legacy();
    const stage = path.join(folder, '.local-tls-earlier');
    await fs.mkdir(stage);
    await fs.writeFile(path.join(stage, 'cert.pem.backup'), original.slice(0, 40));
    await service.ensure('new.lan');
    expect(await read('ca.pem')).toBe(original);
    expect(await fs.readdir(path.join(folder, 'kept.local-tls-earlier'))).toEqual(['cert.pem.backup']);
  });

  it('repairs a half-replaced leaf even when the certificate is still valid', async () => {
    await service.ensure('tipi.lan');
    const root = await read('ca.pem');
    const leaf = await read('cert.pem');
    await fs.copyFile(path.join(folder, 'ca-key.pem'), path.join(folder, 'key.pem'));
    await service.ensure('tipi.lan');
    expect(await read('ca.pem')).toBe(root);
    expect(await read('cert.pem')).not.toBe(leaf);
    expect((await cert('cert.pem')).checkPrivateKey(createPrivateKey(await read('key.pem')))).toBe(true);
  });

  it('replaces mismatched roots and corrupt leaves with valid material', async () => {
    await service.ensure('tipi.lan');
    const root = await read('ca.pem');
    await fs.copyFile(path.join(folder, 'key.pem'), path.join(folder, 'ca-key.pem'));
    await fs.writeFile(path.join(folder, 'cert.pem'), '');
    await service.ensure('tipi.lan');
    expect(await read('ca.pem')).not.toBe(root);
    await openssl('openssl', ['verify', '-purpose', 'sslserver', '-CAfile', path.join(folder, 'ca.pem'), path.join(folder, 'cert.pem')]);
  });
  it('serializes simultaneous certificate work without replacing the new trust root', async () => {
    await Promise.all([service.ensure('first.lan'), service.ensure('second.lan'), service.ensure('second.lan')]);
    const root = await read('ca.pem');
    const leaf = await read('cert.pem');
    expect((await cert('cert.pem')).subjectAltName).toBe('DNS:second.lan, DNS:*.second.lan');
    await service.ensure('second.lan');
    expect(await read('ca.pem')).toBe(root);
    expect(await read('cert.pem')).toBe(leaf);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it.each(['bad/domain', '-bad.lan', `${'a'.repeat(64)}.lan`, `${'a.'.repeat(127)}lan`])(
    'rejects invalid DNS names without changing storage: %s',
    async (domain) => {
      const before = await fs.readdir(folder);
      await expect(service.ensure(domain)).rejects.toThrow('Invalid local TLS domain');
      expect(await fs.readdir(folder)).toEqual(before);
    },
  );

  it('refuses a symlinked TLS directory before writing to its target', async () => {
    const target = path.join(dataDir, 'untouched');
    await fs.mkdir(target);
    await fs.rmdir(folder);
    await fs.symlink(target, folder);
    await expect(service.ensure('tipi.lan')).rejects.toThrow('Local TLS storage must use real directories');
    expect(await fs.readdir(target)).toEqual([]);
  });

  it('refuses linked certificate material without reading or replacing it', async () => {
    await service.ensure('tipi.lan');
    const original = await read('ca.pem');
    const separate = path.join(dataDir, 'separate.pem');
    await fs.writeFile(separate, original);
    await fs.unlink(path.join(folder, 'ca.pem'));
    await fs.symlink(separate, path.join(folder, 'ca.pem'));
    await expect(service.ensure('tipi.lan')).rejects.toThrow('Invalid local TLS material');
    expect((await fs.lstat(path.join(folder, 'ca.pem'))).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(separate, 'utf8')).toBe(original);
  });

  it('downloads the actual public trust root and refuses to substitute the served leaf', async () => {
    await service.ensure('tipi.lan');
    const configuration = mock<ConfigurationService>();
    configuration.get.calledWith('directories').mockReturnValue({ dataDir } as never);
    const system = new SystemService(configuration, new FilesystemService(logger), {} as never);
    const root = new X509Certificate(await system.getLocalCertificate());
    expect(root.fingerprint256).toBe((await cert('ca.pem')).fingerprint256);
    expect(root.fingerprint256).not.toBe((await cert('cert.pem')).fingerprint256);
    expect(await system.getLocalCertificate()).not.toContain('PRIVATE KEY');
    await fs.unlink(path.join(folder, 'ca.pem'));
    await expect(system.getLocalCertificate()).rejects.toMatchObject({ status: 404 });
  });
  it('recovers from a rejected queued attempt without changing the existing trust root', async () => {
    const original = await legacy();
    const copy = vi.spyOn(fs, 'copyFile').mockRejectedValueOnce(new Error('temporary storage failure'));
    await expect(service.ensure('new.lan')).rejects.toThrow('temporary storage failure');
    copy.mockRestore();
    await service.ensure('new.lan');
    expect(await read('ca.pem')).toBe(original);
    expect((await cert('cert.pem')).subjectAltName).toBe('DNS:new.lan, DNS:*.new.lan');
  });

  it('reuses valid certificates without writing when TLS storage is read-only', async () => {
    await service.ensure('tipi.lan');
    const erofs = () => Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
    const mkdir = vi.spyOn(fs, 'mkdir').mockRejectedValue(erofs());
    const mkdtemp = vi.spyOn(fs, 'mkdtemp').mockRejectedValue(erofs());
    const chmod = vi.spyOn(fs, 'chmod').mockRejectedValue(erofs());

    await expect(service.ensure('tipi.lan')).resolves.toBeUndefined();
    expect(mkdtemp).not.toHaveBeenCalled();
    expect(chmod).not.toHaveBeenCalled();

    mkdir.mockRestore();
    mkdtemp.mockRestore();
    chmod.mockRestore();
  });

  it('warns without failing when existing valid keys cannot be chmodded on read-only storage', async () => {
    await service.ensure('tipi.lan');
    await fs.chmod(path.join(folder, 'key.pem'), 0o644);
    const erofs = Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
    const mkdtemp = vi.spyOn(fs, 'mkdtemp').mockRejectedValue(erofs);
    const chmod = vi.spyOn(fs, 'chmod').mockRejectedValue(erofs);

    await expect(service.ensure('tipi.lan')).resolves.toBeUndefined();
    expect(mkdtemp).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('read-only'));

    mkdtemp.mockRestore();
    chmod.mockRestore();
  });

  it('rejects with EROFS when certificates are missing on read-only storage', async () => {
    const erofs = Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
    const mkdtemp = vi.spyOn(fs, 'mkdtemp').mockRejectedValue(erofs);

    await expect(service.ensure('tipi.lan')).rejects.toMatchObject({ code: 'EROFS' });
    mkdtemp.mockRestore();
  });
});
