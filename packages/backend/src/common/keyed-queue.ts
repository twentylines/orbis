/** Runs the operations of one key in order. A failure does not stop the next one. */
export class KeyedQueue<K = string> {
  private readonly operations = new Map<K, Promise<unknown>>();

  async run<T>(key: K, operation: () => Promise<T>): Promise<T> {
    const pending = this.settled(key).then(operation);
    this.operations.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.operations.get(key) === pending) this.operations.delete(key);
    }
  }

  settled(key: K): Promise<unknown> {
    return (this.operations.get(key) ?? Promise.resolve()).catch(() => undefined);
  }
}
