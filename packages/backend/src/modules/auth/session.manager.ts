import crypto from 'node:crypto';
import { CacheService } from '@/core/cache/cache.service';
import { Injectable } from '@nestjs/common';
import { forgetSessionUse, issueBrowserSession, readActiveRecord, sessionLastUsed, type SignedInFrom } from './browser-session';

@Injectable()
export class SessionManager {
  private readonly sessionLifetime = 60 * 60 * 24 * 7;

  constructor(private cache: CacheService) {}

  /**
   * Create a new session for the given user.
   * @param userId - The ID of the user to create a session for.
   * @returns The session ID.
   */
  public async createSession(userId: number) {
    const sessionId = crypto.randomUUID();
    const sessionKey = `session:${sessionId}`;

    this.cache.set(sessionKey, userId.toString(), this.sessionLifetime);
    this.cache.set(`session:${userId}:${sessionId}`, sessionKey, this.sessionLifetime);

    return sessionId;
  }

  public generateSalt() {
    return crypto.randomBytes(16).toString('hex');
  }

  public isSessionForUser(sessionId: string, userId: number) {
    return this.cache.get(`session:${sessionId}`) === String(userId);
  }

  public bindBrowserSession(sessionId: string, origin: string, from?: SignedInFrom, days = 1) {
    const key = `browser-session:${sessionId}`;
    const userId = this.cache.get(`session:${sessionId}`);
    if (!userId || this.cache.get(key)) {
      throw new Error('Browser session could not be registered');
    }
    const { authorization, record } = issueBrowserSession(sessionId, origin, Date.now(), days, from);
    // Retain the transport binding for the lifetime of the session. A browser
    // credential expiring must never restore cookie authentication.
    const lifetime = Math.max(this.sessionLifetime, days * 60 * 60 * 24);
    if (lifetime > this.sessionLifetime) {
      this.cache.set(`session:${sessionId}`, userId, lifetime);
      this.cache.set(`session:${userId}:${sessionId}`, `session:${sessionId}`, lifetime);
    }
    this.cache.set(key, record, lifetime);
    return authorization;
  }

  public userOf(sessionId: string) {
    return Number(this.cache.get(`session:${sessionId}`));
  }

  /** The browsers where this account is signed in now. */
  public async signedIn(userId: number) {
    const prefix = `session:${userId}:`;
    return (await this.cache.getByPrefix(prefix)).flatMap(({ key }) => {
      const sessionId = key.slice(prefix.length);
      const found = this.isSessionForUser(sessionId, userId) && readActiveRecord(this.cache.get(`browser-session:${sessionId}`), Date.now());
      return found ? [{ sessionId, ...found, usedAt: sessionLastUsed(sessionId) ?? null }] : [];
    });
  }

  /**
   * Delete a session by its ID.
   * @param sessionId - The ID of the session to delete.
   */
  public async deleteSession(sessionId: string) {
    const sessionKey = `session:${sessionId}`;
    const userId = this.cache.get(sessionKey);

    this.cache.del(sessionKey);
    this.cache.del(`browser-session:${sessionId}`);
    forgetSessionUse(sessionId);
    if (userId) {
      this.cache.del(`session:${userId}:${sessionId}`);
    }
  }

  public async destroyAllSessions() {
    const users = (await this.cache.getByPrefix('session:')).map(({ key, val }) => (key.split(':').length === 2 ? Number(val) : 0));
    for (const user of new Set(users)) if (user) await this.destroyAllSessionsByUserId(user);
  }

  /**
   * Given a user ID, destroy all sessions for that user
   *
   * @param {number} userId - The user ID
   */
  public destroyAllSessionsByUserId = async (userId: number) => {
    const pendingTotp = await this.cache.getByPrefix(`totp-by-user:${userId}:`);
    for (const grant of pendingTotp) {
      if (grant.val) this.cache.del(grant.val);
      this.cache.del(grant.key);
    }
    const sessions = await this.cache.getByPrefix(`session:${userId}:`);

    await Promise.all(
      sessions.map(async (session) => {
        // Keep the index until revocation succeeds so a failed deletion remains retryable.
        if (session.val) this.cache.del(session.val);
        this.cache.del(`browser-session:${session.key.slice(`session:${userId}:`.length)}`);
        this.cache.del(session.key);
      }),
    );
  };
}
