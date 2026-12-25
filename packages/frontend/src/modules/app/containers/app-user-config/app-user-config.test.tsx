import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { documentDrafts } from '@/desktop/page-frame';
import { AppUserConfigEditors } from './app-user-config';

vi.mock('@/components/code-editor/code-editor', () => ({
  CodeEditor: ({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) => (
    <textarea aria-label={label} value={value} onChange={(event) => onChange(event.target.value)} />
  ),
}));
vi.mock('@/modules/settings/hooks/use-autosaved-toggle', () => ({ useAutosavedToggle: () => ({ checked: true }) }));
vi.mock('@/modules/settings/components/autosaved-setting-switch', () => ({ AutosavedSettingSwitch: () => null }));
vi.mock('@/api-client/@tanstack/react-query.gen', () => ({ updateUserConfigMutation: () => ({ mutationFn: () => new Promise(() => {}) }) }));

test('typing during a save creates a new unsaved draft', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <AppUserConfigEditors info={{ urn: 'test:local' } as never} initialDockerCompose="original" />
    </QueryClientProvider>,
  );
  fireEvent.mouseDown(view.getByRole('tab', { name: /overrides/i }), { button: 0 });
  const editor = await view.findByLabelText('Compose overrides');
  fireEvent.change(editor, { target: { value: 'saving' } });
  expect(documentDrafts.size).toBe(1);
  fireEvent.click(view.getByRole('button', { name: /save/i }));
  await waitFor(() => expect(documentDrafts.size).toBe(0));
  fireEvent.change(editor, { target: { value: 'new draft' } });
  expect(documentDrafts.size).toBe(1);
  fireEvent.change(editor, { target: { value: 'original' } });
  expect(documentDrafts.size).toBe(1);
  view.unmount();
  vi.unstubAllGlobals();
});
