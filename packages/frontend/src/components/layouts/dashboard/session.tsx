import { cancelCurrentDeparture } from '@/lib/departure';
import { useLayoutEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { useNavigate } from 'react-router';
import { logout, userContext } from '@/api-client';
import { RecoveryScene } from '@/components/recovery-progress/recovery-scene';
import { endDesktopSessionEvent, forgetAuthenticatedSession } from '@/components/startup/auth-session-navigation';
import { clearNavigation } from '@/components/startup/navigation-recovery';
import { currentSessionMorphExit } from '@/components/startup/session-morph';
import { useStartupSession } from '@/components/startup/startup-boundary';
import { useUserContext } from '@/context/user-context';
import { useHostUpdateWatch } from '@/desktop/host-update-watch';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { rememberLogout } from '@/desktop/session-motion';
import { publishThemeSound } from '@/modules/interface-theme/theme-sound-events';

export function useLogout() {
  const { isGuestDashboardEnabled, endSession } = useUserContext();
  const startupSession = useStartupSession();
  const navigate = useNavigate();
  const [loggingOff, setLoggingOff] = useState(false);
  const leaving = useRef(false);
  const handleLogout = async () => {
    if (leaving.current) return;
    leaving.current = true;
    const cancelDeparture = cancelCurrentDeparture();
    publishThemeSound('session.logout');
    toast.dismiss();
    setLoggingOff(true);
    rememberLogout(true);
    startupSession.begin('logging-out');
    const exit = currentSessionMorphExit();
    try {
      const request = logout({ throwOnError: true }).then(() => {
        try {
          forgetAuthenticatedSession(window.sessionStorage);
          clearNavigation(window.sessionStorage);
        } catch {
          /* Storage is optional. */
        }
        window.dispatchEvent(new Event(endDesktopSessionEvent));
      });
      await Promise.all([request, exit.finished]);
      const response = await userContext({ credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(4000), throwOnError: true }).catch(
        () => undefined,
      );
      const publicContext = response?.data?.isLoggedIn === false ? response.data : undefined;
      const guestDashboard = publicContext?.isGuestDashboardEnabled ?? isGuestDashboardEnabled;
      await endSession(publicContext);
      await navigate(guestDashboard ? '/dashboard' : '/login', { replace: true });
      void startupSession.finish();
    } catch {
      cancelDeparture();
      exit.cancel();
      rememberLogout(false);
      leaving.current = false;
      setLoggingOff(false);
      await startupSession.finish();
      toast.error('Unable to log out. Try again.');
    }
  };
  return { loggingOff, handleLogout };
}

export function RestartUpdateCover() {
  const { packageJob, unavailable, restart } = useHostUpdateWatch();
  const [restartId, setRestartId] = useState<string | null>(null);
  const restartActive = restart?.job?.state === 'restarting';
  const pendingRestartId = restartActive ? restart?.job?.id : null;
  const restartAvailable = restart?.available;
  useLayoutEffect(() => {
    if (pendingRestartId) {
      setRestartId(pendingRestartId);
      return;
    }
    if (!restartId || !restartAvailable) return;
    const timer = window.setTimeout(() => setRestartId(null), prefersReducedMotion() ? 0 : 420);
    return () => window.clearTimeout(timer);
  }, [pendingRestartId, restartAvailable, restartId]);
  if (restartActive || restartId) {
    const finished = !restartActive && restart?.available;
    return (
      <RecoveryScene
        variant="restart"
        indicator="restart"
        active={!finished}
        departing={finished}
        title={finished ? (restart?.job?.state === 'failed' ? 'Restart paused' : 'Server reconnected') : 'Restarting your server'}
        detail={
          finished
            ? restart?.job?.state === 'failed'
              ? 'Try restarting again from Updates.'
              : 'Orbis is ready.'
            : 'Orbis will reconnect automatically.'
        }
      />
    );
  }
  if (unavailable && packageJob && ['queued', 'running'].includes(packageJob.state)) {
    return <RecoveryScene variant="restart" indicator="restart" active title="Restarting services" detail="Orbis will reconnect automatically." />;
  }
  return null;
}
