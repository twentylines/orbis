import { MemoryRouter } from 'react-router';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import toast from 'react-hot-toast';
import { beforeEach, expect, test, vi } from 'vitest';
import { convertLegacyToYaml } from '@runtipi/common/schemas/utils/convert-legacy-schema';
import CustomAppCreatePage from './custom-app-create-page';
import AppEditPage from './app-edit-page';

const mutate = vi.fn();
let question: () => string | false | null = () => null;

vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('react-router', async () => ({
  ...(await vi.importActual<typeof import('react-router')>('react-router')),
  useNavigate: () => vi.fn(),
  useParams: () => ({ appId: 'saved' }),
}));
vi.mock('@tanstack/react-query', () => ({ useMutation: () => ({ isPending: false, mutate }) }));
vi.mock('@/api-client', () => ({ getEditableAppConfig: vi.fn() }));
vi.mock('@/api-client/@tanstack/react-query.gen', () => ({ createCustomAppMutation: () => ({}), updateEditableAppConfigMutation: () => ({}) }));
vi.mock('@/components/app-logo/app-logo', () => ({ AppLogo: () => null }));
vi.mock('@/desktop/dock-back', () => ({ useDockBack: () => false }));
vi.mock('@/desktop/custom-app-motion', () => ({
  useLeaveQuestion: (next: typeof question) => {
    question = next;
  },
}));
vi.mock('@/desktop/confirmation', () => ({ confirmDiscard: vi.fn(async () => true) }));
vi.mock('@/components/code-editor/code-editor', () => ({
  CodeEditor: ({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) => (
    <textarea aria-label={label} value={value} onChange={(event) => onChange(event.target.value)} />
  ),
}));
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));

vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

beforeEach(() => {
  mutate.mockReset();
  vi.mocked(toast.error).mockReset();
});

const saved = {
  ...convertLegacyToYaml({
    schemaVersion: 2,
    services: [{ name: 'web', image: 'nginx:alpine', isMain: true, internalPort: 80, environment: [{ key: 'TOKEN', value: 'secret' }] }],
  }),
  volumes: { private_data: {} },
};
const editing = (config = JSON.stringify(saved)) => {
  const loaderData = { config, urn: 'saved:_user' };
  return (
    <MemoryRouter>
      <AppEditPage {...({ loaderData } as unknown as Parameters<typeof AppEditPage>[0])} />
    </MemoryRouter>
  );
};
const create = () =>
  render(
    <MemoryRouter>
      <CustomAppCreatePage />
    </MemoryRouter>,
  );
const names = () => screen.getAllByPlaceholderText('my-service').map((input) => (input as HTMLInputElement).value);
const editor = async (label: string) => (await screen.findByLabelText(label)) as HTMLTextAreaElement;
const sent = () => mutate.mock.calls[0]?.[0].body.config;
const submit = async (label = 'Add') => {
  if (label === 'Add') fireEvent.change(screen.getByPlaceholderText('CUSTOM_APP_NAME_PLACEHOLDER'), { target: { value: 'my-app' } });
  fireEvent.click(screen.getByRole('button', { name: label }));
};

test('a discarded draft and an edited app leave nothing behind in the next new app', async () => {
  create();
  fireEvent.click(screen.getByRole('button', { name: 'Add service' }));
  await waitFor(() => expect(names()).toEqual(['web', 'service-2']));
  expect(question()).not.toBeNull();
  cleanup();

  render(editing());
  await waitFor(() => expect(screen.getByDisplayValue('secret')).toBeTruthy());
  cleanup();

  create();
  expect(names()).toEqual(['web']);
  expect(screen.queryByDisplayValue('secret')).toBeNull();
  expect(question()).toBeNull();
  await submit();
  await waitFor(() => expect(mutate).toHaveBeenCalledTimes(1));
  expect(sent()).toMatchObject({ services: { web: { image: 'nginx:alpine' } } });
  expect(sent()).not.toHaveProperty('volumes');
});

test('reading the same app again after an outage keeps what was typed', async () => {
  const { rerender } = render(editing());
  fireEvent.click(screen.getByRole('button', { name: 'Add service' }));
  await waitFor(() => expect(names()).toEqual(['web', 'service-2']));
  fireEvent.change(screen.getByDisplayValue('secret'), { target: { value: 'changed' } });
  rerender(editing());
  expect(names()).toEqual(['web', 'service-2']);
  expect(screen.getByDisplayValue('changed')).toBeTruthy();
});

test('options outside the services survive a save in JSON and count as a change', async () => {
  create();
  fireEvent.click(screen.getByRole('button', { name: 'Compose editor' }));
  const yaml = await editor('Compose YAML');
  fireEvent.change(yaml, { target: { value: `${yaml.value.trimEnd()}\nnetworks:\n  private:\n` } });
  const open = (name: string) => fireEvent.mouseDown(screen.getByRole('tab', { name }), { button: 0 });
  open('JSON');
  expect((await editor('Compose JSON')).value).not.toContain('private');
  expect(question()).not.toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'SAVE' }));
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Services updated from JSON'));
  open('YAML');
  expect((await editor('Compose YAML')).value).toContain('private:');
  fireEvent.click(screen.getByRole('button', { name: 'MULTI_SERVICE_BACK_TO_FORM' }));
  await waitFor(() => expect(names()).toEqual(['web']));
  await submit();
  await waitFor(() => expect(mutate).toHaveBeenCalledTimes(1));
  expect(sent()).toHaveProperty('networks.private');
});

test('the first refused submission says why', async () => {
  create();
  fireEvent.click(screen.getByRole('button', { name: 'Add service' }));
  await waitFor(() => expect(names()).toEqual(['web', 'service-2']));
  const field = (placeholder: string) => screen.getAllByPlaceholderText(placeholder)[1] as HTMLInputElement;
  fireEvent.change(field('nginx:latest'), { target: { value: 'alpine' } });
  fireEvent.change(field('my-service'), { target: { value: 'web' } });
  await submit();
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Service names must be unique.'));
  expect(mutate).not.toHaveBeenCalled();
});
