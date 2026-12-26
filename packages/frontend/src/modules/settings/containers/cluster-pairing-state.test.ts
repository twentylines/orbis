import { expect, test } from 'bun:test';
import { authorityRequestGate, requestScope } from './cluster-pairing-state';

test('a late answer cannot repopulate a changed authority or unmounted view', async () => {
  for (const boundary of ['account', 'host', 'role', 'unmount']) {
    const gate = authorityRequestGate();
    const scope = requestScope(gate);
    const committed: string[] = [];
    let release!: (value: string) => void;
    const pending = scope.accept(
      new Promise<string>((resolve) => {
        release = resolve;
      }),
      (value) => {
        committed.push(value);
      },
    );
    gate.invalidate();
    release('old-invitation-or-pair');
    await pending;
    scope.commit(() => committed.push('old-success-or-reset'));
    expect(committed).toEqual([]);
    const next = requestScope(gate);
    next.commit(() => committed.push(boundary));
    expect(committed).toEqual([boundary]);
  }
});
test('late rejection and old finally cannot overwrite a new authority request state', async () => {
  const gate = authorityRequestGate();
  const old = requestScope(gate);
  const committed: string[] = [];
  let reject!: (error: Error) => void;
  const pending = old.accept(
    new Promise<never>((_resolve, fail) => {
      reject = fail;
    }),
    () => {
      committed.push('old-response');
    },
  );
  gate.invalidate();
  const next = requestScope(gate);
  next.commit(() => committed.push('new-pending'));
  reject(Error('old-request-failure'));
  try {
    await pending;
  } catch {
    old.commit(() => committed.push('old-error'));
  } finally {
    old.commit(() => committed.push('old-busy-false'));
  }
  expect(committed).toEqual(['new-pending']);
});
test('matching authority accepts its response and current completion once', async () => {
  const scope = requestScope(authorityRequestGate());
  const values: string[] = [];
  await scope.accept(Promise.resolve('new-invitation'), (value) => {
    values.push(value);
  });
  scope.commit(() => values.push('complete'));
  expect(values).toEqual(['new-invitation', 'complete']);
});

test('same numeric account id cannot retain an old request across username or session replacement', async () => {
  const original = { sessionIdentity: {}, userId: 1, username: 'original-account', operator: true, hostId: 'host', role: 'admin' };
  for (const next of [
    { ...original, username: 'restored-account' },
    { ...original, sessionIdentity: {} },
  ]) {
    const gate = authorityRequestGate();
    gate.bind(original);
    const scope = requestScope(gate);
    const committed: string[] = [];
    let resolve!: (value: string) => void;
    const pending = scope.accept(
      new Promise<string>((complete) => {
        resolve = complete;
      }),
      (value) => {
        committed.push(value);
      },
    );
    gate.bind(next);
    resolve('old-account-invitation');
    await pending;
    expect(next.userId).toBe(original.userId);
    expect(committed).toEqual([]);
    const current = requestScope(gate);
    gate.bind({ ...next });
    expect(current.current()).toBe(true);
  }
});
