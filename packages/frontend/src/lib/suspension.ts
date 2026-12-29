import { currentLook } from '@/modules/themes/active-look';
import { restoreFlies } from '@/components/recovery-progress/restore-hold';
import { leaveForGood } from './departure';

// Only a response from this dashboard can switch a tab to the power screen.
// A normal outage, a remote cluster node and a broadcast alone cannot do so,
// and whoever opened Sentinel keeps it.
let navigating = false;
let lastResponse = 0;
let shown = false;

export function openSuspensionScreen() {
  if (navigating) return;
  navigating = true;
  shown = false;
  leaveForGood();
  window.location.replace('/');
  // The browser can still call it off, and then this tab has to notice the next answer.
  setTimeout(() => {
    navigating = false;
  }, 15_000);
}

export function observeSuspension(response: Response) {
  if (navigating || restoreFlies() || response.redirected || !response.url || typeof window === 'undefined') return;
  if (!response.url.startsWith(`${window.location.origin}/api/`)) return;
  if (response.status !== 503 || response.headers.get('X-Orbis-Suspended') !== '1') {
    if (response.ok) lastResponse = Date.now();
    return;
  }
  if (window.location.pathname.startsWith('/recovery')) return;
  const inLook = currentLook()?.theme?.suspended;
  if (!inLook) return openSuspensionScreen();
  if (shown) return;
  shown = true;
  inLook();
}

export function watchSuspension() {
  navigating = false;
  let channel: BroadcastChannel | undefined;
  let pending: AbortController | undefined;
  async function probe() {
    if (navigating || pending) return;
    pending = new AbortController();
    try {
      const response = await fetch('/api/health', {
        method: 'HEAD',
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.any([pending.signal, AbortSignal.timeout(3500)]),
      });
      if (!pending.signal.aborted) observeSuspension(response);
    } catch {
      // Leave connectivity and update recovery to their existing watchers.
    } finally {
      pending = undefined;
    }
  }
  try {
    channel = new BroadcastChannel('orbis-power');
    channel.onmessage = ({ data }) => {
      if (data === 'suspended') void probe();
    };
  } catch {
    // Independent sessions and browsers without channels use the same probe.
  }
  const visible = () => {
    if (!document.hidden) void probe();
  };
  const restored = (event: PageTransitionEvent) => {
    if (event.persisted) {
      navigating = false;
      void probe();
    }
  };
  // Dashboard traffic normally supplies the signal. Idle pages and
  // login screens also need to notice a different device's action. A hidden tab looks once it is shown.
  const timer = window.setInterval(() => {
    if (!document.hidden && Date.now() - lastResponse >= 4000) void probe();
  }, 4000);
  window.addEventListener('pageshow', restored);
  window.addEventListener('online', probe);
  window.addEventListener('focus', visible);
  document.addEventListener('visibilitychange', visible);
  return () => {
    window.clearInterval(timer);
    window.removeEventListener('pageshow', restored);
    window.removeEventListener('online', probe);
    window.removeEventListener('focus', visible);
    document.removeEventListener('visibilitychange', visible);
    pending?.abort();
    channel?.close();
  };
}
