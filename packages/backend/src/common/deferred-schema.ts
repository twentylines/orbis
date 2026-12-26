export function deferredSchema<T extends (...args: never[]) => unknown>(build: () => T): T {
  let schema: T | undefined;
  const load = () => {
    schema ??= build();
    return schema;
  };
  return new Proxy((...args: never[]) => load()(...args), {
    get: (_, key) => Reflect.get(load(), key),
    ownKeys: () => Reflect.ownKeys(load()),
    getOwnPropertyDescriptor: (_, key) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(load(), key);
      return descriptor && { ...descriptor, configurable: true };
    },
    has: (_, key) => key in load(),
    getPrototypeOf: () => Object.getPrototypeOf(load()),
  }) as T;
}
