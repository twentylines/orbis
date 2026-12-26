import crypto from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { EncryptionService } from '../encryption.service';

it('reuses only a matching key and preserves the existing GCM format and fresh IVs', () => {
  let secret = 'test-secret';
  const service = new EncryptionService({ get: () => secret });
  const key = crypto.pbkdf2Sync(secret, 'test-salt', 100000, 32, 'sha256');
  const derive = vi.spyOn(crypto, 'pbkdf2Sync');
  try {
    const first = service.encrypt('private', 'test-salt');
    const second = service.encrypt('private', 'test-salt');
    expect(first.split(':')[0]).not.toBe(second.split(':')[0]);
    const [iv, data, tag] = first.split(':').map((v) => Buffer.from(v, 'hex'));
    if (!iv || !data || !tag) throw Error('Missing field');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    expect(Buffer.concat([decipher.update(data), decipher.final()]).toString()).toBe('private');
    expect(service.decrypt(second, 'test-salt')).toBe('private');
    expect(derive).toHaveBeenCalledTimes(1);
    expect(() => service.decrypt(first, 'different')).toThrow();
    secret = 'rotated';
    expect(() => service.decrypt(first, 'test-salt')).toThrow();
    expect(derive.mock.results[0]?.value).toEqual(Buffer.alloc(32));
    expect(derive).toHaveBeenCalledTimes(3);
    service.clearKeys();
    expect(derive.mock.results[2]?.value).toEqual(Buffer.alloc(32));
    expect(JSON.stringify(service)).not.toContain(secret);
  } finally {
    derive.mockRestore();
  }
});
