import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { User } from '@/core/database/drizzle/types';
import { UserRepository } from '../user/user.repository';
import { credentialWriters } from './credential-writers';
import { PasskeyStore, type PasskeyState, type PreparedPasskeyChange } from './passkey.store';

type AccountPatch = Partial<Pick<User, 'username' | 'password' | 'totpEnabled' | 'totpSecret' | 'salt'>>;
type KeyView = PreparedPasskeyChange<unknown>['before'];
type Change<T> = {
  accountId: number;
  authorize(account: Readonly<User>, passkeys: KeyView): void | Promise<void>;
  plan(account: Readonly<User>, passkeys: PasskeyState): { patch: AccountPatch; value: T } | Promise<{ patch: AccountPatch; value: T }>;
};
type Verified<T> = { accountId: number; credentialId: string; newCounter: number; value: T };

const missing = () => new ServiceUnavailableException('This account changed. Refresh and try again.');
const freeze = <T>(value: T): T => {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
};

/** Accounts live in the database and passkeys in a file. Every change holds both, so sign-in never sees half of one. */
@Injectable()
export class CredentialChanges {
  constructor(
    private readonly users: UserRepository,
    private readonly passkeys: PasskeyStore,
  ) {}

  inspect<T>(accountId: number, work: (account: Readonly<User>, passkeys: KeyView) => Promise<T>): Promise<T> {
    return credentialWriters.run(() =>
      this.users.withCredentialTransaction(async (repository) => {
        const account = await repository.getUserById(accountId);
        if (!account) throw missing();
        return this.passkeys.withReadFence(async () => {
          const snapshot = await this.passkeys.snapshot();
          return work(freeze(structuredClone(account)), freeze(structuredClone(snapshot)) as KeyView);
        });
      }),
    );
  }

  change<T>(request: Change<T>): Promise<T>;
  change<T, R>(request: Change<T> & { afterSuccess(value: T): R | Promise<R> }): Promise<R>;
  change<T, R>(request: Change<T> & { afterSuccess?(value: T): R | Promise<R> }): Promise<T | R> {
    return credentialWriters.run(async () => {
      const result = await this.users.withCredentialTransaction(async (repository) => {
        const found = await repository.getUserById(request.accountId);
        if (!found) throw missing();
        const account = freeze(structuredClone(found));
        return this.passkeys.withPreparedChange(
          async (draft) => {
            await credentialWriters.read(() => request.authorize(account, freeze(structuredClone(draft))));
            return credentialWriters.read(() => request.plan(account, draft));
          },
          async (file) => {
            const { patch, value } = file.value;
            if (Object.keys(patch).length) await repository.updateUser(request.accountId, patch);
            if (file.changed) await file.commit();
            return value;
          },
        );
      });
      return request.afterSuccess ? request.afterSuccess(result) : result;
    });
  }

  /** Accepts one passkey sign-in and remembers its counter, so a copied response cannot be used again. */
  usePasskey<T, R>(options: {
    rpID: string;
    authorize(state: KeyView, repository: UserRepository): Promise<Verified<T>>;
    afterSuccess(value: T): Promise<R>;
  }): Promise<R> {
    return credentialWriters.run(async () => {
      const result = await this.users.withCredentialTransaction((repository) =>
        this.passkeys.withPreparedChange(
          async (draft) => {
            const verified = await credentialWriters.read(() => options.authorize(freeze(structuredClone(draft)), repository));
            const credential = draft.users[verified.accountId]?.credentials.find(
              (key) => key.id === verified.credentialId && key.rpID === options.rpID,
            );
            const counts = credential && (credential.counter !== 0 || verified.newCounter !== 0);
            if (!credential || (counts && verified.newCounter <= credential.counter)) throw missing();
            credential.counter = verified.newCounter;
            credential.lastUsedAt = Date.now();
            return verified.value;
          },
          async (file) => {
            await file.commit();
            return file.value;
          },
        ),
      );
      return options.afterSuccess(result);
    });
  }
}
