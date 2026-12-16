import { animateAuthExit } from '@/desktop/session-motion';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { useEffect, useRef, useState } from 'react';
import { useStartupSession } from './startup-boundary';

export function useSignInBoot() {
  const [signingIn, setSigningIn] = useState(false);
  const [visible, setVisible] = useState(false);
  const shown = useRef(false);
  const active = useRef(true);
  const exit = useRef<ReturnType<typeof animateAuthExit> | null>(null);
  const session = useStartupSession();
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      if (!shown.current) exit.current?.cancel();
      if (shown.current) void session.finish();
    };
  }, [session]);
  const begin = (firstSetup?: boolean) => {
    setSigningIn(true);
    shown.current = true;
    setVisible(true);
    session.begin('signing-in', firstSetup);
    exit.current = animateAuthExit(prefersReducedMotion());
  };
  const finish = async (restoreForm = false) => {
    if (restoreForm) {
      exit.current?.cancel();
      exit.current = null;
      if (shown.current) await session.finish();
    } else if (exit.current) {
      // Only the finite exit belongs to the handoff. Decorative or paused
      // animations must never keep a verified user on the login screen.
      let timer: number | undefined;
      await Promise.race([
        exit.current.finished,
        new Promise<void>((done) => {
          timer = window.setTimeout(done, 650);
        }),
      ]);
      window.clearTimeout(timer);
      // Unmount releases the boot scene after navigation; readiness then reveals the new page.
    }
    if (!active.current) return;
    if (restoreForm) {
      shown.current = false;
      setVisible(false);
      setSigningIn(false);
    }
  };
  return { signingIn, visible, begin, finish, isActive: () => active.current };
}
