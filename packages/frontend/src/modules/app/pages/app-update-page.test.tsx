import type { ReactNode } from 'react';
import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import { AppUpdateReview } from '../components/app-update-review/app-update-review';
import AppUpdatePage from './app-update-page';

const navigate = vi.fn();
const mutate = vi.fn();
let accessReview: { version: string; items: string[]; confirmation: string } | undefined;
vi.mock('@/desktop/preferences', () => ({ useDesktopPreferences: () => ({ preferences: { mode: 'light' }, resolvedMode: 'light' }) }));

vi.mock('@/api-client/@tanstack/react-query.gen', () => ({
  getAppComposeDiffOptions: () => ({ queryKey: ['compose-diff'] }),
  getAppConfigDiffOptions: () => ({ queryKey: ['config-diff'] }),
  getAppOptions: () => ({ queryKey: ['app'] }),
  updateAppMutation: () => ({}),
}));

vi.mock('@tanstack/react-query', () => ({
  queryOptions: (options: unknown) => options,
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  useMutation: () => ({
    isPending: false,
    mutate,
  }),
  useQuery: ({ queryKey, initialData }: { queryKey: string[]; initialData?: unknown }) => {
    if (queryKey[0] === 'app') {
      return { data: initialData };
    }

    if (queryKey[0] === 'config-diff') {
      return {
        data: { current: '', new: '' },
        isSuccess: true,
        isLoading: false,
      };
    }

    return {
      data: { current: '{}', new: '{}', accessReview },
      isSuccess: true,
      isLoading: false,
    };
  },
}));

vi.mock('react-router', async () => {
  const actual = await vi.importActual<typeof import('react-router')>('react-router');

  return {
    ...actual,
    redirect: vi.fn(),
    useLocation: () => ({ state: { from: '/apps' } }),
    useNavigate: () => navigate,
    useNavigation: () => ({ state: 'idle' }),
    useParams: () => ({ appId: 'app-id', storeId: 'store-id' }),
  };
});

vi.mock('@/components/ui/Dialog/AnchoredDialogContent', () => ({
  AnchoredDialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/components/app-logo/app-logo', () => ({
  AppLogo: ({ alt }: { alt: string }) => <div>{alt}</div>,
}));

vi.mock('@/components/ui/Button', () => ({
  Button: ({ children, ...props }: { children: ReactNode }) => <button {...props}>{children}</button>,
}));

vi.mock('@/components/ui/ScrollArea/ScrollArea', () => ({
  ScrollArea: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/components/ui/Stepper/Stepper', () => ({
  StepContent: ({ children }: { children: ReactNode; step: number }) => <div>{children}</div>,
  Stepper: ({ children }: { children: ReactNode; currentStep: number }) => <div>{children}</div>,
  StepTrigger: ({ title }: { title: string; onStepChange: (step: number) => void; step: number }) => <button type="button">{title}</button>,
  StepTriggerList: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/components/ui/Switch/Switch', () => ({
  Switch: ({ label }: { label: string }) => (
    <label>
      <input type="checkbox" />
      {label}
    </label>
  ),
}));

vi.mock('@/components/code-editor/code-editor', () => ({
  CodeEditor: () => <div />,
}));

vi.mock('framer-motion', () => ({
  MotionConfig: ({ children }: { children: ReactNode }) => <>{children}</>,
  motion: {
    div: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  },
}));

vi.mock('react-hot-toast', () => ({
  default: {
    error: vi.fn(),
  },
}));

const i18n = i18next.createInstance();

beforeEach(async () => {
  navigate.mockReset();
  mutate.mockReset();
  accessReview = undefined;

  if (!i18n.isInitialized) {
    await i18n.use(initReactI18next).init({
      fallbackLng: 'en',
      interpolation: {
        escapeValue: false,
      },
      lng: 'en',
      react: {
        useSuspense: false,
      },
      resources: {
        en: {
          translation: {
            APP_ACTION_CANCEL: 'Cancel',
            APP_UPDATE_COMPOSE_SUBTITLE: 'Compose review.',
            APP_UPDATE_COMPOSE_TITLE: 'Compose',
            APP_UPDATE_CONFIGURATION_SUBTITLE: 'Configuration review.',
            APP_UPDATE_CONFIGURATION_TITLE: 'Configuration',
            APP_UPDATE_FORM_BACK: 'Back',
            APP_UPDATE_FORM_NEXT: 'Next',
            APP_UPDATE_FORM_SUBMIT: 'Update',
            APP_UPDATE_FORM_TITLE: 'Update {{name}}',
            APP_UPDATE_INFORMATION_SUBTITLE: 'To update <name/> to version <strong/>, follow the steps to review and apply the update.',
            APP_UPDATE_INFORMATION_TITLE: 'Information',
            LOADING: 'Loading',
          },
        },
      },
    });
  }
});

describe('AppUpdatePage', () => {
  it.each([false, true])('binds the update dialog to the displayed permissions, access change=%s', (changed) => {
    if (changed) accessReview = { version: '1.2', items: ['Path without Orbis sign-in — /api/*'], confirmation: 'b'.repeat(64) };
    render(
      <MemoryRouter>
        <I18nextProvider i18n={i18n}>
          <AppUpdateReview
            appName="Demo"
            urn="demo:store"
            currentVersion="1.0"
            nextVersion="1.1"
            anchor={{ current: null }}
            open
            reviewPath="/review"
            returnPath="/apps"
            onClose={vi.fn()}
          />
        </I18nextProvider>
      </MemoryRouter>,
    );
    if (changed) {
      expect(screen.getByText('Path without Orbis sign-in — /api/*')).toBeVisible();
      expect(screen.getByText('1.0 to 1.2')).toBeVisible();
    } else expect(screen.getByText('1.0 to 1.1')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: changed ? 'Allow and update' : 'Update' }));
    expect(mutate).toHaveBeenCalledWith({
      path: { urn: 'demo:store' },
      body: { performBackup: true, ...(changed && { accessConfirmation: 'b'.repeat(64) }) },
    });
  });

  it('shows the new access and sends its confirmation only when approved', () => {
    accessReview = {
      version: '1.2',
      items: ['Extra port without Orbis sign-in — 2222:22', 'Shared files — downloads (read only)'],
      confirmation: 'a'.repeat(64),
    };
    const loaderData = { info: { name: 'Demo', urn: 'demo:store', version: '1.0' }, metadata: { latestDockerVersion: '1.1' } };
    render(
      <I18nextProvider i18n={i18n}>
        <AppUpdatePage {...({ loaderData } as unknown as Parameters<typeof AppUpdatePage>[0])} />
      </I18nextProvider>,
    );
    expect(screen.getByText('New access for version 1.2')).toBeInTheDocument();
    for (const item of accessReview.items) expect(screen.getByText(item)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Next'));
    fireEvent.click(screen.getByText('Next'));
    expect(mutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Allow and update'));
    expect(mutate).toHaveBeenCalledWith({
      path: { urn: 'demo:store' },
      body: { performBackup: true, accessConfirmation: accessReview.confirmation },
    });
  });

  it('renders malicious update metadata as text instead of parsing it as HTML', () => {
    const maliciousVersion = '</strong><strong>pwned</strong><strong>';
    const appData = {
      info: {
        name: 'Example App',
        urn: 'example-app:store-id',
        version: '1.0.0',
      },
      metadata: {
        latestDockerVersion: maliciousVersion,
        latestVersion: null,
      },
    } as unknown as Parameters<typeof AppUpdatePage>[0]['loaderData'];

    const { container } = render(
      <I18nextProvider i18n={i18n}>
        <AppUpdatePage {...({ loaderData: appData } as unknown as Parameters<typeof AppUpdatePage>[0])} />
      </I18nextProvider>,
    );

    expect(screen.queryByText('pwned')).not.toBeInTheDocument();
    expect(container.querySelectorAll('strong')).toHaveLength(1);
    expect(container).toHaveTextContent(`To update Example App to version ${maliciousVersion}, follow the steps to review and apply the update.`);
  });
});
