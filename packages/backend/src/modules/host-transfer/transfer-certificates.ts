import { confirmedCertificate } from '@/common/confirmed-certificate';

export type SourceCertificateInput = {
  sourceCertificatePem?: unknown;
  sourceCertificateSha256?: unknown;
  confirmSourceCertificate?: unknown;
};
export type SourceCertificate = Readonly<{ pem: string; sha256: string }>;

export function sourceCertificate(input: SourceCertificateInput, now = Date.now()): SourceCertificate | undefined {
  const { sourceCertificatePem: pem, sourceCertificateSha256: fingerprint, confirmSourceCertificate: confirmed } = input;
  return confirmedCertificate(
    pem,
    fingerprint,
    confirmed,
    now,
    'Upload one current public source certificate and confirm its SHA-256 fingerprint on the source. Never upload a private key.',
  );
}
