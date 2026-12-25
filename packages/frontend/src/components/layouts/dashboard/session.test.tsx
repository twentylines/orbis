import { act, renderHook } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { leaveForGood, leavingForGood } from '@/lib/departure';
import { useLogout } from './session';

vi.mock('@/api-client', () => ({
  logout: async () => {
    throw new Error('Offline');
  },
}));
vi.mock('@/context/user-context', () => ({ useUserContext: () => ({}) }));
vi.mock('@/components/startup/startup-boundary', () => ({ useStartupSession: () => ({ begin: vi.fn(), finish: vi.fn() }) }));
vi.mock('@/components/startup/session-morph', () => ({ currentSessionMorphExit: () => ({ finished: Promise.resolve(), cancel: vi.fn() }) }));
vi.mock('@/desktop/host-update-watch', () => ({}));
vi.mock('@/components/recovery-progress/recovery-scene', () => ({}));
vi.mock('react-router', () => ({ useNavigate: () => vi.fn() }));

test('a failed logout immediately protects drafts again', async () => {
  const hook = renderHook(useLogout);
  leaveForGood();
  await act(() => hook.result.current.handleLogout());
  expect(leavingForGood()).toBe(false);
  hook.unmount();
});
