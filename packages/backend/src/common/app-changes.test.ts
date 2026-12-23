import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DATA_DIR } from './constants';

const state = path.join(DATA_DIR, 'state');
const hold = (value: object | string) =>
  fs.promises.writeFile(
    path.join(state, 'app-hold.json'),
    typeof value === 'string' ? value : JSON.stringify({ until: Date.now() + 60_000, ...value }),
  );
const markers = () => fs.promises.readdir(path.join(state, 'app-changes')).catch(() => []);
const app = 'demo:store';

describe('changes of an app while the server copies it', () => {
  let changes: typeof import('./app-changes');

  beforeEach(async () => {
    vi.resetModules();
    changes = await import('./app-changes');
  });

  it('forgets the markers of an earlier process once, before the first change', async () => {
    await fs.promises.mkdir(path.join(state, 'app-changes'));
    await fs.promises.writeFile(path.join(state, 'app-changes', 'gone:store'), '');
    const leave = await changes.enterAppChange(app, 'start');
    await changes.forgetAppChanges();
    expect(await markers()).toEqual([app]);
    await leave();
    expect(await markers()).toEqual([]);
  });

  it('keeps one marker until the last overlapping change has left', async () => {
    const [publisher, worker] = await Promise.all([changes.enterAppChange(app, 'update'), changes.enterAppChange(app, 'update')]);
    await publisher();
    await publisher();
    expect(await markers()).toEqual([app]);
    const next = changes.enterAppChange(app, 'update');
    await worker();
    expect(await markers()).toEqual([app]);
    await (await next)();
    expect(await markers()).toEqual([]);
  });

  it('writes the marker before it reads the hold, and takes it back when the app is held', async () => {
    await hold({ all: true, waiting: [], app: null });
    const read = vi.spyOn(fs.promises, 'readFile');
    let seen: string[] = [];
    const real = read.getMockImplementation();
    read.mockImplementationOnce(async (...args: Parameters<typeof fs.promises.readFile>) => {
      seen = await markers();
      return (real ?? fs.promises.readFile)(...args);
    });
    await expect(changes.enterAppChange(app, 'update')).rejects.toBeInstanceOf(changes.AppHeldException);
    expect(seen).toEqual([app]);
    expect(await markers()).toEqual([]);
  });

  it.each([
    [{ all: true }, 'start', false],
    [{ all: true }, 'generate_env', true],
    [{ all: false, waiting: [app] }, 'restart', false],
    [{ all: false, waiting: [app] }, 'uninstall', true],
    [{ all: false, waiting: ['other:store'], app: 'other:store' }, 'reset', false],
    [{ all: false, waiting: [], app }, 'stop', true],
    [{ all: false, waiting: ['other:store'], app: null }, 'install', true],
    [{ all: false, waiting: [], app: 'other:store' }, 'install', false],
    [{ all: true, until: 1 }, 'install', false],
    [{ all: false, waiting: 'demo:store' }, 'start', true],
    ['{"until"', 'start', true],
    ['{}', 'start', true],
  ])('with %j holds %s: %s', async (value, command, held) => {
    await hold(value);
    const entering = changes.enterAppChange(app, command);
    if (held) await expect(entering).rejects.toMatchObject({ status: 409 });
    else await (await entering)();
    expect(await markers()).toEqual([]);
  });

  it('lets the worker of an admitted change pass a hold that came later, but no bigger change', async () => {
    const update = await changes.enterAppChange(app, 'update');
    await hold({ all: false, waiting: [], app });
    await (await changes.enterAppChange(app, 'update'))();
    await update();
    await fs.promises.rm(path.join(state, 'app-hold.json'));
    const start = await changes.enterAppChange(app, 'start');
    await hold({ all: true });
    await (await changes.enterAppChange(app, 'start'))();
    await expect(changes.enterAppChange(app, 'update')).rejects.toBeInstanceOf(changes.AppHeldException);
    expect(await markers()).toEqual([app]);
    await start();
  });

  it('keeps the marker until the announced outcome, even when nobody can record it', async () => {
    const finished = Promise.withResolvers<void>();
    await changes.withAppChange(app, async () => ({ finished: finished.promise }), 'restore');
    expect(await markers()).toEqual([app]);
    finished.reject(new Error('Database unavailable'));
    await vi.waitFor(async () => expect(await markers()).toEqual([]));
    await expect(changes.withAppChange(app, () => Promise.reject(new Error('Refused')))).rejects.toThrow('Refused');
    expect(await markers()).toEqual([]);
  });

  it('makes a command from an earlier process wait until the hold has ended', async () => {
    vi.useFakeTimers();
    try {
      await hold({ all: true });
      const entered = vi.fn();
      const waiting = changes.waitForAppChange(app, 'reset').then(entered);
      await vi.advanceTimersByTimeAsync(3000);
      expect(entered).not.toHaveBeenCalled();
      expect(await markers()).toEqual([]);
      await fs.promises.rm(path.join(state, 'app-hold.json'));
      await vi.advanceTimersByTimeAsync(1000);
      await waiting;
      expect(await markers()).toEqual([app]);
    } finally {
      vi.useRealTimers();
    }
  });
});
