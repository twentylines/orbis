import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { hostRequest } from './core-update-api';
import { usePlatformAccess } from './platform-access-context';
import { useWindowVisible } from './window-visibility';

type Setup = { phase: 'idle' | 'starting' | 'installing' | 'connecting' | 'sign-in' | 'ready' | 'retry'; url?: string };
export type TailscaleStep =
  | { kind: 'idle' | 'retry'; start: () => void }
  | { kind: 'working'; text: string }
  | { kind: 'sign-in' | 'enable-https' | 'approve'; url: string }
  | { kind: 'ready'; url: string };

const signInPage = /^https:\/\/login\.tailscale\.com\/a\/[a-zA-Z0-9_-]{1,256}$/;

/** Installs Tailscale, signs in and gets the certificate. The person only answers what Tailscale itself has to ask. */
export function useTailscaleSetup(): TailscaleStep {
  const { refresh, sessionSignal, status } = usePlatformAccess();
  const refreshAccess = useEffectEvent(refresh);
  const visible = useWindowVisible();
  const [setup, setSetup] = useState<Setup>({ phase: 'idle' });
  const [attempt, setAttempt] = useState(0);
  const [submitted, setSubmitted] = useState(0);
  const active = visible && !sessionSignal?.aborted;
  const phase = setup.phase;
  useEffect(() => {
    if (!active || attempt !== submitted) return;
    const controller = new AbortController();
    const signal = sessionSignal ? AbortSignal.any([controller.signal, sessionSignal]) : controller.signal;
    let timer: number;
    let failures = 0;
    const poll = async () => {
      try {
        const next = await hostRequest<Setup>('tailscale/setup', undefined, signal);
        if (signal.aborted) return;
        setSetup(next);
        failures = 0;
        if (next.phase === 'idle') return;
        if (next.phase === 'ready' || next.phase === 'retry') {
          refreshAccess();
          return;
        }
      } catch {
        if (signal.aborted) return;
        if (++failures >= 3) {
          setSetup({ phase: 'retry' });
          return;
        }
      }
      timer = window.setTimeout(poll, 1500);
    };
    void poll();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [active, attempt, submitted, sessionSignal]);

  const start = async () => {
    const id = attempt + 1;
    setAttempt(id);
    setSetup({ phase: 'starting' });
    try {
      await hostRequest<Setup>('tailscale/setup', {}, sessionSignal);
    } catch {
      // A lost response can still mean setup started. Check before allowing a retry.
    } finally {
      setSubmitted(id);
    }
  };

  const enableHttps = status?.dashboardSetup === 'enable-https';
  const approve = status?.state === 'needs-approval';
  const waiting = enableHttps || approve;
  useEffect(() => {
    if (!active || !waiting) return;
    const timer = window.setInterval(() => refreshAccess(), 5000);
    return () => window.clearInterval(timer);
  }, [active, waiting]);
  const goOn = useEffectEvent(() => void start());
  const asked = useRef(false);
  if (attempt > 0 && waiting) asked.current = true;
  const cleared = status?.state === 'connected' && !waiting && !status.dashboardUrl;
  useEffect(() => {
    if (!active || !cleared || !asked.current) return;
    asked.current = false;
    goOn();
  }, [active, cleared]);

  if (status?.dashboardUrl) return { kind: 'ready', url: status.dashboardUrl };
  if (enableHttps) return { kind: 'enable-https', url: 'https://login.tailscale.com/admin/dns' };
  if (approve) return { kind: 'approve', url: 'https://login.tailscale.com/admin/machines' };
  if (phase === 'sign-in' && setup.url && signInPage.test(setup.url)) return { kind: 'sign-in', url: setup.url };
  if (['starting', 'installing', 'connecting', 'sign-in'].includes(phase))
    return { kind: 'working', text: phase === 'installing' ? 'Installing Tailscale…' : 'Connecting…' };
  return { kind: phase === 'retry' ? 'retry' : 'idle', start: () => void start() };
}
