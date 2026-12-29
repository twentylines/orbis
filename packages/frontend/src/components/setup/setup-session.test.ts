import { afterEach, expect, test } from 'bun:test';
import { anyLook, setupLooks } from './setup-looks';
import { changeSetup, type SetupWorkspace, setupWorkspace } from './setup-session';

const workspace = (ready: boolean) => ({ ready }) as SetupWorkspace;
afterEach(() => changeSetup({ workspace: null }));

test('waits for the workspace of the new account until it is ready', async () => {
  const found = setupWorkspace(AbortSignal.timeout(1000));
  changeSetup({ workspace: workspace(false) });
  const ready = workspace(true);
  changeSetup({ workspace: ready });
  expect(await found).toBe(ready);
});

test('says so when the workspace never arrives', async () => {
  await expect(setupWorkspace(AbortSignal.timeout(5))).rejects.toThrow('did not load');
});

test('starts in any of its looks', () => {
  expect(setupLooks.map((_, index) => anyLook((index + 0.5) / setupLooks.length))).toEqual([...setupLooks]);
});
