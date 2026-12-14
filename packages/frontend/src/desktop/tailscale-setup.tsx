import { useEffect, useEffectEvent, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { hostRequest } from './core-update-api';
import { usePlatformAccess } from './platform-access-context';
import { useWindowVisible } from './window-visibility';

type Setup = { phase: 'idle' | 'starting' | 'installing' | 'connecting' | 'sign-in' | 'ready' | 'retry'; url?: string };

export function TailscaleSetup() {
  const { refresh, sessionSignal, status } = usePlatformAccess();
  const refreshAccess = useEffectEvent(refresh);
  const visible = useWindowVisible();
  const [setup, setSetup] = useState<Setup>({ phase: 'idle' });
  const [attempt, setAttempt] = useState(0);
  const [submitted, setSubmitted] = useState(0);
  const active = visible && !sessionSignal?.aborted;
  const phase = setup.phase;
  const pending = ['starting', 'installing', 'connecting', 'sign-in'].includes(phase);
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

  if (status?.dashboardSetup === 'enable-https' || status?.state === 'needs-approval') {
    const dns = status.dashboardSetup === 'enable-https';
    return (
      <Button asChild>
        <a href={dns ? 'https://login.tailscale.com/admin/dns' : 'https://login.tailscale.com/admin/machines'} target="_blank" rel="noreferrer">
          {dns ? 'Open DNS settings' : 'Approve device'}
        </a>
      </Button>
    );
  }
  if (phase === 'sign-in' && setup.url && /^https:\/\/login\.tailscale\.com\/a\/[a-zA-Z0-9_-]{1,256}$/.test(setup.url)) {
    return (
      <Button asChild intent="primary">
        <a href={setup.url} target="_blank" rel="noreferrer">
          Sign in to Tailscale
        </a>
      </Button>
    );
  }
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
  return (
    <Button type="button" intent="primary" aria-busy={pending} disabled={pending || !active} onClick={start}>
      {pending ? (phase === 'installing' ? 'Installing Tailscale…' : 'Connecting…') : phase === 'retry' ? 'Retry setup' : 'Run setup'}
    </Button>
  );
}
