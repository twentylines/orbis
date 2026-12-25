import { sha256Hex, SHA256 } from '@/common/values';
import { confirmedCertificate } from '@/common/confirmed-certificate';
import { ConflictException } from '@nestjs/common';
import { type } from 'arktype';

const hash = type(SHA256);
export const clusterCertificateTrustSchema = type({
  '+': 'reject',
  version: '1',
  origin: 'string > 0 & string <= 2048',
  memberId: 'string > 0 & string <= 64',
  generation: hash,
  pem: 'string > 0 & string <= 65536',
  sha256: hash,
});
export type ClusterCertificateTrust = typeof clusterCertificateTrustSchema.infer;
export type ClusterCertificate = Readonly<{ pem: string; sha256: string }>;

export function clusterCertificate(
  input: {
    peerCertificatePem?: unknown;
    peerCertificateSha256?: unknown;
    confirmPeerCertificate?: unknown;
  },
  now = Date.now(),
): ClusterCertificate | undefined {
  const { peerCertificatePem: pem, peerCertificateSha256: fingerprint, confirmPeerCertificate: confirmed } = input;
  return confirmedCertificate(
    pem,
    fingerprint,
    confirmed,
    now,
    'Upload one current public peer certificate and confirm its SHA-256 fingerprint on that server. Never upload a private key.',
  );
}

/** Names one pairing. The same two servers paired again get another one. */
export const pairingId = (adminId: string, memberId: string, secret: string) => sha256Hex(JSON.stringify({ adminId, memberId, secret }));

export function bindClusterCertificate(
  certificate: ClusterCertificate,
  adminId: string,
  memberId: string,
  origin: string,
  secret: string,
): ClusterCertificateTrust {
  return { version: 1, origin, memberId, generation: pairingId(adminId, memberId, secret), pem: certificate.pem, sha256: certificate.sha256 };
}

export function pairedClusterCertificate(
  adminId: string,
  peer: { id: string; url: string; secret: string; tls?: ClusterCertificateTrust },
): ClusterCertificate | undefined {
  if (peer.tls === undefined) return undefined;
  const trust = peer.tls;
  if (
    !clusterCertificateTrustSchema.allows(trust) ||
    trust.origin !== peer.url ||
    trust.memberId !== peer.id ||
    trust.generation !== pairingId(adminId, peer.id, peer.secret)
  )
    throw new ConflictException('The approved certificate no longer matches this paired server. Remove it and pair again.');
  return clusterCertificate({ peerCertificatePem: trust.pem, peerCertificateSha256: trust.sha256, confirmPeerCertificate: true });
}
