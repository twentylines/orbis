import crypto from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';
import { ConfigurationService } from '../config/configuration.service';

@Injectable()
export class EncryptionService {
  algorithm = 'aes-256-gcm' as const;
  readonly keyLength = 32;
  #secret?: string;
  #keys = new Map<string, Buffer>();

  constructor(@Inject(ConfigurationService) private readonly config: { get(key: 'jwtSecret'): string }) {}

  onModuleDestroy() {
    this.clearKeys();
  }

  clearKeys() {
    for (const key of this.#keys.values()) key.fill(0);
    this.#keys.clear();
    this.#secret = undefined;
  }

  private key(salt: string) {
    const secret = this.config.get('jwtSecret');
    if (secret !== this.#secret) {
      this.clearKeys();
      this.#secret = secret;
    }
    const cached = this.#keys.get(salt);
    if (cached) {
      this.#keys.delete(salt);
      this.#keys.set(salt, cached);
      return cached;
    }
    const key = crypto.pbkdf2Sync(secret, salt, 100000, this.keyLength, 'sha256');
    if (this.#keys.size >= 64) {
      const oldest = this.#keys.keys().next().value;
      if (oldest !== undefined) {
        this.#keys.get(oldest)?.fill(0);
        this.#keys.delete(oldest);
      }
    }
    this.#keys.set(salt, key);
    return key;
  }

  /**
   * Given a string, encrypts it using the provided salt
   */
  encrypt = (data: string, salt: string) => {
    const key = this.key(salt);
    const iv = crypto.randomBytes(12);

    const cipher = crypto.createCipheriv(this.algorithm, key, iv);
    const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);

    const tag = cipher.getAuthTag();
    return `${iv.toString('hex')}:${encrypted.toString('hex')}:${tag.toString('hex')}`;
  };

  /**
   * Given an encrypted string, decrypts it using the provided salt
   */
  decrypt = (encryptedData: string, salt: string) => {
    const key = this.key(salt);
    const parts = encryptedData.split(':');
    const iv = Buffer.from(parts.shift() as string, 'hex');
    const encrypted = Buffer.from(parts.shift() as string, 'hex');
    const tag = Buffer.from(parts.shift() as string, 'hex');
    const decipher = crypto.createDecipheriv(this.algorithm, key, iv);

    decipher.setAuthTag(tag);

    let decrypted = decipher.update(encrypted);
    decrypted = Buffer.concat([decrypted, decipher.final()]);

    return decrypted.toString();
  };
}
