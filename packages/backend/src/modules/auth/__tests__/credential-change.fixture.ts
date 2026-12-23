import type { UserRepository } from '@/modules/user/user.repository';
import { CredentialChanges } from '../credential-changes';
import type { PasskeyState, PasskeyStore } from '../passkey.store';

type Users = Pick<UserRepository, 'getUserById' | 'getFirstOperator' | 'updateUser'>;

export function memoryPasskeys() {
  const memory = { state: { version: 1, users: {} } as PasskeyState };
  const store = {
    snapshot: async () => structuredClone(memory.state),
    withReadFence: async <T>(work: () => Promise<T>) => work(),
    withPreparedChange: async <T, R>(
      plan: (draft: PasskeyState) => T | Promise<T>,
      work: (file: { value: T; changed: boolean; commit(): Promise<void> }) => Promise<R>,
    ) => {
      const draft = structuredClone(memory.state);
      const value = await plan(draft);
      return work({
        value,
        changed: JSON.stringify(draft) !== JSON.stringify(memory.state),
        commit: async () => {
          memory.state = draft;
        },
      });
    },
  };
  return { memory, store: store as unknown as PasskeyStore };
}

/** The real change code over an account mock; the mock's own calls stand in for the database transaction. */
export function credentialChangeFixture(users: Users, passkeys?: PasskeyStore) {
  const fallback = memoryPasskeys();
  const control: { failure?: Error; readonly state: PasskeyState } = {
    get state() {
      return fallback.memory.state;
    },
    set state(value: PasskeyState) {
      fallback.memory.state = value;
    },
  };
  const repository = {
    withCredentialTransaction: async <T>(work: (tx: UserRepository) => Promise<T>) => {
      if (control.failure) throw control.failure;
      const row = async (id: number) => {
        const found = (await users.getUserById(id)) ?? (await users.getFirstOperator());
        return found?.id === id ? found : undefined;
      };
      return work(new Proxy(users as UserRepository, { get: (target, key) => (key === 'getUserById' ? row : Reflect.get(target, key)) }));
    },
  } as unknown as UserRepository;
  return { sync: new CredentialChanges(repository, passkeys ?? fallback.store), control };
}
