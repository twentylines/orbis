import { KeyedQueue } from '@/common/keyed-queue';
export const APP_STORE_CATALOGUE_LOCK = 'app-stores/catalogue';

export const appStoreLockKey = (slug: string) => `app-stores/repository/${slug}`;

const repositoryOperations = new KeyedQueue();
const repositoryWriters = new KeyedQueue();

type Signal = ReturnType<typeof Promise.withResolvers<void>>;
type Reading = { readers: number; started: Signal; done: Signal };
const reading = new Map<string, Reading>();

// Whoever replaces definitions and assets, or needs them unchanged over several steps, has the repository alone.
export function withAppRepositoryCustody<T>(repository: string, operation: () => Promise<T>) {
  // Later readers wait behind this one, so they cannot hold it up for ever.
  reading.delete(repository);
  return repositoryOperations.run(repository, operation);
}

// Readers share the repository with each other.
export async function readAppRepository<T>(repository: string, operation: () => Promise<T>) {
  const joined = reading.get(repository);
  const turn: Reading = joined ?? { readers: 0, started: Promise.withResolvers(), done: Promise.withResolvers() };
  if (!joined) {
    reading.set(repository, turn);
    void repositoryOperations.run(repository, () => {
      turn.started.resolve();
      return turn.done.promise;
    });
  }
  turn.readers++;
  await turn.started.promise;
  try {
    return await operation();
  } finally {
    if (--turn.readers === 0) {
      if (reading.get(repository) === turn) reading.delete(repository);
      turn.done.resolve();
    }
  }
}

// A remote fetch can stage Git objects while readers use the retained worktree.
export function withAppRepositoryWriter<T>(repository: string, operation: () => Promise<T>) {
  return repositoryWriters.run(repository, operation);
}
