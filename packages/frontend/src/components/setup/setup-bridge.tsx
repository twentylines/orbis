import { IconArrowLeft } from '@tabler/icons-react';
import { lazy, type ReactNode, Suspense, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAppContext } from '@/context/app-context';
import { useResolvedColourMode } from '@/desktop/colour-mode';
import { DesktopPreferencesPreview, useDesktopPreferences } from '@/desktop/preferences';
import { changeSetup, setupDraft, setupSession, useSetup } from './setup-session';
import SetupUpdatePrompt from './setup-update-prompt';

const Restore = lazy(() => import('@/modules/setup-restore/setup-restore').then((module) => ({ default: module.SetupRestoreSteps })));
const Transfer = lazy(() => import('@/modules/host-transfer/host-transfer-panel').then((module) => ({ default: module.HostTransferPanel })));

/** Stands where the workspace will be, and lends the setup screen the account and its preferences. */
export function SetupBridge({ showSetupPrompt }: { showSetupPrompt: (content: ReactNode) => void }) {
  const { preferences, completeOnboarding, syncState, onboardingOrigin } = useDesktopPreferences();
  const { user } = useAppContext();
  const { look, panel, step } = useSetup();
  const [busy, setBusy] = useState(false);
  const back = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    changeSetup({
      workspace: {
        preferences,
        origin: onboardingOrigin,
        operator: user.operator,
        username: user.username,
        ready: syncState !== 'loading',
        complete: completeOnboarding,
        offerUpdate: () => showSetupPrompt(<SetupUpdatePrompt onDone={() => showSetupPrompt(null)} />),
      },
    });
  }, [preferences, onboardingOrigin, user, syncState, completeOnboarding, showSetupPrompt]);
  useLayoutEffect(() => () => changeSetup({ workspace: null, step: null }), []);
  const draft = useMemo(() => setupDraft(preferences, look), [preferences, look]);
  const mode = useResolvedColourMode(look.mode);
  const leave = () => changeSetup({ step: null });
  return (
    <DesktopPreferencesPreview value={draft} onChange={({ preset, mode }) => changeSetup({ look: { ...setupSession().look, preset, mode } })}>
      {panel && step
        ? createPortal(
            <section
              className="setup-panel orbis-theme"
              data-setup-step={step}
              data-desktop-preset={look.preset}
              data-desktop-mode={mode}
              aria-label={step === 'restore' ? 'Restore a backup' : 'Move from another server'}
            >
              <header>
                {busy ? null : (
                  <button type="button" aria-label="Back" onClick={() => (step === 'restore' && back.current ? back.current() : leave())}>
                    <IconArrowLeft size={22} aria-hidden="true" />
                  </button>
                )}
                <h2>{step === 'restore' ? 'Restore a backup' : 'Move from another server'}</h2>
              </header>
              <div className="setup-panel-body">
                <Suspense fallback={null}>
                  {step === 'restore' ? (
                    <Restore onActivityChange={setBusy} back={back} />
                  ) : (
                    <Transfer mode="receive" embedded recoveryScene onActivityChange={setBusy} onDismiss={leave} />
                  )}
                </Suspense>
              </div>
            </section>,
            panel,
          )
        : null}
    </DesktopPreferencesPreview>
  );
}
