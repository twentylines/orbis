import { useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { IconAlertTriangle, IconChevronRight } from '@tabler/icons-react';
import { useIsPresent } from 'framer-motion';
import { SlidePages, slideDuration, slideEase } from '@/components/ui/SlidePages';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { AmnesiaLogo } from '@/components/orbis-logo/orbis-logo';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { captureConfirmationOpener } from '@/components/ui/Dialog/confirmation-morph';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { beginResetStartup } from '@/components/startup/reset-startup';
import { clientStatusHintEvent, readOperationStatus, markResetAccepted } from '@/components/recovery-progress/operation-status';
import { browserPasskeyReason, cancelPasskeyCeremony, passkeyErrorMessage, passkeyListOptions } from '@/modules/auth/passkeys/passkey-api';
import {
  resetPhrase,
  resetPasskeyOptions,
  resetProofMethod,
  submitReset,
  validResetConfirmation,
  type ResetChoice,
  type AcceptedReset,
} from './reset-api';
import { SheetCard } from '@/modules/settings/components/setting-rows/sheet-rows';
import { useThemed } from '@/modules/themes/theme-box';
import { rememberResetCompletion } from './reset-completion';
import { ResetBlackout } from './reset-blackout';
import './system-reset.css';

const resetChoices = [
  {
    id: 'erase',
    title: 'Erase data',
    summary: 'Remove Orbis-managed apps and their data.',
    detail: 'Delete all Orbis accounts, settings, managed apps and their data.',
  },
  {
    id: 'remove',
    title: 'Reset settings',
    summary: 'Keep apps and their data.',
    detail: 'Delete all Orbis accounts and settings. Keep apps and their data.',
  },
  { id: 'keep', title: 'Keep accounts', summary: '', detail: 'Clear preferences and saved links. Keep accounts, apps and their data.' },
] as const;

export function ResetChoices({
  value,
  onChange,
  recovery,
}: {
  value: ResetChoice | null;
  onChange: (value: ResetChoice) => void;
  recovery?: boolean;
}) {
  return (
    <fieldset className="system-reset-choices" aria-label="Reset options">
      {resetChoices.map(({ id, title, detail, summary }) =>
        id === 'keep' && !recovery ? null : (
          <label key={id} part="form.row" className={id === 'erase' ? 'system-reset-erase' : undefined}>
            <input part="radio" type="radio" name="reset-choice" value={id} checked={value === id} onChange={() => onChange(id)} />
            <span>
              <strong part="form.label">
                {id === 'erase' && <IconAlertTriangle size={17} aria-hidden="true" />}
                {title}
              </strong>
              <span part="form.hint">{recovery ? detail : summary}</span>
            </span>
          </label>
        ),
      )}
    </fieldset>
  );
}
function ResetPage({ intro, children }: { intro: string; children: ReactNode }) {
  const present = useIsPresent();
  return (
    <>
      {present ? (
        <DialogDescription className="system-reset-intro">{intro}</DialogDescription>
      ) : (
        <div className="modal-body system-reset-intro">{intro}</div>
      )}
      <div className="system-reset-body">{children}</div>
    </>
  );
}

export function SystemResetWizard({
  open,
  onClose,
  recovery = false,
  anchor,
}: {
  open: boolean;
  onClose: () => void;
  recovery?: boolean;
  anchor?: RefObject<HTMLButtonElement | null>;
}) {
  const [step, setStep] = useState(0);
  const [forward, setForward] = useState(true);
  const reduced = useReducedMotion();
  const pages = useRef<HTMLDivElement>(null);
  const fromHeight = useRef(0);
  const [choice, setChoice] = useState<ResetChoice | null>(null);
  const warning = step === 2 && choice === 'erase';
  const confirming = step === (choice === 'erase' ? 3 : 2);
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [proofMethod, setProofMethod] = useState<'checking' | 'password' | 'passkey'>('checking');
  const [error, setError] = useState<string | null>(null);
  const formId = useId();
  const wasOpen = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    if (open && !wasOpen.current) {
      setStep(0);
      setChoice(null);
      setConfirmation('');
      setError(null);
      setProofMethod('checking');
    }
    wasOpen.current = open;
  }, [open]);
  const move = (next: number) => {
    fromHeight.current = pages.current?.getBoundingClientRect().height ?? 0;
    setForward(next > step);
    setStep(next);
    setError(null);
    if (confirming) {
      form.current?.reset();
      setConfirmation('');
    }
  };
  useLayoutEffect(() => {
    const viewport = pages.current;
    const start = fromHeight.current;
    fromHeight.current = 0;
    if (!open || !start || !viewport) return;
    viewport.scrollTop = 0;
    const panel = viewport.closest<HTMLElement>('[role="dialog"]');
    if (panel) panel.scrollTop = 0;
    heading.current?.focus({ preventScroll: true });
    const page = viewport.querySelector<HTMLElement>(`[data-slide-step="${step}"]`);
    if (reduced || !viewport.animate || !page) return;
    const animation = viewport.animate([{ height: `${start}px` }, { height: `${page.offsetHeight}px` }], {
      duration: slideDuration,
      easing: `cubic-bezier(${slideEase})`,
    });
    return () => animation.cancel();
  }, [open, step, reduced]);
  useEffect(() => {
    if (!open) return;
    let active = true;
    setProofMethod('checking');
    void resetProofMethod(false, browserPasskeyReason(), passkeyListOptions().queryFn).then((method) => {
      if (active) setProofMethod(method);
    });
    return () => {
      active = false;
    };
  }, [open]);
  useEffect(
    () => () => {
      pending.current?.abort();
      cancelPasskeyCeremony();
    },
    [],
  );
  const reset = async () => {
    if (!confirming || busy || proofMethod === 'checking' || !choice || !validResetConfirmation(confirmation, choice)) return;
    const values = new FormData(form.current ?? undefined);
    const password = String(values.get('password') ?? '');
    const totpCode = String(values.get('totpCode') ?? '');
    setBusy(true);
    setError(null);
    const controller = new AbortController();
    pending.current = controller;
    let handedOff = false;
    try {
      const method = proofMethod;
      let receipt: AcceptedReset;
      if (method === 'password')
        receipt = await submitReset(choice, confirmation, { method, password, ...(totpCode ? { totpCode } : {}) }, controller.signal, recovery);
      else {
        const reason = browserPasskeyReason();
        if (reason) throw new Error(reason);
        const options = await resetPasskeyOptions(choice, controller.signal);
        if (options.requiresTotp && !totpCode) {
          setError('Enter the current authentication code before using your passkey.');
          return;
        }
        const client = await import('@simplewebauthn/browser');
        controller.signal.throwIfAborted();
        const response = await client.startAuthentication({ optionsJSON: options.options }).catch((failure) => {
          throw new Error(passkeyErrorMessage(failure));
        });
        controller.signal.throwIfAborted();
        receipt = await submitReset(
          choice,
          confirmation,
          { method, challengeId: options.challengeId, response, ...(totpCode ? { totpCode } : {}) },
          controller.signal,
          recovery,
        );
      }
      rememberResetCompletion(receipt);
      handedOff = true;
      markResetAccepted();
      beginResetStartup('accepted');
      if (recovery) onClose();
      window.dispatchEvent(new Event(clientStatusHintEvent));
    } catch (failure) {
      // A lost response or a failed grant can leave a durable reset intent.
      // Consult the server before taking down the blackout. Never replay a POST.
      if (!controller.signal.aborted) {
        const snapshot = await readOperationStatus(controller.signal).catch(() => null);
        if (controller.signal.aborted) return;
        if (snapshot?.state === 'resetting' && !snapshot.unavailable && !recovery) {
          handedOff = true;
          beginResetStartup('accepted');
          window.dispatchEvent(new Event(clientStatusHintEvent));
          return;
        }
        setProofMethod('password');
        const message = failure instanceof Error ? failure.message : 'Reset was not confirmed. Check server status before retrying.';
        setError(proofMethod === 'passkey' ? `${message} You can use your password instead.` : message);
      }
    } finally {
      if (!handedOff) setBusy(false);
      pending.current = null;
      form.current?.reset();
    }
  };
  const selected = resetChoices.find((option) => option.id === choice);
  function introduction() {
    if (step === 0)
      return recovery
        ? 'An earlier reset was interrupted. Review your original choice to continue.'
        : 'Resetting Orbis takes you back to setup. You’ll create a new operator account and choose your settings again.';
    if (step === 1)
      return recovery
        ? 'Select the same option you chose before the interruption.'
        : 'Both options clear Orbis accounts and settings. Choose what happens to your apps.';
    if (warning) return 'Orbis will uninstall every Docker app it manages and permanently delete the data it stores for those apps.';
    return 'This action cannot be undone.';
  }
  const content = (
    <>
      {busy ? <ResetBlackout /> : null}
      <DialogHeader>
        <DialogTitle ref={heading} tabIndex={-1}>
          {warning ? (
            <span className="system-reset-warning-title">
              <IconAlertTriangle size={22} aria-hidden="true" />
              Before you erase
            </span>
          ) : confirming ? (
            recovery ? (
              'Recover reset'
            ) : (
              `${selected?.title}?`
            )
          ) : (
            'Reset Orbis'
          )}
        </DialogTitle>
      </DialogHeader>
      <div ref={pages} className="system-reset-pages">
        <SlidePages step={step} forward={forward}>
          <ResetPage intro={introduction()}>
            {step === 0 ? (
              <>
                {!recovery && <p>You can keep your apps and their data or erase them as part of the reset.</p>}
                <p>Your backups, independent Docker apps and server network settings stay in place.</p>
              </>
            ) : step === 1 ? (
              <ResetChoices value={choice} onChange={setChoice} recovery={recovery} />
            ) : warning ? (
              <>
                <p>
                  All Orbis accounts, settings and saved links will also be deleted. Backups and Docker apps you manage outside Orbis will stay in
                  place.
                </p>
                <p>
                  <strong>This cannot be undone.</strong> Back up anything you want to keep before continuing.
                </p>
              </>
            ) : (
              <>
                <InlineFeedback variant="danger">
                  {selected?.detail} {choice !== 'keep' && 'This includes passwords, passkeys and two-factor settings.'}
                </InlineFeedback>
                <form
                  id={formId}
                  ref={form}
                  onSubmit={(event) => {
                    event.preventDefault();
                    void reset();
                  }}
                  className="system-reset-form"
                >
                  <Input
                    name="reset-confirmation"
                    label={`Type ${resetPhrase(choice)} to confirm`}
                    autoComplete="off"
                    value={confirmation}
                    onChange={(event) => {
                      setConfirmation(event.target.value);
                      setError(null);
                    }}
                    aria-invalid={!!confirmation && !validResetConfirmation(confirmation, choice)}
                    disabled={busy}
                  />
                  {proofMethod === 'checking' ? <output>Checking sign-in options…</output> : null}
                  {proofMethod === 'password' ? (
                    <Input
                      name="password"
                      label="Current account password"
                      type="password"
                      required
                      autoComplete="current-password"
                      maxLength={1024}
                      disabled={busy}
                    />
                  ) : null}
                  <Input
                    name="totpCode"
                    label="Authentication code if enabled"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    pattern="[0-9]{6}"
                    maxLength={6}
                    disabled={busy}
                  />
                </form>
              </>
            )}
            {confirming ? (
              <div className="system-reset-message" role="alert">
                {error || (confirmation && !validResetConfirmation(confirmation, choice) ? `Enter ${resetPhrase(choice)} to confirm.` : '')}
              </div>
            ) : null}
          </ResetPage>
        </SlidePages>
      </div>
      <DialogFooter className="system-reset-actions">
        <Button type="button" variant="outline" data-confirmation-cancel disabled={busy} onClick={() => (step ? move(step - 1) : onClose())}>
          {step ? 'Back' : 'Cancel'}
        </Button>
        {confirming ? (
          <Button
            type="submit"
            form={formId}
            intent="danger"
            disabled={busy || proofMethod === 'checking' || !validResetConfirmation(confirmation, choice)}
            aria-busy={busy}
          >
            {choice === 'keep' ? 'Reset' : selected?.title}
          </Button>
        ) : (
          <Button type="button" disabled={step === 1 && !choice} onClick={() => move(step + 1)}>
            {warning ? 'Continue' : 'Next'}
          </Button>
        )}
      </DialogFooter>
    </>
  );
  const contentProps = { className: 'system-reset-dialog', closeDisabled: busy } as const;
  return (
    <Dialog
      modal={!anchor}
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      {anchor ? (
        <AnchoredDialogContent anchor={anchor} size="md" type="danger" expand {...contentProps}>
          {content}
        </AnchoredDialogContent>
      ) : (
        <DialogContent
          size="sm"
          presentation="confirmation"
          {...contentProps}
          onEscapeKeyDown={(event) => {
            if (busy) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (busy) event.preventDefault();
          }}
        >
          {content}
        </DialogContent>
      )}
    </Dialog>
  );
}
export function SystemResetPanel() {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const heading = useId();
  const review = (event: MouseEvent<HTMLButtonElement>) => {
    captureConfirmationOpener(event.currentTarget);
    setOpen(true);
  };
  const wizard = <SystemResetWizard anchor={anchor} open={open} onClose={() => setOpen(false)} />;
  if (useThemed())
    return (
      <SheetCard
        id="setting-system-reset"
        heading={heading}
        title="Reset"
        tab="Advanced"
        about="Reset accounts and settings, or erase apps and their data too."
        action={
          <Button
            ref={anchor}
            type="button"
            aria-label="Review reset options"
            aria-haspopup="dialog"
            aria-expanded={open}
            data-setting-review="reset-orbis"
            onClick={review}
          >
            Reset…
          </Button>
        }
      >
        {wizard}
      </SheetCard>
    );
  return (
    <section id="setting-system-reset" className="system-reset-panel settings-group settings-about-summary">
      <div className="settings-about-brand">
        <AmnesiaLogo />
        <div>
          <h3>Reset options</h3>
          <p>Reset accounts and settings, or erase apps and their data too.</p>
        </div>
      </div>
      <Button
        ref={anchor}
        type="button"
        intent="danger"
        size="icon"
        className="settings-about-action"
        aria-label="Review reset options"
        aria-haspopup="dialog"
        aria-expanded={open}
        tabIndex={open ? -1 : undefined}
        data-setting-review="reset-orbis"
        onClick={review}
      >
        <IconChevronRight size={20} aria-hidden="true" />
      </Button>
      {wizard}
    </section>
  );
}
