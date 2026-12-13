import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { AnimatePresence, motion, useIsPresent } from 'framer-motion';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { captureConfirmationOpener } from '@/components/ui/Dialog/confirmation-morph';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { beginResetStartup } from '@/components/startup/reset-startup';
import { clientStatusHintEvent, markResetAccepted } from '@/components/recovery-progress/operation-status';
import { browserPasskeyReason, cancelPasskeyCeremony, passkeyErrorMessage, passkeyListOptions } from '@/modules/auth/passkeys/passkey-api';
import { resetPasskeyOptions, resetProofMethod, submitReset, validResetConfirmation, type ResetAccounts, type AcceptedReset } from './reset-api';
import { rememberResetCompletion } from './reset-completion';
import './system-reset.css';
export function ResetAccountChoices({ value, onChange }: { value: ResetAccounts | null; onChange: (value: ResetAccounts) => void }) {
  return (
    <fieldset className="system-reset-choices">
      <legend>Sign-in accounts</legend>
      <label>
        <input type="radio" name="reset-accounts" value="keep" checked={value === 'keep'} onChange={() => onChange('keep')} />
        <span>
          <strong>Keep accounts</strong>
          <span>Keep passwords, passkeys and two-factor authentication.</span>
        </span>
      </label>
      <label>
        <input type="radio" name="reset-accounts" value="remove" checked={value === 'remove'} onChange={() => onChange('remove')} />
        <span>
          <strong>Remove accounts</strong>
          <span>Remove every Orbis sign-in account and create a new operator during setup.</span>
        </span>
      </label>
    </fieldset>
  );
}
const slideDuration = 380;
const slideEase = [0.22, 0.78, 0.22, 1] as const;
// Clip the slower page at the moving edge of the foreground page.
const behind = { x: '-30%', clipPath: 'inset(0 70% 0 0)', opacity: 0.3 };
const ahead = { x: '100%', clipPath: 'inset(0 0% 0 0)', opacity: 1 };
const slide = {
  enter: (forward: boolean) => (forward ? ahead : behind),
  center: { ...ahead, x: '0%' },
  exit: (forward: boolean) => (forward ? behind : ahead),
};

function ResetPage({ intro, children }: { intro: string; children: ReactNode }) {
  const present = useIsPresent();
  return (
    <div inert={!present} aria-hidden={!present}>
      {present ? (
        <DialogDescription className="system-reset-intro">{intro}</DialogDescription>
      ) : (
        <div className="modal-body system-reset-intro">{intro}</div>
      )}
      <div className="system-reset-body">{children}</div>
    </div>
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
  const [accounts, setAccounts] = useState<ResetAccounts | null>(null);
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
      setAccounts(null);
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
    if (step === 2) {
      form.current?.reset();
      setConfirmation('');
    }
  };
  useLayoutEffect(() => {
    const viewport = pages.current;
    const start = fromHeight.current;
    fromHeight.current = 0;
    if (!open || !start || !viewport) return;
    const panel = viewport.closest<HTMLElement>('[role="dialog"]');
    if (panel) panel.scrollTop = 0;
    heading.current?.focus({ preventScroll: true });
    const page = viewport.querySelector<HTMLElement>(`[data-reset-step="${step}"]`);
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
    if (busy || proofMethod === 'checking' || !accounts || !validResetConfirmation(confirmation)) return;
    const values = new FormData(form.current ?? undefined);
    const password = String(values.get('password') ?? '');
    const totpCode = String(values.get('totpCode') ?? '');
    setBusy(true);
    setError(null);
    const controller = new AbortController();
    pending.current = controller;
    try {
      const method = proofMethod;
      let receipt: AcceptedReset;
      if (method === 'password')
        receipt = await submitReset(accounts, confirmation, { method, password, ...(totpCode ? { totpCode } : {}) }, controller.signal, recovery);
      else {
        const reason = browserPasskeyReason();
        if (reason) throw new Error(reason);
        const options = await resetPasskeyOptions(accounts, controller.signal);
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
          accounts,
          confirmation,
          { method, challengeId: options.challengeId, response, ...(totpCode ? { totpCode } : {}) },
          controller.signal,
          recovery,
        );
      }
      rememberResetCompletion(receipt);
      markResetAccepted();
      beginResetStartup('accepted');
      if (recovery) onClose();
      window.dispatchEvent(new Event(clientStatusHintEvent));
    } catch (failure) {
      if (!controller.signal.aborted) {
        setProofMethod('password');
        const message = failure instanceof Error ? failure.message : 'Reset was not confirmed. Check server status before retrying.';
        setError(proofMethod === 'passkey' ? `${message} You can use your password instead.` : message);
      }
    } finally {
      setBusy(false);
      pending.current = null;
      form.current?.reset();
    }
  };
  const content = (
    <>
      <DialogHeader>
        <DialogTitle ref={heading} tabIndex={-1}>
          {step === 2 ? (recovery ? 'Recover reset' : 'Reset Orbis?') : 'Reset Orbis'}
        </DialogTitle>
      </DialogHeader>
      <div ref={pages} className="system-reset-pages">
        <AnimatePresence initial={false} mode="popLayout" custom={forward}>
          <motion.div
            key={step}
            data-reset-step={step}
            variants={slide}
            custom={forward}
            initial="enter"
            animate="center"
            exit="exit"
            transition={{ duration: reduced ? 0 : slideDuration / 1000, ease: slideEase }}
          >
            <ResetPage
              intro={
                step === 0
                  ? 'Return Orbis to setup. Installed applications and their data are always kept.'
                  : step === 1
                    ? 'Choose what happens to your Orbis sign-in accounts.'
                    : 'This permanently erases Orbis preferences and saved links.'
              }
            >
              {step === 0 ? (
                <>
                  <p>Appearance, workspace, setup progress, update preferences and settings-sync consent will be cleared.</p>
                  <p>
                    App settings, storage, network access, installed software and server pairing trust stay in place so your applications keep
                    working.
                  </p>
                  {recovery ? (
                    <InlineFeedback variant="warning">
                      An interrupted reset needs confirmation. Choose the same account option as the original reset.
                    </InlineFeedback>
                  ) : null}
                </>
              ) : step === 1 ? (
                <ResetAccountChoices value={accounts} onChange={setAccounts} />
              ) : (
                <>
                  <InlineFeedback variant="danger">
                    {accounts === 'remove'
                      ? 'Remove all Orbis accounts, passwords, passkeys and two-factor settings.'
                      : 'Accounts and sign-in security are kept.'}{' '}
                    Apps and their data are kept.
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
                      label="Type RESET ORBIS to confirm"
                      autoComplete="off"
                      value={confirmation}
                      onChange={(event) => setConfirmation(event.target.value)}
                      error={confirmation && !validResetConfirmation(confirmation) ? 'Enter RESET ORBIS to enable Reset.' : undefined}
                      disabled={busy}
                    />
                    {proofMethod === 'checking' ? <output>Checking sign-in options…</output> : null}
                    {proofMethod === 'password' ? (
                      <Input
                        name="password"
                        label="Current account password"
                        type="password"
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
              {error ? <InlineFeedback>{error}</InlineFeedback> : null}
            </ResetPage>
          </motion.div>
        </AnimatePresence>
      </div>
      <DialogFooter className="system-reset-actions">
        <Button type="button" variant="outline" data-confirmation-cancel disabled={busy} onClick={() => (step ? move(step - 1) : onClose())}>
          {step ? 'Back' : 'Cancel'}
        </Button>
        {step < 2 ? (
          <Button type="button" disabled={step === 1 && !accounts} onClick={() => move(step + 1)}>
            Next
          </Button>
        ) : (
          <Button
            type="submit"
            form={formId}
            intent="danger"
            disabled={busy || proofMethod === 'checking' || !validResetConfirmation(confirmation)}
            aria-busy={busy}
          >
            Reset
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
  return (
    <section id="setting-system-reset" className="system-reset-panel settings-group">
      <div>
        <h3>Reset Orbis</h3>
        <p>Return to setup while keeping installed applications and their data.</p>
      </div>
      <Button
        ref={anchor}
        type="button"
        intent="danger"
        aria-haspopup="dialog"
        aria-expanded={open}
        tabIndex={open ? -1 : undefined}
        data-setting-review="reset-orbis"
        onClick={(event) => {
          captureConfirmationOpener(event.currentTarget);
          setOpen(true);
        }}
      >
        Reset
      </Button>
      <SystemResetWizard anchor={anchor} open={open} onClose={() => setOpen(false)} />
    </section>
  );
}
