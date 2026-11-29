import { IconShield } from '@tabler/icons-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { Button } from '@/components/ui/Button';
import { duringCoreUpdateRequest } from '@/desktop/core-update-request';
import {
  applyControllerHandoff,
  ControllerHandoffError,
  type ControllerHandoff,
  readControllerHandoffStatus,
  reviewControllerHandoff,
} from '../controller-handoff';

const handoffStatusMessage: Record<ControllerHandoff['state'], string> = {
  planned: 'The host still reports this review as planned.',
  accepted: 'The host accepted the handoff.',
  stopping: 'Orbis is pausing.',
  held: 'Orbis is paused.',
  'return-accepted': 'Sentinel accepted the return to Orbis.',
  returning: 'Orbis is starting again.',
  complete: 'The handoff completed.',
  cancelled: 'The handoff was cancelled.',
  attention: 'This handoff needs attention in Sentinel.',
};

export function SentinelControllerHandoff({ active, portalUrl }: { active: boolean; portalUrl: string }) {
  const [stage, setStage] = useState<'idle' | 'reviewing' | 'review' | 'entering' | 'uncertain'>('idle');
  const [plan, setPlan] = useState<ControllerHandoff | null>(null);
  const [message, setMessage] = useState('');
  const [statusMessage, setStatusMessage] = useState('');
  const [checking, setChecking] = useState(false);
  const operation = useRef<AbortController | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const pending = stage === 'reviewing' || stage === 'entering';

  const clear = useCallback(() => {
    operation.current?.abort();
    operation.current = null;
    setStage((current) => (current === 'entering' || current === 'uncertain' ? 'uncertain' : 'idle'));
    setMessage('');
    setChecking(false);
  }, []);

  useEffect(() => {
    if (!active) clear();
  }, [active, clear]);

  useEffect(() => {
    window.addEventListener('pagehide', clear);
    return () => {
      window.removeEventListener('pagehide', clear);
      operation.current?.abort();
      operation.current = null;
    };
  }, [clear]);

  const review = async () => {
    if (!active || operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setMessage('');
    setStage('reviewing');
    try {
      const next = await reviewControllerHandoff(portalUrl, controller.signal);
      if (controller.signal.aborted) return;
      setPlan(next);
      setStage('review');
    } catch (error) {
      if (controller.signal.aborted) return;
      setMessage(error instanceof ControllerHandoffError ? error.message : 'Recovery readiness could not be verified. Try again shortly.');
      setStage('idle');
    } finally {
      if (operation.current === controller) operation.current = null;
    }
  };

  const enter = async () => {
    if (!active || operation.current || !plan || stage !== 'review' || plan.portalUrl !== portalUrl) return;
    if (plan.expiresAtMs <= Date.now()) {
      setMessage('The recovery review expired. Review it again before continuing.');
      setPlan(null);
      setStage('idle');
      return;
    }
    const controller = new AbortController();
    operation.current = controller;
    setStage('entering');
    setMessage('');
    setStatusMessage('');
    try {
      const accepted = await duringCoreUpdateRequest(() => applyControllerHandoff(plan, controller.signal));
      if (controller.signal.aborted) return;
      if (['accepted', 'stopping', 'held'].includes(accepted.state)) {
        window.location.assign(accepted.portalUrl);
      } else {
        setStage('uncertain');
      }
    } catch {
      if (!controller.signal.aborted) setStage('uncertain');
    } finally {
      if (operation.current === controller) operation.current = null;
    }
  };

  const checkStatus = async () => {
    if (!active || operation.current || !plan || stage !== 'uncertain') return;
    const controller = new AbortController();
    operation.current = controller;
    setChecking(true);
    try {
      const current = await readControllerHandoffStatus(plan, controller.signal);
      if (!controller.signal.aborted) setStatusMessage(handoffStatusMessage[current.state]);
    } catch (error) {
      if (!controller.signal.aborted) {
        const signIn = error instanceof ControllerHandoffError && (error.status === 401 || error.status === 403);
        setStatusMessage(signIn ? 'Sign in again to check this handoff.' : 'Orbis could not verify the handoff. Check in Sentinel.');
      }
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        setChecking(false);
      }
    }
  };

  return (
    <>
      <Button
        ref={trigger}
        type="button"
        variant="outline"
        disabled={!active || pending}
        loading={stage === 'reviewing'}
        onClick={() => void review()}
      >
        {stage === 'reviewing' ? null : <IconShield size={18} aria-hidden="true" />}
        {stage === 'reviewing' ? 'Reviewing recovery…' : 'Pause Orbis'}
      </Button>
      {message ? <p role="alert">{message}</p> : null}
      <Dialog
        open={active && (stage === 'review' || stage === 'entering' || stage === 'uncertain')}
        onOpenChange={(open) => {
          if (!open && stage !== 'entering') {
            if (checking) clear();
            setStage('idle');
            setPlan(null);
          }
        }}
      >
        <DialogContent closeDisabled={stage === 'entering'} restoreFocusTo={trigger}>
          <DialogHeader>
            <DialogTitle>{stage === 'uncertain' ? 'Check recovery in Sentinel' : 'Pause Orbis for recovery?'}</DialogTitle>
            <DialogDescription>
              {stage === 'uncertain' ? (
                <span aria-live="polite">{statusMessage || 'The handoff may have started. Check its status before trying again.'}</span>
              ) : (
                'Orbis will pause while Sentinel keeps recovery available. Your apps and the server will stay running.'
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            {stage === 'uncertain' ? (
              <>
                <Button type="button" variant="outline" disabled={!plan || checking} onClick={() => void checkStatus()}>
                  {checking ? 'Checking status…' : 'Check status'}
                </Button>
                <Button asChild intent="primary">
                  <a href={portalUrl}>Open Sentinel</a>
                </Button>
              </>
            ) : (
              <>
                <Button
                  type="button"
                  variant="outline"
                  disabled={pending}
                  onClick={() => {
                    setStage('idle');
                    setPlan(null);
                  }}
                >
                  Cancel
                </Button>
                <Button type="button" intent="primary" disabled={pending} onClick={() => void enter()}>
                  {stage === 'entering' ? 'Opening recovery…' : 'Pause Orbis and open Sentinel'}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
