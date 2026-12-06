import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { captureConfirmationOpener } from '@/components/ui/Dialog/confirmation-morph';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { StartupSurface } from '@/components/startup/startup-surface';
import { beginResetStartup } from '@/components/startup/reset-startup';
import { markResetAccepted, readOperationStatus } from '@/components/recovery-progress/operation-status';
import { browserPasskeyReason, cancelPasskeyCeremony, passkeyErrorMessage, passkeyListOptions } from '@/modules/auth/passkeys/passkey-api';
import { resetPasskeyOptions, resetProofMethod, submitReset, validResetConfirmation, type ResetAccounts, type AcceptedReset } from './reset-api';
import { openResetOnboarding, rememberResetCompletion } from './reset-completion';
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
  const [accounts, setAccounts] = useState<ResetAccounts | null>(null);
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [proofMethod, setProofMethod] = useState<'checking' | 'password' | 'passkey'>('checking');
  const [accepted, setAccepted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const formId = useId();
  const wasOpen = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const previousStep = useRef(0);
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
  useLayoutEffect(() => {
    if (!open) {
      previousStep.current = 0;
      return;
    }
    if (step === previousStep.current) return;
    previousStep.current = step;
    if (!anchor || !heading.current) return;
    const panel = heading.current.closest<HTMLElement>('[role="dialog"]');
    if (panel) panel.scrollTop = 0;
    heading.current.focus({ preventScroll: true });
  }, [anchor, open, step]);
  useEffect(() => {
    if (!open || step !== 2) return;
    let active = true;
    setProofMethod('checking');
    void resetProofMethod(false, browserPasskeyReason(), passkeyListOptions().queryFn).then((method) => {
      if (active) setProofMethod(method);
    });
    return () => {
      active = false;
    };
  }, [open, step]);
  useEffect(
    () => () => {
      pending.current?.abort();
      cancelPasskeyCeremony();
    },
    [],
  );
  useEffect(() => {
    if (!accepted) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const status = await readOperationStatus(controller.signal);
        if (controller.signal.aborted) return;
        setReconnecting(false);
        if (status.state === 'idle' && status.supported) {
          if (openResetOnboarding(status)) return;
        }
      } catch {
        if (!controller.signal.aborted) setReconnecting(true);
      }
      if (!controller.signal.aborted) timer = setTimeout(check, 1200);
    };
    void check();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [accepted]);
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
      setAccepted(true);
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
  if (accepted)
    return (
      <StartupSurface
        overlay
        initial
        setupSpace
        attention={reconnecting}
        label="Resetting preferences"
        status={{
          title: reconnecting ? 'Reconnecting' : 'Getting ready',
          message: 'Waiting for the server to respond. Your applications and data are kept.',
        }}
      />
    );
  const content = (
    <>
      <DialogHeader>
        <DialogTitle ref={heading} tabIndex={-1}>
          {step === 2 ? (recovery ? 'Recover reset' : 'Reset Orbis?') : 'Reset Orbis'}
        </DialogTitle>
      </DialogHeader>
      <DialogDescription className="system-reset-intro">
        {step === 0
          ? 'Return Orbis to setup. Installed applications and their data are always kept.'
          : step === 1
            ? 'Choose what happens to your Orbis sign-in accounts.'
            : 'This permanently erases Orbis preferences and saved links.'}
      </DialogDescription>
      <div className="system-reset-body">
        {step === 0 ? (
          <>
            <p>Appearance, workspace, setup progress, update preferences and settings-sync consent will be cleared.</p>
            <p>App settings, storage, network access, installed software and server pairing trust stay in place so your applications keep working.</p>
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
      </div>
      <DialogFooter className="system-reset-actions">
        <Button
          type="button"
          variant="outline"
          data-confirmation-cancel
          disabled={busy}
          onClick={() => {
            setError(null);
            if (step) {
              setStep(step - 1);
              setConfirmation('');
            } else onClose();
          }}
        >
          {step ? 'Back' : 'Cancel'}
        </Button>
        {step < 2 ? (
          <Button
            type="button"
            disabled={step === 1 && !accounts}
            onClick={() => {
              if (step === 1) setProofMethod('checking');
              setStep(step + 1);
              setError(null);
            }}
          >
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
