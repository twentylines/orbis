import { BadRequestException } from '@nestjs/common';
import { sha256Hex } from '@/common/values';
import { X509Certificate } from 'node:crypto';

/** One current self-signed certificate whose fingerprint was compared by the person who trusts it. */
function readConfirmed(pem: unknown, fingerprint: unknown, confirmed: unknown, now: number) {
  if (confirmed !== true || typeof pem !== 'string' || Buffer.byteLength(pem) > 65536 || typeof fingerprint !== 'string') return;
  const normalized = fingerprint.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalized) && !/^(?:[a-f0-9]{2}:){31}[a-f0-9]{2}$/.test(normalized)) return;
  const match = /^\s*-----BEGIN CERTIFICATE-----\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n-----END CERTIFICATE-----\s*$/.exec(pem);
  if (!match?.[1]) return;
  try {
    const encoded = match[1].replace(/[\r\n]/g, '');
    const der = Buffer.from(encoded, 'base64');
    if (!der.length || der.toString('base64') !== encoded) return;
    const certificate = new X509Certificate(der);
    if (
      !certificate.raw.equals(der) ||
      certificate.subject !== certificate.issuer ||
      !certificate.verify(certificate.publicKey) ||
      !Number.isFinite(Date.parse(certificate.validFrom)) ||
      Date.parse(certificate.validFrom) > now ||
      !Number.isFinite(Date.parse(certificate.validTo)) ||
      Date.parse(certificate.validTo) <= now
    )
      return;
    const sha256 = sha256Hex(certificate.raw);
    if (sha256 !== normalized.replaceAll(':', '')) return;
    return Object.freeze({ pem: certificate.toString(), sha256 });
  } catch {
    return;
  }
}

export function confirmedCertificate(pem: unknown, fingerprint: unknown, confirmed: unknown, now: number, refusal: string) {
  if (pem === undefined && fingerprint === undefined && confirmed === undefined) return;
  const certificate = readConfirmed(pem, fingerprint, confirmed, now);
  if (!certificate) throw new BadRequestException(refusal);
  return certificate;
}
