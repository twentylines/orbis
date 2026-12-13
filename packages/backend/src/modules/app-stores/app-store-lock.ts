export const APP_STORE_CATALOGUE_LOCK = 'app-stores/catalogue';

export const appStoreLockKey = (slug: string) => `app-stores/repository/${slug}`;

const repositoryOperations = new Map<string, Promise<unknown>>();
const repositoryWriters = new Map<string, Promise<unknown>>();

async function serialize<T>(operations: Map<string, Promise<unknown>>, repository: string, operation: () => Promise<T>): Promise<T> {
  const previous = operations.get(repository) ?? Promise.resolve();
  const pending = previous.catch(() => undefined).then(operation);
  operations.set(repository, pending);
  try {
    return await pending;
  } finally {
    if (operations.get(repository) === pending) operations.delete(repository);
  }
}

// Readers and worktree writers hold custody while reading or replacing definitions and assets.
export function withAppRepositoryCustody<T>(repository: string, operation: () => Promise<T>) {
  return serialize(repositoryOperations, repository, operation);
}

// A remote fetch can stage Git objects while readers use the retained worktree.
export function withAppRepositoryWriter<T>(repository: string, operation: () => Promise<T>) {
  return serialize(repositoryWriters, repository, operation);
}
