import { createHash, X509Certificate } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { bindClusterCertificate, pairedClusterCertificate } from './cluster-certificate';
import { confirmedCertificate } from '@/common/confirmed-certificate';
import { clusterTlsFixture } from './cluster-tls.fixture';

vi.unmock('node:fs');
let fixture: ReturnType<typeof clusterTlsFixture>;
beforeAll(() => {
  fixture = clusterTlsFixture();
});
afterAll(() => fixture?.remove());
const fingerprint = (pem = fixture.root) => createHash('sha256').update(new X509Certificate(pem).raw).digest('hex');
const certificate = () => confirmedCertificate(fixture.root, fingerprint());

it('accepts a current saved root or self-signed certificate with its canonical DER fingerprint', () => {
  for (const pem of [fixture.root, fixture.self]) {
    const accepted = confirmedCertificate(pem, fingerprint(pem));
    expect(accepted.sha256).toBe(fingerprint(pem));
    expect(accepted.pem).toBe(new X509Certificate(pem).toString());
    expect(Object.isFrozen(accepted)).toBe(true);
  }
});

it('rejects private keys, mixed/bundled input, trailing DER/text, invalid fingerprints and CA-signed leaf-only uploads', () => {
  const extra = Buffer.concat([new X509Certificate(fixture.root).raw, Buffer.from('extra DER')]);
  for (const pem of [
    fixture.key,
    fixture.root + fixture.key,
    fixture.root + fixture.root,
    fixture.leaf,
    `junk\n${fixture.root}`,
    `${fixture.root}junk`,
    'x'.repeat(65537),
    '-----BEGIN CERTIFICATE-----\ninvalid!\n-----END CERTIFICATE-----',
    `-----BEGIN CERTIFICATE-----\n${extra.toString('base64')}\n-----END CERTIFICATE-----`,
  ])
    expect(() => confirmedCertificate(pem, fingerprint())).toThrow('invalid or expired');
  expect(() => confirmedCertificate(fixture.root, '0'.repeat(64))).toThrow('SHA-256');
  expect(() => confirmedCertificate(fixture.root, 'aa:'.repeat(32))).toThrow('SHA-256');
  const root = new X509Certificate(fixture.root);
  expect(() => confirmedCertificate(fixture.root, fingerprint(), Date.parse(root.validFrom) - 1)).toThrow('invalid or expired');
  expect(() => confirmedCertificate(fixture.root, fingerprint(), Date.parse(root.validTo))).toThrow('invalid or expired');
});

it('binds stored public trust to exact member, origin, admin identity and pairing-secret generation without fallback', () => {
  const admin = 'admin-fixture';
  const peer = { id: 'member-fixture', url: 'https://source.example.test:8443', secret: 'a'.repeat(64) };
  const tls = bindClusterCertificate(certificate(), admin, peer.id, peer.url, peer.secret);
  expect(pairedClusterCertificate(admin, { ...peer, tls })).toEqual(certificate());
  expect(pairedClusterCertificate(admin, peer)).toBeUndefined();
  for (const changed of [
    { ...peer, id: 'other-member' },
    { ...peer, url: 'https://other.example.test' },
    { ...peer, secret: 'b'.repeat(64) },
  ])
    expect(() => pairedClusterCertificate(admin, { ...changed, tls })).toThrow('pair again');
  expect(() => pairedClusterCertificate('changed-admin-generation', { ...peer, tls })).toThrow('pair again');
  expect(() => pairedClusterCertificate(admin, { ...peer, tls: { ...tls, pem: fixture.self } })).toThrow('SHA-256');
  expect(() => pairedClusterCertificate(admin, { ...peer, tls: { ...tls, unknown: 'unsafe' } as typeof tls })).toThrow('pair again');
});
