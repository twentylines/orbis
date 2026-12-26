import { isMissing } from '@/common/read-private-file';
import { execFile } from 'node:child_process';
import { createPrivateKey, randomBytes, X509Certificate } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { Injectable } from '@nestjs/common';
import { ConfigurationService } from '../config/configuration.service';
import { FilesystemService } from '../filesystem/filesystem.service';
import { LoggerService } from '../logger/logger.service';

const execute = promisify(execFile);
const openssl = (file: string, args: string[]) => execute(file, args, { timeout: 30_000, maxBuffer: 1024 * 1024 });
const DAY = 86_400_000;
const MATERIAL = ['ca.pem', 'ca-key.pem', 'cert.pem', 'key.pem'];
const STAGE = '.local-tls-';
/** Complete, and only waiting to be put in place. Once it has this name, nothing else counts any more. */
const READY = `${STAGE}ready`;

/** What was written survives a power cut from here on. */
async function certain(file: string) {
  const handle = await fs.open(file);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

const isTlsName = (name: string) =>
  name.length <= 253 &&
  name.split('.').every((label) => label.length <= 63) &&
  /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(name);

@Injectable()
export class LocalTlsService {
  private writes: Promise<void> = Promise.resolve();
  constructor(
    private readonly configuration: ConfigurationService,
    private readonly filesystem: FilesystemService,
    private readonly logger: LoggerService,
  ) {}

  /** With `alsoFor`, a certificate that has to be made covers that name too. */
  public ensure(localDomain?: string, alsoFor?: string) {
    const operation = this.writes.then(() => this.ensureSerial(localDomain, alsoFor));
    this.writes = operation.catch(() => undefined);
    return operation;
  }

  private async ensureSerial(localDomain?: string, alsoFor?: string) {
    if (!localDomain) return;
    if (!isTlsName(localDomain)) throw new Error('Invalid local TLS domain');
    const names = alsoFor && alsoFor !== localDomain && isTlsName(alsoFor) ? [localDomain, alsoFor] : [localDomain];

    const { dataDir } = this.configuration.get('directories');
    const folder = this.filesystem.getSafeFilePath(path.join(dataDir, 'traefik', 'tls'));
    for (const directory of [dataDir, path.dirname(folder), folder]) {
      if (directory !== dataDir) {
        try {
          await fs.mkdir(directory, { mode: 0o700 });
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'EROFS') {
            const exists = await fs.lstat(directory).catch(() => null);
            if (!exists) throw error;
          } else if (code !== 'EEXIST') {
            throw error;
          }
        }
      }
      const details = await fs.lstat(directory);
      if (!details.isDirectory() || details.isSymbolicLink()) throw new Error('Local TLS storage must use real directories');
    }

    await this.repair(folder);

    const existingRoot = await this.validRoot(folder, 'ca.pem', 'ca-key.pem');
    if (existingRoot && (await this.validLeaf(folder, existingRoot, localDomain))) {
      for (const name of ['ca-key.pem', 'key.pem']) {
        const keyPath = path.join(folder, name);
        const details = await fs.lstat(keyPath);
        if ((details.mode & 0o777) !== 0o600) {
          await fs.chmod(keyPath, 0o600).catch((error) => {
            if ((error as NodeJS.ErrnoException).code === 'EROFS') {
              this.logger.warn(`Could not tighten permissions on ${keyPath} because local TLS storage is read-only.`);
              return;
            }
            throw error;
          });
        }
      }
      return;
    }

    const stage = await fs.mkdtemp(path.join(folder, STAGE));

    try {
      await fs.chmod(stage, 0o700);
      const root = existingRoot
        ? { cert: path.join(folder, 'ca.pem'), key: path.join(folder, 'ca-key.pem') }
        : (await this.validRoot(folder, 'cert.pem', 'key.pem'))
          ? { cert: path.join(folder, 'cert.pem'), key: path.join(folder, 'key.pem') }
          : undefined;

      if (root) {
        await fs.copyFile(root.cert, path.join(stage, 'ca.pem'));
        await fs.copyFile(root.key, path.join(stage, 'ca-key.pem'));
      } else {
        await openssl('openssl', [
          'req',
          '-x509',
          '-newkey',
          'rsa:4096',
          '-nodes',
          '-sha256',
          '-days',
          '3650',
          '-subj',
          '/O=Orbis/CN=Orbis Local CA',
          '-addext',
          'basicConstraints=critical,CA:TRUE',
          '-addext',
          'keyUsage=critical,keyCertSign,cRLSign',
          '-keyout',
          path.join(stage, 'ca-key.pem'),
          '-out',
          path.join(stage, 'ca.pem'),
        ]);
      }

      await fs.chmod(path.join(stage, 'ca-key.pem'), 0o600);
      const issuer = await this.validRoot(stage, 'ca.pem', 'ca-key.pem');
      if (!issuer) throw new Error('Generated local TLS CA is invalid');

      const days = Math.min(365, Math.floor((Date.parse(issuer.validTo) - Date.now()) / DAY));
      await fs.writeFile(
        path.join(stage, 'leaf.cnf'),
        [
          'basicConstraints=critical,CA:FALSE',
          'keyUsage=critical,digitalSignature,keyEncipherment',
          'extendedKeyUsage=serverAuth',
          `subjectAltName=${names.map((name) => `DNS:${name},DNS:*.${name}`).join(',')}`,
        ].join('\n'),
      );

      await openssl('openssl', [
        'req',
        '-new',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-sha256',
        '-subj',
        `/CN=${localDomain}`,
        '-keyout',
        path.join(stage, 'key.pem'),
        '-out',
        path.join(stage, 'leaf.csr'),
      ]);
      await fs.chmod(path.join(stage, 'key.pem'), 0o600);

      await openssl('openssl', [
        'x509',
        '-req',
        '-in',
        path.join(stage, 'leaf.csr'),
        '-CA',
        path.join(stage, 'ca.pem'),
        '-CAkey',
        path.join(stage, 'ca-key.pem'),
        '-set_serial',
        `0x${randomBytes(16).toString('hex')}`,
        '-days',
        String(days),
        '-sha256',
        '-extfile',
        path.join(stage, 'leaf.cnf'),
        '-out',
        path.join(stage, 'cert.pem'),
      ]);
      if (!(await this.validLeaf(stage, issuer, localDomain, 0))) throw new Error('Generated local TLS certificate is invalid');

      await this.install(folder, stage);

      if (!root) {
        this.logger.warn('Local TLS root CA replaced or created. Download the root certificate and install it on clients to trust local HTTPS.');
      } else if (root.cert === path.join(folder, 'cert.pem')) {
        this.logger.info('Preserved the existing trusted local TLS CA while migrating to a separate server certificate.');
      }
      this.logger.info(`Local TLS certificate ready for ${localDomain}`);
    } finally {
      await fs.rm(stage, { recursive: true, force: true });
    }
  }

  /** Finishes or takes back what a power cut or a full disk interrupted. */
  private async repair(folder: string) {
    await this.putInPlace(folder);
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      if (!entry.name.startsWith(STAGE)) continue;
      if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('Unresolved local TLS recovery storage');
      const stage = path.join(folder, entry.name);
      // Earlier versions kept the originals like this while they replaced one file after the other.
      const originals = (await fs.readdir(stage)).filter((name) => name.endsWith('.backup'));
      if (originals.length) await this.restore(folder, stage, originals);
      else await fs.rm(stage, { recursive: true, force: true });
    }
  }

  private async restore(folder: string, stage: string, originals: string[]) {
    const keep = () => fs.rename(stage, path.join(folder, `kept${path.basename(stage)}`));
    // Devices may already trust the root that is there. The server's own certificate is made again if it has to be.
    if (await this.selectRoot(folder)) return keep();
    const complete = async (cert: string, key: string) =>
      !originals.some((name) => name === cert || name === key) || Boolean(await this.readPair(stage, cert, key));
    if (!(await complete('ca.pem.backup', 'ca-key.pem.backup')) || !(await complete('cert.pem.backup', 'key.pem.backup'))) {
      return keep();
    }
    const again = await fs.mkdtemp(path.join(folder, STAGE));
    for (const name of originals) await fs.copyFile(path.join(stage, name), path.join(again, name.slice(0, -'.backup'.length)));
    await this.install(folder, again);
    await keep();
  }

  private async readPair(folder: string, certName: string, keyName: string) {
    let certPem: Buffer;
    let keyPem: Buffer;

    try {
      for (const name of [certName, keyName]) {
        const details = await fs.lstat(path.join(folder, name));
        if (!details.isFile() || details.isSymbolicLink() || details.size > 256 * 1024) throw new Error('Invalid local TLS material');
      }
      certPem = await fs.readFile(path.join(folder, certName));
      keyPem = await fs.readFile(path.join(folder, keyName));
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }

    try {
      const certificate = new X509Certificate(certPem);
      const key = createPrivateKey(keyPem);

      if (!certificate.checkPrivateKey(key) || Date.parse(certificate.validFrom) > Date.now()) return;

      return certificate;
    } catch {
      return;
    }
  }

  private async verifyChain(args: string[]) {
    try {
      await openssl('openssl', ['verify', ...args]);
      return true;
    } catch (error) {
      const failure = error as { code?: string | number; stderr?: string };

      if (failure.code === 2 && /^error \d+ at \d+ depth lookup:/m.test(failure.stderr ?? '')) return false;
      throw error;
    }
  }

  private async validRoot(folder: string, certName: string, keyName: string) {
    const certificate = await this.readPair(folder, certName, keyName);

    if (!certificate?.ca || Date.parse(certificate.validTo) <= Date.now() + DAY) return;
    if (certificate.subject !== certificate.issuer || !certificate.verify(certificate.publicKey)) return;

    const { stdout } = await openssl('openssl', ['x509', '-in', path.join(folder, certName), '-noout', '-text']);
    // Older Runtipi roots have no keyUsage extension; retaining them preserves installed trust.
    if (stdout.includes('X509v3 Key Usage:') && !/Certificate Sign, CRL Sign/.test(stdout)) return;
    if (!(await this.verifyChain(['-check_ss_sig', '-CAfile', path.join(folder, certName), path.join(folder, certName)]))) return;

    return certificate;
  }

  private async selectRoot(folder: string) {
    if (await this.validRoot(folder, 'ca.pem', 'ca-key.pem')) {
      return { cert: path.join(folder, 'ca.pem'), key: path.join(folder, 'ca-key.pem') };
    }
    if (await this.validRoot(folder, 'cert.pem', 'key.pem')) {
      return { cert: path.join(folder, 'cert.pem'), key: path.join(folder, 'key.pem') };
    }
  }

  private async validLeaf(folder: string, issuer: X509Certificate, domain: string, minimumRemaining = DAY) {
    const certificate = await this.readPair(folder, 'cert.pem', 'key.pem');
    if (!certificate) return false;
    const expires = Date.parse(certificate.validTo);

    if (certificate.ca || expires <= Date.now() + minimumRemaining || expires > Date.parse(issuer.validTo)) return false;
    if (!certificate.keyUsage?.includes('1.3.6.1.5.5.7.3.1')) return false;

    const names = certificate.subjectAltName?.split(', ');
    if (!names?.includes(`DNS:${domain}`) || !names.includes(`DNS:*.${domain}`)) return false;
    if (!certificate.verify(issuer.publicKey)) return false;

    return this.verifyChain(['-purpose', 'sslserver', '-CAfile', path.join(folder, 'ca.pem'), path.join(folder, 'cert.pem')]);
  }

  private async install(folder: string, stage: string) {
    for (const name of await fs.readdir(stage)) {
      if (MATERIAL.includes(name)) await certain(path.join(stage, name));
      else await fs.rm(path.join(stage, name));
    }
    await certain(stage);
    await fs.rename(stage, path.join(folder, READY));
    await certain(folder);
    await this.putInPlace(folder);
  }

  /** Can be repeated until all of it worked. What is missing in the finished set does not belong there. */
  private async putInPlace(folder: string) {
    const ready = path.join(folder, READY);
    const set = await fs.readdir(ready).catch((error) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (!set) return;
    for (const name of MATERIAL) {
      const file = path.join(folder, name);
      if (!set.includes(name)) {
        await fs.rm(file, { force: true });
        continue;
      }
      await fs.copyFile(path.join(ready, name), `${file}.new`);
      await certain(`${file}.new`);
      await fs.rename(`${file}.new`, file);
    }
    await certain(folder);
    const done = path.join(folder, `${STAGE}done`);
    await fs.rename(ready, done);
    await fs.rm(done, { recursive: true, force: true });
  }
}
