import { createHmac, randomBytes } from 'node:crypto';
import { HttpException, HttpStatus } from '@nestjs/common';

const limits = {
  password: { attempts: 10, window: 60_000 },
  totp: { attempts: 12, window: 120_000 },
  'account-action': { attempts: 12, window: 60_000 },
  'passkey-code': { attempts: 8, window: 60_000 },
} as const;
type Action = keyof typeof limits;
type Bucket = { attempts: number; expires: number };
const maximumAccounts = 2048;

export class AuthAttemptBudget {
  private readonly pepper = randomBytes(32);
  private readonly buckets = new Map<string, Bucket>();
  private pruneAfter = 0;

  async verify<T>(action: Action, account: string | number, verify: () => T | Promise<T>): Promise<T> {
    const { attempts, window } = limits[action];
    const now = performance.now();
    if (now >= this.pruneAfter) {
      for (const [key, bucket] of this.buckets) {
        if (bucket.expires <= now) this.buckets.delete(key);
      }
      this.pruneAfter = now + 30_000;
    }
    const key = `${action}:${createHmac('sha256', this.pepper).update(String(account)).digest('hex')}`;
    let bucket = this.buckets.get(key);
    if (bucket && bucket.expires <= now) {
      this.buckets.delete(key);
      bucket = undefined;
    }
    if (!bucket) {
      if (this.buckets.size >= maximumAccounts) throw this.exhausted();
      bucket = { attempts: 0, expires: now + window };
      this.buckets.set(key, bucket);
    }
    if (bucket.attempts >= attempts) throw this.exhausted();
    bucket.attempts++;

    const result = await verify();
    // Successful verification refunds only its own reservation. It cannot
    // erase recent failures, and a refused attempt never extends the window.
    bucket.attempts--;
    if (bucket.attempts === 0 && this.buckets.get(key) === bucket) this.buckets.delete(key);
    return result;
  }

  private exhausted() {
    return new HttpException('Too many attempts. Wait a moment and try again.', HttpStatus.TOO_MANY_REQUESTS);
  }
}
